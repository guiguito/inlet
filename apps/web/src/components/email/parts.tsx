import { createContext, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useNavigationType, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient, type UseMutationOptions } from '@tanstack/react-query';
import { ArrowLeftIcon, DownloadIcon, XIcon } from 'lucide-react';
import { tagKey } from '@inlet/shared/email';
import { ApiError, type EmailDatabase, type Member } from '@/lib/api';
import { emailApi, type ContactFilter, type ConsentRecord, type EmailSource, type SuppressionReason } from '@/lib/email';
import { sendingsApi } from '@/lib/email-sendings';
import { SETTLED } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroupItem } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';

/** What the screens of People share: who is reading, where they are, and the words of the rules of 6.3 and 6.4. */

// --- The database being read ------------------------------------------------

type People = {
  database: EmailDatabase;
  /** 7.2: a Creator or Admin edits; an Admin deletes contacts and lifts suppressions. The API enforces both. */
  canEdit: boolean;
  isAdmin: boolean;
  members: Member[];
  /** Whoever is reading. */
  userId: string;
  /** What a list was showing, for whoever comes back to it from a contact. In memory: a search may hold an address, which must not enter one. */
  kept: Map<string, unknown>;
};
const PeopleContext = createContext<People | null>(null);
export const PeopleProvider = PeopleContext.Provider;
export function usePeople(): People {
  const people = useContext(PeopleContext);
  if (!people) throw new Error('A screen of People is outside its provider.');
  return people;
}

export function useKept<T>(key: string, initial: T): [T, (value: T) => void] {
  const { kept } = usePeople();
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial));
  return [
    value,
    (next) => {
      kept.set(key, next);
      setValue(next);
    },
  ];
}

/** Every query about people begins with this, so that one change refreshes whatever is on screen. */
export const peopleKey = (databaseId: string, ...rest: unknown[]) => ['email-people', databaseId, ...rest];
export function useRefresh() {
  const { database } = usePeople();
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: peopleKey(database.id) });
}

/** What was pressed has gone with what it removed: the keyboard goes on from this control, not from the top of the page. */
export function focusNext(control: RefObject<HTMLElement | null>): void {
  // On a slow machine a frame comes before the control is drawn, or while it is still disabled, or while the page that goes still has one of the same name: again
  // at each one for a second, unless the focus went somewhere else meanwhile.
  let left = 60;
  let reached: HTMLElement | null = null;
  const from = document.activeElement;
  const go = () => {
    if (!reached?.isConnected) {
      control.current?.focus();
      reached = document.activeElement === control.current ? control.current : null;
    }
    const at = document.activeElement;
    if ((at === reached || at === from || at === document.body) && (left -= 1) > 0) window.requestAnimationFrame(go);
  };
  window.requestAnimationFrame(go);
}

/**
 * One press, one act. The button shows that it is busy a moment after the press, and a double click fits in that moment: two lists, two copies.
 * When the answer is quicker than the second click, another button may be under it: Resume where Pause was.
 */
export function useAct<Answer, Given = void>(options: UseMutationOptions<Answer, Error, Given>) {
  const busy = useRef(false);
  // Of the mutation, and not of one press: that one is not told once the page has let go of it, and `busy` would stay.
  const act = useMutation({ ...options, onSettled: (...given) => ((busy.current = false), options.onSettled?.(...given)) });
  return {
    ...act,
    mutate: (given: Given) => {
      if (busy.current || (window.event instanceof UIEvent && window.event.detail > 1)) return;
      busy.current = true;
      act.mutate(given);
    },
    /** Of what is over. An act under way still has its answer to give, a refusal above all. */
    reset: () => void (busy.current || act.reset()),
    /** At once, where `isPending` waits to be drawn: for what closes a dialog. */
    isBusy: () => busy.current,
  };
}

/** A number that changed is under the pointer of whoever just pressed: for a second, a second press does nothing. */
export function useRest(): [boolean, () => void] {
  const [resting, setResting] = useState(false);
  return [resting, () => (setResting(true), void window.setTimeout(() => setResting(false), 1_000))];
}

/**
 * What a person has written over what is stored. A field they did not touch follows what is stored, so that a colleague's change shows, and
 * a save sends only what they changed (8.1).
 */
