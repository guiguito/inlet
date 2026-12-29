import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { ClockIcon, UserRoundIcon } from 'lucide-react';
import type { SupportConversationRow } from '@/lib/support-inbox';
import { usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { WhoElse, whoElse } from './conversation';
import { CLAIMED, FILTERED_WORDS, STATE_WORDS, TagDot, ageWords, isClaimed, isSeen, personName, quoted, senderWords, subjectOf } from './parts';
import { useStill } from './use-conversation';

const TAGS_SHOWN = 3;

/** The conversations of a view or of a search, one under the other (8.1). */
export function ConversationList({
  rows,
  open,
  userId,
  nameOf,
  selected,
  onSelect,
}: {
  rows: SupportConversationRow[];
  /** The ID of the one that is open. */
  open: string | null;
  userId: string;
  nameOf: (id: string) => string;
  /** Null for whoever may change nothing. */
  selected: Set<string> | null;
  onSelect: (row: SupportConversationRow, on: boolean, range: boolean) => void;
}) {
  const region = useRef<HTMLDivElement>(null);
  const note = useStill(region, { atTop: 'follows' });
  useEffect(() => {
    if (open) region.current?.querySelector(`[data-still="${CSS.escape(open)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
    <div ref={region} onScroll={note} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]">
      <ul aria-label="Conversations" className="divide-y">
        {rows.map((row) => (
          <Row key={row.id} row={row} open={row.id === open} userId={userId} nameOf={nameOf} selected={selected ? selected.has(row.id) : null} onSelect={onSelect} />
        ))}
      </ul>
    </div>
  );
}

function Row({ row, open, userId, nameOf, selected, onSelect }: { row: SupportConversationRow; open: boolean; userId: string; nameOf: (id: string) => string; selected: boolean | null; onSelect: (row: SupportConversationRow, on: boolean, range: boolean) => void }) {
  const { to } = usePlace();
  const range = useRef(false);
  const { requester, lastMessage, tags, assignee, unread } = row;
  const name = personName(requester);
  const others = whoElse(row.presence, userId, nameOf);
  /** A subject is the beginning of the first message, until somebody changes it: until then, saying both says one thing twice. */
  const repeats = lastMessage?.kind === 'message' && !(lastMessage.email && senderWords(lastMessage.email)) && lastMessage.line.trimEnd() === row.subject;
  const snooze = row.snoozedGroup ? 'Until a crash is fixed' : row.snoozedUntilReply ? 'Until they write' : row.snoozedUntil ? `Until ${formatDateTime(row.snoozedUntil)}` : null;
  return (
    <li data-still={row.id} className={cn('relative flex gap-2.5 px-3 py-2.5 hover:bg-accent/50', open && 'bg-primary/6 hover:bg-primary/6', selected && !open && 'bg-accent/70')}>
      {open ? <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5 bg-primary" /> : null}
      {selected === null ? null : (
        // Over the link that covers the row, and as large as a finger.
        <span className="relative z-10 -m-2 grid h-9 w-8 shrink-0 place-items-center">
          <Checkbox aria-label={`Select conversation ${row.number}, ${isSeen(row.subject) ? quoted(row.subject) : 'no subject'}`} checked={selected} onClick={(event) => (range.current = event.shiftKey)} onCheckedChange={(on) => onSelect(row, on === true, range.current)} />
        </span>
      )}
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="flex items-baseline gap-2 text-[13px]">
          {unread ? (
            <span className="size-2 shrink-0 self-center rounded-full bg-primary">
              <span className="sr-only">Unread.</span>
            </span>
          ) : null}
          <span dir="auto" className={cn('min-w-0 truncate', unread ? 'font-semibold' : 'text-muted-foreground')}>
            {name}
          </span>
          <span className="numeric ms-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground" title={formatDateTime(row.awaitingSince ?? row.lastEntryAt)}>
            {row.awaitingSince ? `Waits ${ageWords(row.awaitingSince)}` : formatRelative(row.lastEntryAt)}
          </span>
        </p>
        {/* Whom the team wrote to first claims nothing. */}
        {isClaimed(requester) && row.source !== 'team' ? <p className="text-xs text-muted-foreground">{CLAIMED}</p> : null}
        <Link to={to({ conversation: row.id, about: null })} aria-current={open ? 'true' : undefined} dir="auto" className={cn('block truncate text-left text-sm after:absolute after:inset-0 focus-visible:outline-hidden focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring', unread ? 'font-semibold' : 'font-medium')}>
          {subjectOf(row.subject)}
        </Link>
        {/* Who is here takes the place of words that are there already, so that nobody who comes or goes moves the rows below. */}
        {repeats ? null : (
          <p dir={others ? undefined : 'auto'} className={cn('text-left text-[13px]', others ? 'flex gap-1 font-medium text-primary' : 'truncate text-muted-foreground')}>
            {others ? (
              <WhoElse who={others} />
            ) : (
              <>
                {lastMessage?.kind === 'reply' ? <span className="text-foreground">{lastMessage.leaving ? 'Reply on its way: ' : 'Replied: '}</span> : null}
                {lastMessage?.email && senderWords(lastMessage.email) ? <span className="text-foreground">{lastMessage.email.sender ?? 'An unknown sender'} ({senderWords(lastMessage.email)}): </span> : null}
                {lastMessage?.line ?? 'Nothing written yet'}
              </>
            )}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground">
          {/* On the card's own ground: on a tinted row its text would be too faint. */}
          {row.priority === 'urgent' ? (
            <Badge variant="destructive" className="border-destructive/50 bg-card">
              Urgent
            </Badge>
          ) : null}
          {row.isLate ? (
            <Badge variant="destructive" className="border-destructive/50 bg-card">
              Late
            </Badge>
          ) : null}
          {row.proposal ? <Badge variant="primary">{row.proposal.stale ? 'Reply to review, out of date' : 'Reply to review'}</Badge> : null}
          {repeats && others ? <span className="flex min-w-0 gap-1 font-medium text-primary"><WhoElse who={others} /></span> : <span>{row.filteredReason ? (FILTERED_WORDS[row.filteredReason] ?? 'Filtered') : STATE_WORDS[row.state]}</span>}
          {snooze ? (
            <span className="inline-flex items-center gap-1">
              <ClockIcon aria-hidden="true" className="size-3" />
              {snooze}
            </span>
          ) : null}
          {tags.slice(0, TAGS_SHOWN).map((tag) => (
            <span key={tag.id} className="inline-flex max-w-32 items-center gap-1">
              <TagDot color={tag.color} />
              <span className="truncate" dir="auto">
                {tag.name}
              </span>
            </span>
          ))}
          {tags.length > TAGS_SHOWN ? <span>{pluralize(tags.length - TAGS_SHOWN, 'more tag')}</span> : null}
          <span className="ms-auto inline-flex max-w-36 items-center gap-1">
            {assignee ? (
              <>
                <UserRoundIcon aria-hidden="true" className="size-3 shrink-0" />
                <span className="truncate">{assignee.id === userId ? 'You' : assignee.name}</span>
              </>
            ) : (
              'Unassigned'
            )}
          </span>
        </div>
      </div>
    </li>
  );
}
