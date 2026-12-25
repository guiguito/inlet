import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowDownIcon, ImageOffIcon, StickyNoteIcon } from 'lucide-react';
import { inboxApi, type SupportConversation, type SupportEntry, type SupportImage } from '@/lib/support-inbox';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { activityWords, authorOf } from './entry-words';
import { ReplyMarkdown } from './reply-markdown';
import { isNewTo, usePageSeen, useStill } from './use-conversation';

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const dayOfYear = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
function dayWords(at: Date): string {
  const [then, today] = [new Date(at).setHours(0, 0, 0, 0), new Date().setHours(0, 0, 0, 0)];
  const days = Math.round((today - then) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return (at.getFullYear() === new Date().getFullYear() ? day : dayOfYear).format(at);
}
const STATUS = { leaving: 'On its way', sent: 'Sent', read: 'Read' } as const;

/** Where the page should go after the next drawing: an entry, or the end. */
export type Reveal = RefObject<string | null>;
export const END = 'end';

/**
 * What was said, in its order (SU-016, SU-081, SU-112). Whatever arrives leaves what is being read where it is: a
 * button says what is below, and a live region says it to whoever hears the page.
 *
 * `newAfter`: where what is new to the reader began. `seen`: up to where they have had it under their eyes.
 */
export function Timeline({
  databaseId,
  conversation,
  userId,
  personName,
  nameOf,
  newAfter,
  seen,
  onSeen,
  reveal,
  onEarlier,
  region,
  over,
  ready,
  children,
}: {
  databaseId: string;
  conversation: SupportConversation;
  userId: string;
  /** Of the requester, for the messages that carry no name of their own. */
  personName: string;
  nameOf: (id: string) => string;
  newAfter: number;
  seen: number;
  onSeen: (position: number) => void;
  reveal: Reveal;
  onEarlier: () => Promise<void>;
  region: RefObject<HTMLDivElement | null>;
  /** Laid over the foot of the timeline, which leaves room for it: it comes and goes without moving a line. */
  over: ReactNode;
  /** False until `children` have their place: where the page opens is chosen once they are there. */
  ready: boolean;
  children?: ReactNode;
}) {
  const { entries, before } = conversation;
  const note = useStill(region);
  const atEnd = useRef(true);
  const pageSeen = usePageSeen();
  const [reading, setReading] = useState(false);

  const look = () => {
    const box = region.current;
    if (!box) return;
    atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
    if (document.visibilityState !== 'visible' || box.clientHeight === 0) return;
    // An entry was seen once its last line was.
    const foot = box.getBoundingClientRect().bottom + 8;
    const read = [...box.querySelectorAll<HTMLElement>('[data-position]')].findLast((row) => row.getBoundingClientRect().bottom <= foot);
    if (read) onSeen(Number(read.dataset.position));
  };
  const place = (top: number) => {
    region.current!.scrollTop = top;
    note();
    look();
  };
  const show = (id: string) => {
    const box = region.current!;
    const row = id === END ? null : box.querySelector<HTMLElement>(`[data-still="${CSS.escape(id)}"]`);
    if (id === END) place(box.scrollHeight);
    else if (row) place(box.scrollTop + row.getBoundingClientRect().top - box.getBoundingClientRect().top - 12);
    return id === END || row !== null;
  };

  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = !ready;
      if (!show('new')) {
        show(END);
        // What was said last is read before what is proposed to answer it.
        const said = entries.findLast(({ kind }) => kind !== 'activity');
        const row = said && region.current!.querySelector(`[data-still="${CSS.escape(said.id)}"]`);
        if (row && row.getBoundingClientRect().top < region.current!.getBoundingClientRect().top) show(said.id);
      }
    } else if (reveal.current && show(reveal.current)) reveal.current = null;
    else look();
  });
  useEffect(look, [pageSeen]);
  // The box below grows as one types: whoever is at the end stays there.
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (atEnd.current) region.current!.scrollTop = region.current!.scrollHeight;
      note();
      look();
    });
    observer.observe(region.current!);
    return () => observer.disconnect();
  }, []);

  const fresh = entries.filter((entry) => entry.position > seen && isNewTo(userId, entry));
  const said = useArrivals(entries, userId, personName);
  const newId = newAfter > 0 ? entries.find((entry) => entry.position > newAfter && isNewTo(userId, entry))?.id : undefined;

  const items: ReactNode[] = [];
  let changes: SupportEntry[] = [];
  let today = '';
  const flush = () => {
    if (changes.length > 0) items.push(<Changes key={changes[0]!.id} entries={changes} userId={userId} personName={personName} nameOf={nameOf} />);
    changes = [];
  };
  for (const entry of entries) {
    const at = dayWords(new Date(entry.createdAt));
    if (at !== today) {
      flush();
      items.push(
        <li key={`day-${entry.id}`} className="flex items-center gap-3 pt-1 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
          {at}
        </li>,
      );
      today = at;
    }
    if (entry.id === newId) {
      flush();
      items.push(
        <li key="new" data-still="new" className="flex items-center gap-3 text-xs font-medium text-primary before:h-px before:w-4 before:bg-primary/50 after:h-px after:flex-1 after:bg-primary/50">
          New since you last looked
        </li>,
      );
    }
    if (entry.kind === 'activity') changes.push(entry);
    else {
      flush();
      items.push(<Entry key={entry.id} databaseId={databaseId} entry={entry} userId={userId} personName={personName} />);
    }
  }
  flush();

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={region}
        role="region"
        aria-label="Timeline"
        tabIndex={0}
        onScroll={() => {
          note();
          look();
        }}
        className="h-full overflow-y-auto overscroll-contain px-4 pb-14 pt-4 [overflow-anchor:none] focus-visible:-outline-offset-2"
      >
        {before === null ? null : (
          <div className="pb-3 text-center">
            <Button variant="outline" size="sm" disabled={reading} onClick={() => (setReading(true), void onEarlier().finally(() => setReading(false)))}>
              {reading ? 'Reading' : 'Show earlier entries'}
            </Button>
          </div>
        )}
        <ol data-entries className="space-y-3">
          {items}
        </ol>
        {children}
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {said}
      </p>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-2 *:pointer-events-auto">
        {fresh.length > 0 ? (
          <Button size="sm" className="mb-1 rounded-full shadow-md" onClick={() => show(fresh[0]!.id)}>
            <ArrowDownIcon />
            {fresh.every(({ kind }) => kind === 'message') ? pluralize(fresh.length, 'new message') : pluralize(fresh.length, 'new entry', 'new entries')} below
          </Button>
        ) : null}
        {over}
      </div>
    </div>
  );
}