export function useEdits<T extends object>(stored: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const sent = useRef<Partial<T> | null>(null);
  return {
    draft: { ...stored, ...edits } as T,
    edit: (patch: Partial<T>) => setEdits((before) => ({ ...before, ...patch })),
    /** As a save leaves with what is on screen. */
    sending: () => void (sent.current = edits),
    /** Once it is kept: what was typed since `sending` stays, and is not saved. A form that does not say when its save leaves lets go of everything. */
    reset: () => {
      const kept = sent.current;
      sent.current = null;
      setEdits((before) => (kept === null ? {} : (Object.fromEntries(Object.entries(before).filter(([field, value]) => value !== kept[field as keyof T])) as Partial<T>)));
    },
  };
}

/** Several forms stand on one page, and one question is enough for all of them. */
export type Unsaved = (form: string, dirty: boolean) => void;
export function useUnsaved(): [boolean, Unsaved] {
  const [forms, setForms] = useState<Record<string, boolean>>({});
  return [Object.values(forms).some(Boolean), (form, dirty) => setForms((before) => (before[form] === dirty ? before : { ...before, [form]: dirty }))];
}
export function useDirty(unsaved: Unsaved, form: string, dirty: boolean) {
  useEffect(() => unsaved(form, dirty), [form, dirty]);
}
/** The fields of `draft` that are not as they are stored. */
export const editsOf = <T extends object>(draft: T, stored: T) => Object.fromEntries(Object.entries(draft).filter(([field, value]) => value !== stored[field as keyof T])) as Partial<T>;

export function useLists() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'lists'), queryFn: () => emailApi.lists(database.id) });
}
/** EM-024, EM-465: whether joining one of these brings a welcome message, of the list itself or of one that it brings. */
export function useWelcomes(ids: readonly string[]): boolean {
  const lists = useLists().data ?? [];
  const joined = new Set(ids.flatMap((id) => [id, ...(lists.find((list) => list.id === id)?.alsoSubscribeTo ?? [])]));
  return lists.some(({ id, welcomeOn }) => welcomeOn && joined.has(id));
}
/** EM-631: every name ever reported, with its parameters. */
export const useEventNames = (databaseId: string) => useQuery({ queryKey: peopleKey(databaseId, 'event-names'), queryFn: () => sendingsApi.eventNames(databaseId) });
export function useSegments() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'segments'), queryFn: () => emailApi.segments(database.id) });
}
export function useTags() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'tags'), queryFn: () => emailApi.tags(database.id) });
}

// --- Where one is -----------------------------------------------------------

/**
 * `open` holds what is open over the panel: the ID of a contact, a list, a segment or an import, or
 * `new-list`, `new-segment`, `import`, `imports`. The filters of the contacts stay beside it, for the way back.
 */
export function usePlace() {
  const [params, setParams] = useSearchParams();
  const at = (patch: Record<string, string | null | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    return next;
  };
  return {
    params,
    open: params.get('open'),
    /** `settled`: what was typed here is saved, or deleted on purpose. */
    go: (patch: Record<string, string | null | undefined>, { settled, ...options }: { replace?: boolean; settled?: boolean } = {}) => setParams(at(patch), { ...options, ...(settled ? { state: SETTLED } : {}) }),
    to: (patch: Record<string, string | null | undefined>) => `?${at(patch).toString()}`,
  };
}

/** Back on a panel, the keyboard goes on from the line one left by, and the page scrolls to it. */
export function useWayBack() {
  const { open } = usePlace();
  const left = useRef(open);
  useEffect(() => {
    const line = left.current && `main a[href*="open=${CSS.escape(left.current)}"]`;
    // What was just added is not in the list that was read before it: its line comes with the next answer.
    if (line && !open && document.activeElement === document.body)
      focusNext({
        get current() {
          // A dialog that closes gives the focus back to its own button, a moment later: it is not taken from there.
          return document.activeElement === document.body ? document.querySelector<HTMLElement>(line) : null;
        },
      });
    left.current = open;
  }, [open]);
}

export function ContactLink({ id, children, className, newTab = false }: { id: string; children: ReactNode; className?: string; newTab?: boolean }) {
  const { to } = usePlace();
  return (
    <Link to={to({ open: id })} className={className ?? 'font-medium underline-offset-4 hover:underline'} {...(newTab ? { target: '_blank' } : {})}>
      {children}
      {newTab ? <span className="sr-only"> (opens in a new tab)</span> : null}
    </Link>
  );
}

