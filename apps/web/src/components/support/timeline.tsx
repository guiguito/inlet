import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowDownIcon, DownloadIcon, ImageOffIcon, StickyNoteIcon } from 'lucide-react';
import { inboxApi, isImage, type SupportConversation, type SupportEntry, type SupportFile, type SupportImage, type SupportRating } from '@/lib/support-inbox';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatBytes, formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { MailMessage, Received, type MailActs } from './email-entry';
import { activityWords, authorOf } from './entry-words';
import { isMovedSince } from './participants';
import { CLAIMED, senderWords, withoutDirection } from './parts';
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
  claimed,
  nameOf,
  crashOf,
  editable,
  mail,
  newAfter,
  seen,
  gap,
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
  /** Said beside that name wherever nothing but their own word stands behind it. */
  claimed: boolean;
  nameOf: (id: string) => string;
  /** The title of a crash group, to who can read it. */
  crashOf: (groupId: string) => string | null;
  editable: boolean;
  /** What may be done with a message that came by email. */
  mail: MailActs;
  newAfter: number;
  seen: number;
  /** Something after `seen` is not on the page yet. */
  gap: boolean;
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
  /** As of the last drawing, for what outlives it. */
  const looks = useRef(() => {});
  const note = useStill(region, { onMoved: () => looks.current() });
  /** Up to where the end of an entry was on screen. */
  const readUpTo = useRef(0);
  const atEnd = useRef(true);
  const strip = useRef<HTMLDivElement>(null);
  /** The first of what is still to be read is on screen, but not its end. */
  const [cut, setCut] = useState(false);
  const fresh = entries.filter((entry) => entry.position > seen && isNewTo(userId, entry));
  const pageSeen = usePageSeen();
  const [reading, setReading] = useState(false);

  const look = () => {
    const box = region.current;
    if (!box) return;
    atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
    if (document.visibilityState !== 'visible' || box.clientHeight === 0) return;
    // An entry was seen once its last line was, and what lies over the foot of the timeline hides what is behind it.
    const foot = Math.min(box.getBoundingClientRect().bottom, strip.current?.getBoundingClientRect().top ?? Infinity) + 8;
    const all = [...box.querySelectorAll<HTMLElement>('[data-position]')];
    const read = all.findLast((row) => row.getBoundingClientRect().bottom <= foot);
    // What came between is still to be read, and to be shown: nothing after it counts as seen (SU-112).
    if (read && !gap) {
      readUpTo.current = Math.max(readUpTo.current, Number(read.dataset.position));
      onSeen(Number(read.dataset.position));
    }
    const upTo = Math.max(seen, Number(read?.dataset.position ?? 0));
    const next = all.find((row) => Number(row.dataset.position) > upTo);
    setCut(next !== undefined && next.getBoundingClientRect().top < foot - 24);
  };
  looks.current = look;
  const place = (top: number, looking = true) => {
    region.current!.scrollTop = top;
    note();
    if (looking) look();
  };
  /** What was not read yet is not jumped over: it is shown first. */
  const show = (wantedId: string, first = false) => {
    const box = region.current!;
    const unread = first || wantedId === 'new' ? undefined : fresh[0];
    const after = entries.find(({ id }) => id === wantedId)?.position ?? Infinity;
    const id = unread && unread.position < after ? unread.id : wantedId;
    const row = id === END ? null : box.querySelector<HTMLElement>(`[data-still="${CSS.escape(id)}"]`);
    if (id === END) place(box.scrollHeight, !first);
    else if (row) place(box.scrollTop + row.getBoundingClientRect().top - box.getBoundingClientRect().top - 12, !first);
    return id === END || row !== null;
  };

  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = !ready;
      if (!show('new')) {
        show(END, true);
        // What was said last is read before what is proposed to answer it.
        const said = entries.findLast(({ kind }) => kind !== 'activity');
        const row = said && region.current!.querySelector(`[data-still="${CSS.escape(said.id)}"]`);
        if (row && row.getBoundingClientRect().top < region.current!.getBoundingClientRect().top) show(said.id, true);
      }
      // Not on the way there: the end of a long message was never on screen.
      if (ready) look();
      return;
    }
    // What was to be shown because it was not read, and was read since: the reader is not taken back to it.
    if ((entries.find(({ id }) => id === reveal.current)?.position ?? Infinity) <= readUpTo.current) reveal.current = null;
    if (reveal.current && show(reveal.current)) reveal.current = null;
    else look();
  });
  useEffect(look, [pageSeen]);
  // The box below grows as one types: whoever is at the end stays there.
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      // Room for all that lies over the foot, or its last lines could not be reached. It never shrinks: that would move what is read.
      const over = strip.current!.offsetHeight + 12;
      if (over > parseFloat(getComputedStyle(region.current!).paddingBottom)) region.current!.style.paddingBottom = `${over}px`;
      if (atEnd.current) region.current!.scrollTop = region.current!.scrollHeight;
      note();
      looks.current();
    });
    observer.observe(region.current!);
    observer.observe(strip.current!);
    return () => observer.disconnect();
  }, []);

  /** What an entry says of who takes part: the same object for as long as it says the same. */
  const about = useMemo(() => ({ id: conversation.id, subject: conversation.subject, requester: conversation.requester, participants: conversation.participants, filteredReason: conversation.filteredReason }), [conversation.id, conversation.subject, conversation.requester, conversation.participants, conversation.filteredReason]);
  const addressOf = (id: string) => conversation.participants.find((one) => one.id === id && !one.isRequester)?.email ?? null;

  const said = useArrivals(entries, userId, personName);
  const newId = newAfter > 0 ? entries.find((entry) => entry.position > newAfter && isNewTo(userId, entry))?.id : undefined;

  const items: ReactNode[] = [];
  let changes: SupportEntry[] = [];
  let today = '';
  const flush = () => {
    if (changes.length > 0) items.push(<Changes key={changes[0]!.id} entries={changes} userId={userId} personName={personName} nameOf={nameOf} crashOf={crashOf} addressOf={addressOf} />);
    changes = [];
  };
  const dayOf = (createdAt: string, key: string) => {
    const at = dayWords(new Date(createdAt));
    if (at === today) return;
    flush();
    items.push(
      <li key={`day-${key}`} className="flex items-center gap-3 pt-1 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
        {at}
      </li>,
    );
    today = at;
  };
  // SU-125: each answer where it was given, among what was written then. One older than what is shown waits for its part.
  const oldest = before === null ? '' : (entries[0]?.createdAt ?? '');
  const ratings = conversation.ratings.filter(({ createdAt }) => createdAt >= oldest).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const answeredBefore = (at?: string) => {
    while (ratings.length > 0 && (at === undefined || ratings[0]!.createdAt <= at)) {
      const rating = ratings.shift()!;
      dayOf(rating.createdAt, rating.solution);
      flush();
      items.push(<Rating key={rating.solution} rating={rating} />);
    }
  };
  for (const entry of entries) {
    answeredBefore(entry.createdAt);
    dayOf(entry.createdAt, entry.id);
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
      items.push(<Entry key={entry.id} databaseId={databaseId} entry={entry} userId={userId} personName={personName} claimed={claimed} about={about} editable={editable} mail={mail} movedSince={entry.deliveries.length > 0 && isMovedSince(entry, entries)} />);
    }
  }
  answeredBefore();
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
        className="h-full overflow-y-auto overscroll-contain px-4 pb-14 pt-3 [overflow-anchor:none] focus-visible:-outline-offset-2"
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
          <Button size="sm" className="mb-1 rounded-full shadow-md" onClick={() => (cut ? place(region.current!.scrollTop + region.current!.clientHeight * 0.75) : show(fresh[0]!.id))}>
            <ArrowDownIcon />
            {cut && fresh.length === 1 ? 'The rest is' : fresh.every(({ kind }) => kind === 'message') ? pluralize(fresh.length, 'new message') : pluralize(fresh.length, 'new entry', 'new entries')} below
          </Button>
        ) : null}
        <div ref={strip} className="w-full">
          {over}
        </div>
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
    setSaid(`${came.length > 1 ? `${came.length} new entries. ` : ''}${what} ${authorOf(latest, userId, personName)}${latest.email && senderWords(latest.email) ? ` (${senderWords(latest.email)})` : ''}${latest.email?.folded ? ', folded' : `: ${(latest.text ?? '').slice(0, 140)}`}`);
  }, [last]);
  return said;
}