/** What came since the page was opened, for the live region: who, and how it begins. */
function useArrivals(entries: SupportEntry[], userId: string, personName: string): string {
  const last = entries.at(-1)?.position ?? 0;
  const known = useRef(last);
  const [said, setSaid] = useState('');
  useEffect(() => {
    const came = entries.filter((entry) => entry.position > known.current && isNewTo(userId, entry));
    known.current = last;
    const latest = came.at(-1);
    if (!latest) return;
    const what = { message: 'New message from', reply: 'New reply from', note: 'New note from', activity: '' }[latest.kind];
    setSaid(`${came.length > 1 ? `${came.length} new entries. ` : ''}${what} ${authorOf(latest, userId, personName)}: ${(latest.text ?? '').slice(0, 140)}`);
  }, [last]);
  return said;
}

const At = ({ at }: { at: string }) => (
  <time dateTime={at} title={formatDateTime(at)} className="numeric">
    {clock.format(new Date(at))}
  </time>
);

/** Many changes in a row take one line until they are asked for. */
const SHOWN = 3;
function Changes({ entries, userId, personName, nameOf }: { entries: SupportEntry[]; userId: string; personName: string; nameOf: (id: string) => string }) {
  const line = (entry: SupportEntry) => (
    <p key={entry.id} className="break-words" dir="auto">
      {activityWords(entry, userId, personName, nameOf)} <span className="ms-1">
        <At at={entry.createdAt} />
      </span>
    </p>
  );
  return (
    <li data-still={entries[0]!.id} className="space-y-0.5 text-center text-xs text-muted-foreground">
      {entries.length <= SHOWN ? (
        entries.map(line)
      ) : (
        <details>
          <summary>{entries.length} changes</summary>
          {entries.map(line)}
        </details>
      )}
    </li>
  );
}