/** The head of what is open over a panel: the way back, its name, its state and what can be done with it. */
/** `backTo`: where the way back leads, when it is not to the panel. `takesFocus`: it takes the place of what was just pressed. */
export function ViewHeader({ back, backTo, title, meta, actions, takesFocus = false }: { back: string; backTo?: Record<string, string | null>; title: ReactNode; meta?: ReactNode; actions?: ReactNode; takesFocus?: boolean }) {
  const { go } = usePlace();
  const heading = useRef<HTMLHeadingElement>(null);
  const came = useNavigationType();
  // The link that led here is gone: without this, the keyboard would start again from the top of the page. A page just loaded begins at its start.
  useEffect(() => {
    if (takesFocus || came !== 'POP') heading.current?.focus();
  }, []);
  return (
    <div className="space-y-1">
      <Button variant="ghost" size="sm" className="-ml-2 max-w-full" onClick={() => go(backTo ?? { open: null, to: null, on: null })}>
        <ArrowLeftIcon className="shrink-0" />
        <span className="truncate">{back}</span>
      </Button>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <h2 ref={heading} tabIndex={-1} className="scroll-mt-20 break-words text-lg font-semibold leading-tight tracking-tight">
            {title}
          </h2>
          {meta ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted-foreground">{meta}</div> : null}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}

// --- Words ------------------------------------------------------------------

export const STATE_WORDS: Record<ConsentRecord['state'], string> = {
  pending: 'Waiting for confirmation',
  subscribed: 'Subscribed',
  unsubscribed: 'Unsubscribed',
  removed: 'Taken off',
  granted: 'Agreed',
  refused: 'Refused',
};
export const SOURCE_WORDS: Record<EmailSource, string> = {
  user: 'By hand',
  key: 'API key',
  import: 'Import',
  bulk: 'Bulk action',
  public_page: 'Public page',
  mail_client: 'Mail client',
  complaint: 'Complaint',
  bounce: 'Bounce',
  provider: 'Provider’s list',
};
/** How a contact can come into being. */
export const CONTACT_SOURCES = ['user', 'key', 'import', 'public_page'] as const satisfies readonly EmailSource[];

/** EM-051, strongest first. */
export const REASONS: Record<SuppressionReason, { label: string; stops: string }> = {
  hard_bounce: { label: 'Hard bounce', stops: 'The address does not exist, or refused mail for good. Nothing is sent to it.' },
  complaint: { label: 'Complaint', stops: 'The person reported a message as spam. Only critical messages, such as a security alert, are sent.' },
  manual: { label: 'Stopped by your team', stops: 'Only critical messages, such as a security alert, are sent.' },
  unsubscribed_all: { label: 'Left everything', stops: 'The person asked for no more marketing. Transactional messages, such as a receipt, are still sent.' },
};
export const reasonOptions = Object.entries(REASONS) as [SuppressionReason, { label: string; stops: string }][];

export const TRACKING_WORDS = { unknown: 'Not asked', granted: 'Agreed', refused: 'Refused' } as const;

export function SuppressionBadge({ reason }: { reason: SuppressionReason }) {
  return <Badge variant="destructive">{REASONS[reason].label}</Badge>;
}

/** An item of a menu, with what tells it from the one beside it. */
export function MenuWords({ label, hint }: { label: string; hint?: string | undefined }) {
  return hint ? (
    <span className="block">
      {label}
      <span className="block text-xs text-muted-foreground">{hint}</span>
    </span>
  ) : (
    label
  );
}

/** What people call them: their name, else their address. */
export const fullName = (contact: { firstName: string | null; lastName: string | null }) => [contact.firstName, contact.lastName].filter(Boolean).join(' ');

const SHAPE = 'The request does not match the expected shape.';
/** The API answers a program; for the refusals whose words name its parameters, the same thing said to a person. */
export function errorText(error: unknown, fallback = 'That did not complete. Check your connection and try again.'): string {
  if (!(error instanceof ApiError)) return fallback;
  switch (error.code) {
    case 'stale_revision':
      return 'Somebody saved this while you had it open, so nothing was changed. Look at how it is now, then press again.';
    case 'email_limit_reached':
    case 'support_limit_reached':
      // A program reads which setting it is; a person, who can change it.
      return / \(INLET_\w+\)/.test(error.message) ? `${error.message.replace(/ \(INLET_\w+\)/, '')} Whoever runs this Inlet server can allow more.` : error.message;
    case 'support_replies_pending':
      return `${error.details[0]?.message ?? 'Replies wait to leave by email'}, and would never be sent.`;
    case 'contact_unsubscribed':
      return 'This person left, and only they can come back.';
    case 'recipient_suppressed':
      return 'This address is suppressed and receives nothing. Lift the suppression first.';
    case 'user_id_taken':
      return 'Another contact has this user ID.';
    case 'contact_conflict':
      return 'Another contact has this address. Contacts are not merged: keep one, and delete the other.';
    case 'address_change_required':
      return 'This user ID belongs to a contact with another address. If the person has a new address, change it on their page.';
    default:
      return error.message === SHAPE && error.details.length > 0 ? [...new Set(error.details.map((detail) => detail.message))].join(' ') : error.message;
  }
}

/** Of a deletion that did not succeed: whether it was done all the same. Without an answer it may have been, or be under way; a refusal says that it was not. */
export const isGone = async (error: unknown, read: () => Promise<unknown>): Promise<boolean> =>
  !(error instanceof ApiError && error.status !== 404) &&
  read().then(
    () => false,
    (reading: unknown) => reading instanceof ApiError && reading.status === 404,
  );
export const LOST_DELETION = 'No answer came, so it may be deleted already, or still be under way. Load this page again before you try once more.';

/** A read that failed, where its answer would be. */
export function Failed({ error, retry }: { error: unknown; retry: () => unknown }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">{errorText(error, 'This could not be read.')}</span>
      <Button variant="outline" size="sm" onClick={() => void retry()}>
        Try again
      </Button>
    </div>
  );
}

// --- Paging -----------------------------------------------------------------

type Pages = { key: string; cursors: string[] };
/** The cursors of the pages gone through. Another question, another first page. */
export function usePages(name: string, key: string) {
  const [state, setState] = useKept<Pages>(`pages:${name}`, { key, cursors: [] });
  const cursors = state.key === key ? state.cursors : [];
  // Back at a question after another one, it begins at its first page too.
  useEffect(() => {
    if (state.key !== key) setState({ key, cursors: [] });
  }, [key]);
  return {
    cursor: cursors.at(-1),
    index: cursors.length,
    back: () => setState({ key, cursors: cursors.slice(0, -1) }),
    next: (cursor: string) => setState({ key, cursors: [...cursors, cursor] }),
  };
}

/** `busy`: the rows are still those of the page before, and so is their cursor: a second press would go nowhere and count as a page. */
export function Pager({ pages, size, shown, total, next, noun, busy = false }: { pages: ReturnType<typeof usePages>; size: number; shown: number; total?: number; next: string | null; noun: string; busy?: boolean }) {
  const from = pages.index * size + 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-2.5">
      <p className="numeric text-[13px] text-muted-foreground" aria-live="polite">
        {busy ? 'Loading' : shown === 0 ? `No ${noun} here` : `${from.toLocaleString()} to ${(from + shown - 1).toLocaleString()}${total === undefined ? '' : ` of ${total.toLocaleString()}`}`}
      </p>
      {pages.index > 0 || next ? (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={busy || pages.index === 0} onClick={pages.back}>
            Previous
          </Button>
          <Button variant="outline" size="sm" disabled={busy || !next} onClick={() => next && pages.next(next)}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// --- Fields -----------------------------------------------------------------

/** A label, its control and a line under it. `children` takes the ID, and that of the line. */
export function Field({ label, hint, className, children }: { label: string; hint?: ReactNode; className?: string; children: (id: string, hintId: string | undefined) => ReactNode }) {
  const id = useId();
  return (
    <div className={className ? `min-w-0 space-y-1.5 ${className}` : 'min-w-0 space-y-1.5'}>
      <Label htmlFor={id}>{label}</Label>
      {children(id, hint ? `${id}-hint` : undefined)}
      {hint ? (
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** Where people agreed, in the team's words: what stands behind the subscription afterwards (EM-018, EM-034). */
export function ConsentField({ label = 'Where did they agree?', value, onChange, example = 'Sign-up form of example.com, 2024 to 2026' }: { label?: string; value: string; onChange: (value: string) => void; example?: string }) {
  return (
    <Field label={label} hint="Kept as the proof on each person. Say where and when, not “import”.">
      {(id, hint) => <Textarea id={id} rows={2} className="min-h-0" maxLength={500} placeholder={example} aria-describedby={hint} value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );
}

/** Tags being chosen, and what is typed and not ended yet: `tagsOf` counts it, so that none is lost to a press on Save. */
export type TagsDraft = { tags: string[]; typed: string };
export const tagsDraft = (tags: string[] = []): TagsDraft => ({ tags, typed: '' });
const TAGS_MAX = 50;
export function tagsOf({ tags, typed }: TagsDraft): string[] {
  const all = [...tags];
  for (const tag of typed.split(',').map((one) => one.trim()).filter(Boolean)) if (all.length < TAGS_MAX && !all.some((one) => tagKey(one) === tagKey(tag))) all.push(tag);
  return all;
}

/** Enter or a comma ends a tag. Leaving the field does not: the page would move under the press that left it. */
export function TagsField({ label, hint, draft, onChange }: { label: string; hint?: string; draft: TagsDraft; onChange: (draft: TagsDraft) => void }) {
  const { tags, typed } = draft;
  const known = useTags();
  const suggestions = useId();
  const input = useRef<HTMLInputElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === 'Enter' || event.key === ',') && typed.trim() !== '') {
      event.preventDefault();
      onChange(tagsDraft(tagsOf(draft)));
    } else if (event.key === 'Backspace' && typed === '' && tags.length > 0) onChange(tagsDraft(tags.slice(0, -1)));
  };
  return (
    <Field label={label} hint={hint ?? 'Press Enter or a comma after each.'}>
      {(id, hintId) => (
        <div className="space-y-2">
          <Input ref={input} id={id} list={suggestions} autoComplete="off" aria-describedby={hintId} value={typed} onChange={(event) => onChange({ tags, typed: event.target.value })} onKeyDown={onKeyDown} />
          <datalist id={suggestions}>
            {(known.data ?? []).map(({ tag }) => (
              <option key={tag} value={tag} />
            ))}
          </datalist>
          {tags.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label={`${label}, chosen`}>
              {tags.map((tag) => (
                <li key={tag} className="max-w-full">
                  <Badge className="max-w-full pr-1">
                    <span className="truncate">{tag}</span>
                    <button type="button" className="grid size-4 shrink-0 place-items-center rounded-full hover:bg-accent" aria-label={`Remove ${tag}`} onClick={() => (onChange({ tags: tags.filter((one) => one !== tag), typed }), focusNext(input))}>
                      <XIcon className="size-3" />
                    </button>
                  </Badge>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </Field>
  );
}

/** `disabled` left out: for whoever may not edit. */
export function Toggle({ checked, onChange, label, explains, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: string; explains: ReactNode; disabled?: boolean }) {
  const { canEdit } = usePeople();
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} disabled={disabled ?? !canEdit} aria-describedby={`${id}-hint`} onCheckedChange={onChange} />
      <div className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {explains}
        </p>
      </div>
    </div>
  );
}

export function Choice({ value, label, explains, disabled = false }: { value: string; label: string; explains: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex gap-2.5">
      <RadioGroupItem id={id} value={value} disabled={disabled} className="mt-0.5" aria-describedby={`${id}-hint`} />
      <div className="space-y-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {explains}
        </p>
      </div>
    </div>
  );
}

export function Progress({ value, max, label }: { value: number; max: number; label: string }) {
  const share = max === 0 ? 100 : Math.min(100, (value / max) * 100);
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="h-2 overflow-hidden rounded-full bg-secondary">
      <div className="h-full bg-primary transition-[width]" style={{ width: `${share}%` }} />
    </div>
  );
}

// --- Exports ----------------------------------------------------------------

/** EM-143: anyone who can read may export. `without`: a filter the file would not apply. */
export function ExportMenu({ what, filter, without }: { what: 'contacts' | 'suppressions'; filter?: Omit<ContactFilter, 'search'>; without?: string | false }) {
  const { database } = usePeople();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm">
          <DownloadIcon />
          Export
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        {(['csv', 'json'] as const).map((format) => (
          <DropdownMenuItem key={format} asChild>
            <a href={emailApi.exportHref(database.id, what, format, filter)} download>
              {format === 'csv' ? 'CSV, which imports again' : 'JSON, with every record'}
            </a>
          </DropdownMenuItem>
        ))}
        {without ? <p className="px-2 py-1.5 text-xs text-muted-foreground">{without}</p> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