const At = ({ at }: { at: string }) => (
  <time dateTime={at} title={formatDateTime(at)} className="numeric">
    {clock.format(new Date(at))}
  </time>
);

/** SU-125: an answer is the person's own word, and may be changed for seven days. */
function Rating({ rating: { solution, answer, comment, by, createdAt, changedAt } }: { rating: SupportRating }) {
  const [open, setOpen] = useState(false);
  const long = comment !== null && (comment.length > 300 || comment.split('\n').length > 4);
  return (
    <li data-still={`rating-${solution}`} data-testid="rating" className="mx-auto max-w-[36rem] space-y-1 rounded-lg border bg-card px-3 py-2 text-[13px]">
      <p className="font-medium">
        {answer === 'yes' ? 'Yes, it solved their problem' : 'No, it did not solve their problem'} <span className="ms-1 text-xs font-normal text-muted-foreground"><At at={createdAt} /></span>
      </p>
      {/* Written by a person: text, and never more. */}
      {comment ? (
        <>
          <p className={cn('whitespace-pre-wrap break-words', long && !open && 'line-clamp-4')} dir="auto">
            {comment}
          </p>
          {long ? (
            <Button variant="link" size="sm" className="h-auto p-0 text-[13px]" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Show less of the comment' : 'Show the whole comment'}
            </Button>
          ) : null}
        </>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Asked about the solution of {formatDateTime(solution)}.{changedAt !== createdAt ? ` Changed on ${formatDateTime(changedAt)}.` : ''}
        {by === 'email' ? ' Answered by the link of an email, which somebody it was forwarded to may have followed.' : ''}
      </p>
    </li>
  );
}

/** Many changes in a row take one line until they are asked for. */
const SHOWN = 3;
function Changes({ entries, userId, personName, nameOf, crashOf, addressOf }: { entries: SupportEntry[]; userId: string; personName: string; nameOf: (id: string) => string; crashOf: (groupId: string) => string | null; addressOf: (participantId: string) => string | null }) {
  const line = (entry: SupportEntry) => (
    <p key={entry.id} className="break-words" dir="auto">
      {activityWords(entry, userId, personName, nameOf, crashOf, addressOf)} <span className="ms-1">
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
type About = Pick<SupportConversation, 'id' | 'subject' | 'requester' | 'participants' | 'filteredReason'>;
const Entry = memo(function Entry({ databaseId, entry, userId, personName, claimed, about: conversation, editable, mail, movedSince }: { databaseId: string; entry: SupportEntry; userId: string; personName: string; claimed: boolean; about: About; editable: boolean; mail: MailActs; movedSince: boolean }) {
  const { kind, createdAt, text, markdown, status, attachments, shownName, preparedByLabel, email } = entry;
  // Of an email, what is to be known of its sender stands under this line, in words of its own.
  const about = !email && claimed && !preparedByLabel ? CLAIMED : null;
  const who = authorOf(entry, userId, personName);
  const files = (
    <>
      {attachments.some(isImage) ? <Images databaseId={databaseId} images={attachments.filter(isImage)} /> : null}
      {attachments.some((file) => !isImage(file)) ? <Files databaseId={databaseId} files={attachments.filter((file) => !isImage(file))} /> : null}
    </>
  );
  // What a person wrote is text, whatever it looks like (section 11).
  const words = text ? (
    <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-relaxed">
      {text}
    </p>
  ) : null;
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
          {kind === 'message' ? `${about ? ` (${about})` : ''} wrote${email ? ' by email' : ''}` : kind === 'reply' ? ' replied' : null}
          {kind === 'reply' && shownName ? <Fragment> as {shownName}</Fragment> : null}
          {preparedByLabel ? <Fragment>{kind === 'message' ? ', added by the key ' : ', prepared by the key '}{preparedByLabel}</Fragment> : null}
        </span>
        <span className="ms-auto flex gap-2 whitespace-nowrap ps-2">
          {/* By email, each has a state of their own below: one word for all would claim that somebody was reached. */}
          {status && (status === 'leaving' || entry.deliveries.length === 0) ? <span>{STATUS[status]}</span> : null}
          <At at={createdAt} />
        </span>
      </p>
      {email ? (
        <MailMessage databaseId={databaseId} conversationId={conversation.id} entry={entry} email={email} subject={conversation.subject} participants={conversation.participants} acts={mail}>
          {words}
          {files}
        </MailMessage>
      ) : (
        <>
          {kind === 'message' ? words : <ReplyMarkdown markdown={markdown ?? text ?? ''} />}
          {files}
        </>
      )}
      {kind === 'reply' ? <Received databaseId={databaseId} conversation={conversation} entry={entry} movedSince={movedSince} editable={editable} /> : null}
    </li>
  );
});

/** SU-060: to be downloaded, and never opened here. The type is of the bytes, since the name may lie. */
function Files({ databaseId, files }: { databaseId: string; files: SupportFile[] }) {
  return (
    <ul className="space-y-1 pt-1 text-[13px]">
      {files.map(({ id, name, type, bytes }) => (
        <li key={id} className="flex flex-wrap items-baseline gap-x-1.5">
          <DownloadIcon className="size-3.5 shrink-0 self-center text-muted-foreground" aria-hidden="true" />
          <a href={inboxApi.imageHref(databaseId, id)} download className="min-w-0 break-all underline underline-offset-2">
            <bdi>{withoutDirection(name)}</bdi>
          </a>
          <span className="text-muted-foreground">
            {type ?? 'unknown type'}, {formatBytes(bytes)}
          </span>
        </li>
      ))}
    </ul>
  );
}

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
                <span><bdi>{withoutDirection(image.name)}</bdi> could not be loaded</span>
              </span>
            ) : (
              <button type="button" className="block max-w-full overflow-hidden rounded-md border bg-rail" aria-label={`Open the image ${withoutDirection(image.name)}`} onClick={() => setOpen(image)}>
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
          <DialogTitle className="break-all pr-8">{withoutDirection(open?.name ?? '')}</DialogTitle>
          <DialogDescription className="numeric">
            {open?.width} by {open?.height} pixels
          </DialogDescription>
          {open ? <img src={inboxApi.imageHref(databaseId, open.id)} alt={open.name} className="mx-auto max-h-[75dvh] max-w-full rounded-md object-contain" /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