/** Three kinds, told apart by side, by label and by colour (8.1); a note also by its frame and its icon. */
const Entry = memo(function Entry({ databaseId, entry, userId, personName }: { databaseId: string; entry: SupportEntry; userId: string; personName: string }) {
  const { kind, createdAt, text, markdown, status, attachments, shownName, preparedByLabel } = entry;
  const who = authorOf(entry, userId, personName);
  return (
    <li
      data-still={entry.id}
      data-kind={kind}
      data-position={entry.position}
      className={cn(
        'space-y-1.5 rounded-lg border px-3.5 py-2.5',
        kind === 'message' && 'me-auto w-fit max-w-[min(88%,44rem)] bg-card',
        kind === 'reply' && 'ms-auto w-fit max-w-[min(88%,44rem)] border-primary/25 bg-primary/8',
        kind === 'note' && 'border-2 border-dashed border-warning/70 bg-warning/8',
      )}
    >
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
        {kind === 'note' ? <StickyNoteIcon aria-hidden="true" className="size-3.5 self-center text-foreground" /> : null}
        <span className="min-w-0 break-words">
          {kind === 'note' ? <strong className="font-semibold text-foreground">Note for the team</strong> : null}
          {kind === 'note' ? ' by ' : null}
          <strong className="font-semibold text-foreground" dir="auto">
            {who}
          </strong>
          {kind === 'message' ? ' wrote' : kind === 'reply' ? ' replied' : null}
          {kind === 'reply' && shownName ? <Fragment> as {shownName}</Fragment> : null}
          {preparedByLabel ? <Fragment>{kind === 'message' ? ', added by the key ' : ', prepared by the key '}{preparedByLabel}</Fragment> : null}
        </span>
        <span className="ms-auto flex gap-2 whitespace-nowrap ps-2">
          {status ? <span>{STATUS[status]}</span> : null}
          <At at={createdAt} />
        </span>
      </p>
      {/* What a person wrote is text, whatever it looks like (section 11). */}
      {kind === 'message' ? (
        <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-relaxed">
          {text}
        </p>
      ) : (
        <ReplyMarkdown markdown={markdown ?? text ?? ''} />
      )}
      {attachments.length > 0 ? <Images databaseId={databaseId} images={attachments} /> : null}
    </li>
  );
});

function Images({ databaseId, images }: { databaseId: string; images: SupportImage[] }) {
  const [open, setOpen] = useState<SupportImage | null>(null);
  const [lost, setLost] = useState<string[]>([]);
  return (
    <>
      <ul className="flex flex-wrap gap-2 pt-1">
        {images.map((image) => (
          <li key={image.id} className="max-w-full">
            {lost.includes(image.id) ? (
              <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                <ImageOffIcon className="size-4 shrink-0" aria-hidden="true" />
                {image.name} could not be loaded
              </span>
            ) : (
              <button type="button" className="block max-w-full overflow-hidden rounded-md border bg-rail" aria-label={`Open the image ${image.name}`} onClick={() => setOpen(image)}>
                <img
                  src={inboxApi.imageHref(databaseId, image.id)}
                  alt=""
                  loading="lazy"
                  // Its place is kept before it is there, or it would push what is being read.
                  style={{ aspectRatio: `${image.width} / ${image.height}`, height: Math.min(image.height, 176) }}
                  className="max-w-full object-cover"
                  onError={() => setLost((all) => [...all, image.id])}
                />
              </button>
            )}
          </li>
        ))}
      </ul>
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent className="max-w-5xl">
          <DialogTitle className="break-all pr-8">{open?.name}</DialogTitle>
          <DialogDescription className="numeric">
            {open?.width} by {open?.height} pixels
          </DialogDescription>
          {open ? <img src={inboxApi.imageHref(databaseId, open.id)} alt={open.name} className="mx-auto max-h-[75dvh] max-w-full rounded-md object-contain" /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
