import { lazy, Suspense, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { FileUpIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { emailApi, type EmailList, type EmailListChange, type SubscriptionState } from '@/lib/email';
import { messagesApi, type ListMessage } from '@/lib/email-messages';
import { formatDateTime, languageName, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyField } from '@/components/copy-field';
import { EmptyState } from '@/components/empty-state';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ActProblem, Note } from './delivery-parts';
import { HeldNote } from './held';
import { useNewsletter } from './sending-parts';
import { errorText, Failed, Field, focusNext, peopleKey, STATE_WORDS, Toggle, useAct, useLists, usePeople, usePlace, useRefresh, useSegments, ViewHeader } from './parts';

// The editor of messages, loaded with the first message that is opened.
const ConfirmationPage = lazy(() => import('./confirmation'));

/** EM-030: every list, with who is on it. */
export function ListsPanel() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const lists = useLists();
  const create = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-list' })}>
        <PlusIcon />
        New list
      </Link>
    </Button>
  ) : undefined;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-[72ch] text-sm text-muted-foreground">Something a person agrees to receive. Every marketing message is sent under one list, and unsubscribing leaves that list.</p>
        <div className="flex gap-2">
          {canEdit ? (
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ open: 'import' })}>
                <FileUpIcon />
                Import a CSV
              </Link>
            </Button>
          ) : null}
          {create}
        </div>
      </div>
      {lists.isLoading ? (
        <Skeleton className="h-48" />
      ) : !lists.data ? (
        <Failed error={lists.error} retry={lists.refetch} />
      ) : lists.data.length === 0 ? (
        <EmptyState title="No lists" description="Without one, no marketing message can be sent to anybody." action={create} />
      ) : (
        <Card>
          <Table>
            <caption className="sr-only">Lists</caption>
            <TableHeader>
              <TableRow>
                <TableHead>List</TableHead>
                <TableHead className="text-right">Subscribed</TableHead>
                <TableHead className="text-right">Waiting</TableHead>
                <TableHead className="text-right">Left</TableHead>
                <TableHead>Who can join</TableHead>
                <TableHead>Confirmation</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lists.data.map((list) => (
                <TableRow key={list.id} data-testid="list-row">
                  <TableCell className="min-w-52 max-w-md">
                    <Link className="line-clamp-3 break-words font-medium underline-offset-4 hover:underline" to={to({ open: list.id })}>
                      {list.name}
                    </Link>
                    <p className="truncate font-mono text-xs text-muted-foreground">{list.key}</p>
                  </TableCell>
                  <TableCell className="numeric text-right">{list.counts.subscribed.toLocaleString()}</TableCell>
                  <TableCell className="numeric text-right">{list.counts.pending.toLocaleString()}</TableCell>
                  <TableCell className="numeric text-right">{list.counts.unsubscribed.toLocaleString()}</TableCell>
                  <TableCell className="whitespace-nowrap">{list.public ? 'Anyone' : 'Your team adds them'}</TableCell>
                  <TableCell className="whitespace-nowrap">{list.doubleOptIn ? 'Asked' : 'Not asked'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

export function ListPage({ listId }: { listId: string | null }) {
  const { database, canEdit } = usePeople();
  const { to, params } = usePlace();
  const [deleting, setDeleting] = useState(false);
  const list = useQuery({ queryKey: peopleKey(database.id, 'list', listId), queryFn: () => emailApi.list(database.id, listId!), enabled: listId !== null });
  if (listId === null) {
    if (!canEdit) return <EmptyState title="A Creator or Admin creates lists" />;
    return (
      <div className="space-y-5">
        <ViewHeader back="Lists" title="New list" />
        <ListForm list={null} />
      </div>
    );
  }
  if (list.isLoading) return <Skeleton className="h-96" />;
  if (!list.data) {
    const gone = list.error instanceof ApiError && list.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Lists" title={gone ? 'No such list' : 'This list could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={list.error} retry={list.refetch} />}
      </div>
    );
  }
  const { data } = list;
  const which = params.get('on');
  if (which === 'confirmation' || which === 'welcome') {
    return (
      <Suspense fallback={<Skeleton className="h-96" />}>
        <ConfirmationPage key={which} list={data} which={which} />
      </Suspense>
    );
  }
  const figure = (state: SubscriptionState) => (
    <Link key={state} className="space-y-1 px-3 py-4 hover:bg-muted/60 focus-visible:-outline-offset-2 sm:px-5" to={to({ panel: 'contacts', open: null, list: data.id, subscription: state })}>
      <span className="numeric block text-xl font-semibold leading-none">{data.counts[state].toLocaleString()}</span>
      <span className="block text-[13px] text-muted-foreground">{state === 'unsubscribed' ? 'Left' : STATE_WORDS[state]}</span>
    </Link>
  );
  const { newsletterId } = data;
  return (
    <div className="space-y-5" data-testid="list-page">
      <ViewHeader
        back="Lists"
        title={data.name}
        meta={
          <>
            <Badge variant="outline">{data.public ? 'Public' : 'Private'}</Badge>
            <span className="numeric">Created {formatDateTime(data.createdAt)}</span>
          </>
        }
        actions={
          canEdit ? (
            <>
              <Button variant="outline" size="sm" asChild>
                <Link to={to({ panel: 'contacts', open: 'import', to: data.id })}>
                  <FileUpIcon />
                  Import people to it
                </Link>
              </Button>
              {newsletterId ? null : (
                <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
                  <TrashIcon />
                  Delete
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <HeldNote listId={data.id} />
      <Card className="grid grid-cols-3 divide-x overflow-hidden">{(['subscribed', 'pending', 'unsubscribed'] as const).map(figure)}</Card>
      {newsletterId ? (
        <Note
          tone="plain"
          action={
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ tab: 'messages', panel: 'newsletters', open: newsletterId, on: 'settings' })}>Open the newsletter</Link>
            </Button>
          }
        >
          <p>This is the list of the newsletter {data.name}, which gives it its name, its description and its sender. It is deleted with it.</p>
        </Note>
      ) : null}
      <ListForm key={data.id} list={data} />
      {deleting ? <DeleteList list={data} onClose={() => setDeleting(false)} /> : null}
    </div>
  );
}

type Words = { language: string; name: string; description: string };
/** What the form holds of a list. The codes of the languages come back from a save in their canonical form: pt-br is pt-BR. */
const formOf = (list: EmailList | null) => ({
  name: list?.name ?? '',
  description: list?.description ?? '',
  translations: Object.entries(list?.translations ?? {}).map(([language, words]): Words => ({ language, name: words.name, description: words.description })),
  public: list?.public ?? false,
  doubleOptIn: list?.doubleOptIn ?? true,
  welcomeOn: list?.welcomeOn ?? false,
  alsoSubscribeTo: [...(list?.alsoSubscribeTo ?? [])].sort(),
  senderId: list?.senderId ?? '',
});
const written = (form: ReturnType<typeof formOf>) =>
  ({
    ...form,
    name: form.name.trim(),
    description: form.description.trim(),
    translations: Object.fromEntries(form.translations.map(({ language, name, description }) => [language.trim(), { name: name.trim(), description: description.trim() }])),
    senderId: form.senderId || null,
  }) satisfies EmailListChange;

function ListForm({ list }: { list: EmailList | null }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const lists = useLists();
  const senders = useQuery({ queryKey: peopleKey(database.id, 'senders'), queryFn: () => emailApi.senders(database.id) });
  // As it was read. Only what this person changed is sent, so that what a colleague changed meanwhile stays.
  const [before, setBefore] = useState(() => formOf(list));
  const [form, setForm] = useState(before);
  const [key, setKey] = useState('');
  const addLanguage = useRef<HTMLButtonElement>(null);
  const { translations } = form;
  /** Given by its newsletter, where they are changed. */
  const given = Boolean(list?.newsletterId);
  const newsletter = useNewsletter(list?.newsletterId ?? null);
  const namedIn = newsletter.data?.defaultLanguage ?? database.defaultLanguage;
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });
  const [was, is] = [written(before), written(form)];
  const change = Object.fromEntries(Object.entries(is).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(was[field as keyof typeof was]))) as EmailListChange;
  const changed = Object.keys(change).length > 0 || translations.length !== before.translations.length || key.trim() !== '';

  const save = useAct({
    mutationFn: () => (list ? emailApi.changeList(database.id, list.id, change) : emailApi.createList(database.id, { ...is, ...(key.trim() ? { key: key.trim() } : {}) })),
    onSuccess: async (saved) => {
      setBefore(formOf(saved));
      setForm(formOf(saved));
      await refresh();
      toast.success(list ? 'List saved.' : 'List created.');
      if (!list) go({ open: saved.id }, { replace: true, settled: true });
    },
  });
  const others = (lists.data ?? []).filter((one) => one.id !== list?.id);
  const codes = translations.map((words) => words.language.trim().toLowerCase());
  const incomplete = is.name === '' || translations.some((words) => languageName(words.language) === null || words.name.trim() === '') || new Set(codes).size !== codes.length;
  const translate = (index: number, patch: Partial<Words>) => set({ translations: translations.map((words, at) => (at === index ? { ...words, ...patch } : words)) });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <fieldset disabled={!canEdit} className="settings space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>What people read</CardTitle>
            <CardDescription>The name and the description are shown to people where they choose what they receive, in their own language when you write it.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Field label={given && !newsletter.data ? 'Name' : `Name, in ${languageName(namedIn) ?? namedIn}`}>{(id) => <Input id={id} dir="auto" required maxLength={200} disabled={given} value={form.name} onChange={(event) => set({ name: event.target.value })} />}</Field>
            <Field label="Description" hint="What they receive, and how often.">
              {(id, hint) => <Textarea id={id} rows={2} className="min-h-0" dir="auto" maxLength={2000} disabled={given} aria-describedby={hint} value={form.description} onChange={(event) => set({ description: event.target.value })} />}
            </Field>
            {translations.map((words, index) => {
              const called = languageName(words.language);
              return (
                <fieldset key={index} className="space-y-3 rounded-md border p-3" data-testid="translation">
                  <legend className="px-1 text-[13px] font-medium">{called ?? 'Another language'}</legend>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]">
                    <Field label="Language code">
                      {(id) => <Input id={id} autoFocus={words.language === '' && words.name === ''} maxLength={35} spellCheck={false} placeholder="fr" aria-invalid={words.language !== '' && called === null} value={words.language} onChange={(event) => translate(index, { language: event.target.value })} />}
                    </Field>
                    <Field label="Name">{(id) => <Input id={id} dir="auto" maxLength={200} value={words.name} onChange={(event) => translate(index, { name: event.target.value })} />}</Field>
                  </div>
                  <Field label="Description">{(id) => <Textarea id={id} rows={2} className="min-h-0" dir="auto" maxLength={2000} value={words.description} onChange={(event) => translate(index, { description: event.target.value })} />}</Field>
                  {codes.indexOf(codes[index]!) !== index ? <Problem>This language is written twice.</Problem> : null}
                  {canEdit ? (
                    <Button type="button" variant="ghost" size="sm" onClick={() => (set({ translations: translations.filter((_, at) => at !== index) }), focusNext(addLanguage))}>
                      <TrashIcon />
                      Remove {called ?? 'this language'}
                    </Button>
                  ) : null}
                </fieldset>
              );
            })}
            {canEdit ? (
              <Button ref={addLanguage} type="button" variant="outline" size="sm" onClick={() => set({ translations: [...translations, { language: '', name: '', description: '' }] })}>
                <PlusIcon />
                Add a language
              </Button>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Joining and leaving</CardTitle>
            <CardDescription>Changes apply to those who join from now on. Nobody’s subscription changes.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <Toggle checked={form.public} onChange={(on) => set({ public: on })} label="Anyone can join" explains={form.public ? 'The list is shown to people where they choose what they receive.' : 'Only your team or your backend adds people. Those on it see it, and can leave.'} />
            {given && !form.public ? (
              <p role="note" className="rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
                Its subscribe page and its embed close: they answer 404, as every form that posts to them, until anyone can join again. Those who read it stay, and issues go on being sent.
              </p>
            ) : null}
            <Toggle
              checked={form.doubleOptIn}
              onChange={(on) => set({ doubleOptIn: on })}
              label="Ask for a confirmation"
              explains={form.doubleOptIn ? 'People receive a message and are subscribed once they press Confirm. You can write it yourself, below.' : 'People are subscribed at once.'}
            />
            {list ? <MessageLine list={list} which="confirmation" /> : null}
            {form.doubleOptIn ? null : (
              <p role="note" className="rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
                Without a confirmation you have no proof that an address belongs to the person who gave it. Anyone can sign up somebody else, mistyped addresses bounce, and several countries expect that proof.
              </p>
            )}
            {list ? (
              <>
                <Toggle checked={form.welcomeOn} onChange={(on) => set({ welcomeOn: on })} label="Welcome whoever joins" explains={form.welcomeOn ? 'Each person receives the welcome message once, as soon as they are subscribed.' : 'Nothing is sent to whoever becomes a subscriber.'} />
                <MessageLine list={list} which="welcome" />
              </>
            ) : null}
            {others.length > 0 ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Also subscribe to</legend>
                <p className="text-[13px] text-muted-foreground">New subscribers of this list join these too, but never one they have left. Leaving one does not leave the other, and people who are on this list already do not change.</p>
                <div className={cn('space-y-2', others.length > 8 && 'max-h-64 overflow-y-auto rounded-md border p-3')}>
                  {others.map((one) => (
                    <div key={one.id} className="flex items-start gap-2.5">
                      <Checkbox id={`also-${one.id}`} checked={form.alsoSubscribeTo.includes(one.id)} onCheckedChange={(checked) => set({ alsoSubscribeTo: checked ? [...form.alsoSubscribeTo, one.id].sort() : form.alsoSubscribeTo.filter((id) => id !== one.id) })} />
                      <Label htmlFor={`also-${one.id}`} className="min-w-0 break-words font-normal leading-snug">
                        {one.name}
                      </Label>
                    </div>
                  ))}
                </div>
              </fieldset>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Sending</CardTitle>
            <CardDescription>Who the messages of this list come from, and what your code calls it.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Field label="Sender">
              {(id) => (
                <select id={id} className="select-native w-full disabled:opacity-50" disabled={given} value={form.senderId} onChange={(event) => set({ senderId: event.target.value })}>
                  <option value="">The default sender for marketing</option>
                  {(senders.data ?? []).map((sender) => (
                    <option key={sender.id} value={sender.id}>
                      {sender.fromName} &lt;{sender.fromAddress}&gt;{sender.sample ? ', for tests' : ''}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {senders.error ? <Failed error={senders.error} retry={senders.refetch} /> : null}
            {list ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <CopyField label="Key" value={list.key} />
                <CopyField label="ID" value={list.id} />
              </div>
            ) : (
              <Field label="Key (optional)" hint="What your code and the conditions of a message call it. Made from the name when empty. It can never change.">
                {(id, hint) => <Input id={id} className="font-mono" maxLength={64} spellCheck={false} placeholder="product-updates" pattern="[a-z0-9][a-z0-9\-]*" aria-describedby={hint} value={key} onChange={(event) => setKey(event.target.value)} />}
              </Field>
            )}
          </CardContent>
        </Card>
        <ActProblem error={save.error} />
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={save.isPending || incomplete || !changed}>
              {list ? 'Save the list' : 'Create the list'}
            </Button>
            {list && changed ? <span className="text-[13px] text-muted-foreground">Not saved yet</span> : null}
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">A Creator or Admin changes lists.</p>
        )}
      </fieldset>
      <AskBeforeLeaving when={canEdit && changed} lost={list ? `What you changed in ${list.name} is lost.` : 'The list is not created yet, and what you typed is lost.'} />
    </form>
  );
}

/** EM-464, EM-465: which words people receive, and the way to them. */
function MessageLine({ list, which }: { list: EmailList; which: ListMessage }) {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const message = useQuery({ queryKey: peopleKey(database.id, `${which}-state`, list.id), queryFn: () => messagesApi.listMessage(database.id, list.id, which) });
  const words = !message.data
    ? (which === 'confirmation' ? 'The message that asks.' : 'The message that welcomes.')
    : message.data.publishedAt === null || (!message.data.ownWords && !message.data.hasUnpublishedChanges)
      ? `It is written in Inlet’s own words, in the language of each person.${message.data.ownWords ? ' Yours are a draft, not published yet.' : ''}`
      : `It is in your words, published ${formatDateTime(message.data.publishedAt)}.${message.data.hasUnpublishedChanges ? ' Changes since are not published yet.' : ''}`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5" data-testid={`${which}-line`}>
      <div className="min-w-0 flex-1 basis-60 space-y-0.5 text-sm">
        <p className="font-medium">The {which} message</p>
        <p className="text-[13px] text-muted-foreground">{words}</p>
      </div>
      <Button size="sm" variant="outline" asChild>
        <Link to={to({ on: which })}>{canEdit ? 'Write it' : 'Read it'}<span className="sr-only">: the {which} message</span></Link>
      </Button>
    </div>
  );
}

/** EM-037. What names the list outside it is said too: a segment that reads it selects nobody until it is corrected. */
function DeleteList({ list: shown, onClose }: { list: EmailList & { usedBy: number }; onClose: () => void }) {
  const { database } = usePeople();
  // Read again: the page may have been open for an hour, and this says how many people it concerns.
  const now = useQuery({ queryKey: peopleKey(database.id, 'list', shown.id), queryFn: () => emailApi.list(database.id, shown.id), refetchOnMount: 'always' });
  const list = now.data ?? shown;
  const { go } = usePlace();
  const refresh = useRefresh();
  const segments = useSegments();
  const naming = (segments.data ?? []).filter((segment) => JSON.stringify(segment.definition).includes(`"${list.id}"`));
  const remove = useAct({
    mutationFn: () => emailApi.deleteList(database.id, list.id, list.name),
    onSuccess: () => {
      toast.success('List deleted.');
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Delete ${list.name}?`}
      confirmLabel="Delete the list"
      confirmText={list.name}
      pending={remove.isPending}
      onConfirm={() => remove.mutate()}
      description={
        <>
          <p>
            This ends the subscriptions of {pluralize(list.counts.subscribed, 'person', 'people')}
            {list.counts.pending > 0 ? `, and of ${list.counts.pending.toLocaleString()} waiting to confirm` : ''}. The contacts stay.
          </p>
          {list.usedBy > 0 ? <p className="text-destructive">{pluralize(list.usedBy, 'sending')} in progress {list.usedBy === 1 ? 'uses it. Stop it' : 'use it. Stop them'} before deleting.</p> : <p>No sending uses it.</p>}
          {naming.length > 0 ? (
            <p>
              {pluralize(naming.length, 'segment')} {naming.length === 1 ? 'names' : 'name'} it and will stop working until you correct {naming.length === 1 ? 'it' : 'them'}: {naming.map((segment) => segment.name).join(', ')}.
            </p>
          ) : null}
          <p>
            A list you create later is a new list, even with the same name: it does not remember the {pluralize(list.counts.unsubscribed, 'person', 'people')} who left this one, and putting people on it needs their agreement again.
          </p>
        </>
      }
    >
      <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
    </ConfirmDialog>
  );
}
