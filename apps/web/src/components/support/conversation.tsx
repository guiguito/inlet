import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, CheckIcon, EllipsisIcon, RotateCcwIcon, UserRoundIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError, type Member, type SupportDatabase } from '@/lib/api';
import { inboxApi, isSessionError, type SupportChange, type SupportConversation, type SupportConversationPage } from '@/lib/support-inbox';
import { errorText, useAct, usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatDateTime } from '@/lib/format';
import { ConversationDialog, blockIn, blockOf, type Asking } from './conversation-dialogs';
import { moveBox } from './drafts';
import { backWords } from './entry-words';
import { LinkDialog, crashWord, useCrashDatabases, mayLink, useCrashLinks, useFreshLinks, useStayed } from './link-dialog';
import { FILTERED_WORDS, STATE_WORDS, ageWords, capital, isClaimed, personName, subjectOf, useRefreshInbox } from './parts';
import { TakingDialog, isGiven, useFreshReach, inAppAlone, useLinkedEmail, whomChanged, type Taking } from './participants';
import { Proposal } from './proposal';
import { ReplyBox } from './reply-box';
import { useShortcuts } from './shortcuts';
import { SnoozeMenu, type Snooze } from './snooze-menu';
import { TagBar } from './tag-bar';
import { Timeline } from './timeline';
import { EVERY_MS, catchUp, isNewTo, readEarlier, usePageSeen } from './use-conversation';

const FILTERED_DAYS = 30;
/** Since the last letter: past it, they are looking and no longer writing (SU-084). */
const WRITING_MS = 8_000;

/** Who else is here, and what they do. Their own name is not told to a member. */
export function whoElse(presence: SupportConversation['presence'], userId: string, nameOf: (id: string) => string): { names: string; do: string } | null {
  const others = presence.filter((one) => one.userId !== userId);
  const writing = others.filter((one) => one.writing);
  const some = writing.length > 0 ? writing : others;
  if (some.length === 0) return null;
  return { names: new Intl.ListFormat('en').format(some.map((one) => nameOf(one.userId))), do: `${some.length === 1 ? 'is' : 'are'} ${writing.length > 0 ? 'writing' : 'here'}` };
}

/** What they are doing matters more than the end of a long name, which alone is cut. */
export function WhoElse({ who }: { who: { names: string; do: string } }) {
  return (
    <>
      <span className="min-w-8 truncate" title={who.names}>
        {who.names}
      </span>{' '}
      <span className="shrink-0 whitespace-pre">{who.do}</span>
    </>
  );
}

/** One conversation, open: what it is, what was said, and the box to answer in (8.1). */
export function Conversation({
  database,
  conversation,
  asked,
  fetched,
  error,
  members,
  userId,
  editable,
  isAdmin,
  nameOf,
  strip,
  wanted,
  onGone,
}: {
  database: SupportDatabase;
  conversation: SupportConversation;
  asked: string;
  /** False while this is what was held from an earlier visit. */
  fetched: boolean;
  /** The last answer was a refusal, or none came. */
  error: unknown;
  members: Member[];
  userId: string;
  editable: boolean;
  isAdmin: boolean;
  nameOf: (id: string) => string;
  /** The replies that can still be taken back. */
  strip: ReactNode;
  wanted: RefObject<string | null>;
  onGone: () => void;
}) {
  const { id, requester, entries } = conversation;
  const { go } = usePlace();
  const queryClient = useQueryClient();
  const refresh = useRefreshInbox(database.id);
  const pageSeen = usePageSeen();
  const region = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [asking, setAsking] = useState<Asking | 'link' | null>(null);
  const [taking, setTaking] = useState<Taking | null>(null);
  const [snoozing, setSnoozing] = useState(false);
  const reach = useFreshReach(database, conversation);
  const linked = useLinkedEmail(database.id).data;
  const isLinked = linked != null;
  const mail = useMemo(() => ({ onAdd: editable && isLinked ? (address: string) => setTaking({ what: 'add', address }) : null, isAdmin }), [editable, isLinked, isAdmin]);
  const isCurrent = reach.data !== undefined && reach.data.position >= whomChanged(entries);
  const last = entries.at(-1)?.position ?? 0;
  const deleted = error instanceof ApiError && error.code === 'conversation_not_found';
  const name = personName(requester);

  // --- What the reader has had under their eyes (SU-082, SU-112) -----------------

  // Opened for the first time, it begins at its end, and nothing was read yet: the timeline says what is on screen.
  const [newAfter, setNewAfter] = useState(() => (conversation.readTo ? conversation.readTo : last));
  const lastSeen = useRef(conversation.readTo ?? 0);
  const [seen, setSeen] = useState(lastSeen.current);
  const onSeen = useCallback((position: number) => {
    if (position <= lastSeen.current) return;
    lastSeen.current = position;
    setSeen(position);
  }, []);
  const marked = useRef(conversation.readTo ?? 0);
  useEffect(() => {
    if (!pageSeen || seen <= marked.current) return;
    marked.current = seen;
    void inboxApi.markRead(database.id, id, seen).then(
      () => {
        // Beside whatever is being read at this moment: dropping that would leave the page a turn behind.
        queryClient.setQueryData<SupportConversation>(['support-conversation', database.id, asked], (held) => held && { ...held, readTo: Math.max(held.readTo ?? 0, seen) });
        for (const list of ['support-conversations', 'support-search'])
          queryClient.setQueriesData<SupportConversationPage>({ queryKey: [list, database.id] }, (page) => page && { ...page, conversations: page.conversations.map((row) => (row.id === id ? { ...row, unread: false } : row)) });
      },
      // Said again with the next entry, or at the next visit.
      () => (marked.current = 0),
    );
  }, [seen, pageSeen]);

  const reveal = useRef<string | null>(null);
  const [, draw] = useReducer((count: number) => count + 1, 0);
  const onShow = useCallback((entry: string | null, focus: boolean) => {
    reveal.current = entry;
    if (focus) region.current?.focus({ preventScroll: true });
    draw();
  }, []);
  // Opened again after a while: what had been held was drawn at once, and the first answer shows what is new in it.
  const opened = useRef({ last, fresh: fetched });
  if (fetched && !opened.current.fresh) {
    opened.current.fresh = true;
    reveal.current = entries.find((entry) => entry.position > opened.current.last && isNewTo(userId, entry))?.id ?? null;
  }

  // More was written since they last looked than a page holds: all of it is read here, and shown from its beginning (SU-112).
  const gap = seen > 0 && conversation.before !== null && entries[0] !== undefined && entries[0].position > seen + 1;
  const hadGap = useRef(gap);
  if (hadGap.current && !gap) reveal.current = entries.find((entry) => entry.position > seen && isNewTo(userId, entry))?.id ?? null;
  hadGap.current = gap;
  useEffect(() => {
    if (!gap) return;
    let timer: number | undefined;
    let over = false;
    // Until all of it is there: nothing counts as read before.
    const ask = () =>
      void catchUp(queryClient, database.id, asked, lastSeen.current)
        .catch(() => {})
        .finally(() => {
          if (!over) timer = window.setTimeout(ask, EVERY_MS);
        });
    ask();
    return () => {
      over = true;
      window.clearTimeout(timer);
    };
  }, [gap, asked]);

  // The heading takes the focus: letters work from there, and whoever hears the page hears where they are.
  const toBox = useRef(wanted.current === id);
  useEffect(() => {
    if (!toBox.current) heading.current?.focus({ preventScroll: true });
  }, []);

  // SU-017: a colleague merged it into another while it was open. What was being written goes along.
  const was = useRef(id);
  useEffect(() => {
    if (was.current === id) return;
    const place = (conversationId: string) => ({ userId, databaseId: database.id, conversationId });
    moveBox(place(was.current), place(id), conversation.draft);
    was.current = id;
    // The entries have other positions now, and so has what this member had read.
    lastSeen.current = conversation.readTo ?? 0;
    marked.current = lastSeen.current;
    setSeen(lastSeen.current);
    setNewAfter(conversation.readTo ? conversation.readTo : last);
  }, [id]);

  // --- Presence (SU-084) -----------------------------------------------------------

  const typed = useRef(0);
  const say = useRef(() => {});
  useEffect(() => {
    if (!pageSeen) return;
    say.current = () => void inboxApi.present(database.id, id, Date.now() - typed.current < WRITING_MS).catch(() => {});
    const leave = () => void inboxApi.absent(database.id, id).catch(() => {});
    say.current();
    const timer = window.setInterval(() => say.current(), EVERY_MS);
    window.addEventListener('pagehide', leave);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', leave);
      say.current = () => {};
      leave();
    };
  }, [id, pageSeen]);
  const onTyping = useCallback((writing: boolean) => {
    const before = Date.now() - typed.current < WRITING_MS;
    typed.current = writing ? Date.now() : 0;
    // Said at once when it changes, so that a colleague sees it within five seconds.
    if (before !== writing) say.current();
  }, []);
  const others = whoElse(conversation.presence, userId, nameOf);

  // --- Crashes (SU-015, SU-072) -------------------------------------------------------

  const links = useCrashLinks(database.id, id);
  useFreshLinks(database.id, conversation);
  const crashDatabases = useCrashDatabases(database.id, id, database.projectId, useStayed() && editable);
  const linkTo = (groupId: string | null) => links.data?.find((link) => link.groupId === groupId);
  const crashOf = (groupId: string) => {
    const link = linkTo(groupId);
    return link?.readable ? link.title : null;
  };
  // A crash that was opened again by hand leaves no entry here: what may be waited for is read when it is asked.
  useEffect(() => {
    if (snoozing) void links.refetch();
  }, [snoozing]);
  const awaited = linkTo(conversation.snoozedGroup);
  const open = links.data?.flatMap((link) => (link.readable && link.state === 'open' ? [link] : [])) ?? [];
  const back = backWords(conversation, links.data);

  // --- Changes ----------------------------------------------------------------------

  const useChange = () => useAct({ mutationFn: (patch: SupportChange) => inboxApi.change(database.id, id, patch), onSuccess: refresh, onError: (error) => void toast.error(errorText(error)) });
  // One each: two quick presses on two things are two acts.
  const assign = useChange();
  const move = useChange();
  // A crash that was fixed or unlinked meanwhile is no longer to be offered.
  const snooze = useAct({
    mutationFn: (value: Snooze) => inboxApi.change(database.id, id, { snooze: value }),
    onSuccess: refresh,
    onError: (error) => {
      toast.error(errorText(error));
      void links.refetch();
    },
  });
  const rank = useChange();
  const restore = useAct({
    mutationFn: () => inboxApi.restore(database.id, id),
    onSuccess: async () => {
      heading.current?.focus();
      await refresh();
    },
    onError: (error) => void toast.error(errorText(error)),
  });
  const target = blockOf(requester);
  const blocks = useQuery({ queryKey: ['support-blocks', database.id], queryFn: () => api.listSupportBlocks(database.id) });
  const block = blockIn(blocks.data, requester);
  const lift = useAct({
    mutationFn: () => api.liftSupportBlock(database.id, block!.id),
    onSuccess: async () => {
      toast.success(block!.kind === 'domain' ? `Mail from ${block!.value} comes to the inbox again.` : `${name} can write to you again.`);
      await queryClient.invalidateQueries({ queryKey: ['support-blocks', database.id] });
    },
    onError: (error) => void toast.error(errorText(error)),
  });

  const { state, filteredReason } = conversation;
  const solved = state === 'solved';
  const snoozed = conversation.snoozedUntil !== null || conversation.snoozedUntilReply || conversation.snoozedGroup !== null;
  const inbox = editable && !filteredReason;
  const onSnooze = (value: Snooze) => snooze.mutate(value);
  useShortcuts({
    a: editable && conversation.assignee?.id !== userId ? () => assign.mutate({ assigneeId: userId }) : undefined,
    e: inbox && !solved ? () => move.mutate({ state: 'solved' }) : undefined,
    z: inbox && !solved ? () => setSnoozing(true) : undefined,
  });

  const assignable = members.filter(({ effectiveRole }) => effectiveRole !== 'viewer');
  const { assignee } = conversation;

  return (
    <section aria-label="Conversation" className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 space-y-1.5 border-b px-4 py-2">
        <div className="space-y-0.5">
          {/* Who else is here comes and goes in the line of the subject, which gives way: no message below moves. */}
          <div className="flex h-7 items-center gap-2">
            <Button variant="ghost" size="icon-sm" className="-ml-2 @min-[44rem]/inbox:hidden" aria-label="Inbox" title="Back to the inbox" onClick={() => go({ conversation: null, about: null })}>
              <ArrowLeftIcon />
            </Button>
            <h2 ref={heading} tabIndex={-1} dir="auto" className="min-w-0 grow truncate text-left text-base font-semibold tracking-tight outline-hidden focus-visible:outline-hidden" title={conversation.subject}>
              {subjectOf(conversation.subject)}
            </h2>
            {others ? (
              // The names give way before the subject does, down to a few letters.
              <span data-testid="presence" className="flex min-w-31 shrink-999 items-center gap-1 text-[13px]">
                <span aria-hidden="true" className="me-0.5 size-2 shrink-0 rounded-full bg-primary" />
                <WhoElse who={others} />
              </span>
            ) : null}
            <Button variant="ghost" size="icon-sm" className="-mr-2 @min-[60rem]/inbox:hidden" aria-label={`About ${requester.name ?? 'this person'}`} title={`About ${name}`} onClick={() => go({ about: '1' })}>
              <UserRoundIcon />
            </Button>
          </div>
          <div className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
            <span className="numeric">Conversation {conversation.number}</span>
            <span className="font-medium text-foreground">{STATE_WORDS[state]}</span>
            {conversation.awaitingSince ? <span>Waits {ageWords(conversation.awaitingSince)}</span> : null}
            {conversation.isLate ? <Badge variant="destructive">Late</Badge> : null}
            {conversation.priority === 'urgent' ? <Badge variant="destructive">Urgent</Badge> : null}
            <TagBar databaseId={database.id} conversationId={id} tags={conversation.tags} editable={editable} />
          </div>
        </div>
        {editable ? (
          <div className="flex flex-wrap items-center gap-1.5 @min-[44rem]/inbox:gap-2">
            <select className="select-native h-8 min-w-26 max-w-44 flex-1 text-[13px]" aria-label="Assigned to" title="Assign to me (a)" value={assignee?.id ?? ''} onChange={(event) => assign.mutate({ assigneeId: event.target.value || null })}>
              <option value="">Unassigned</option>
              {assignee && !assignable.some((member) => member.userId === assignee.id) ? <option value={assignee.id}>{assignee.name}</option> : null}
              {assignable.map((member) => (
                <option key={member.userId} value={member.userId}>
                  {member.displayName}
                  {member.userId === userId ? ' (you)' : ''}
                </option>
              ))}
            </select>
            {inbox ? (
              <>
                {solved ? (
                  <Button variant="outline" size="sm" className="px-2.5" onClick={() => move.mutate({ state: 'open' })}>
                    <RotateCcwIcon />
                    Open again
                  </Button>
                ) : (
                  <>
                    <SnoozeMenu snoozed={snoozed} crashes={open} open={snoozing} onOpenChange={setSnoozing} onSnooze={onSnooze} onDate={() => setAsking('snooze')} />
                    <Button variant="outline" size="sm" className="px-2.5" title="Solve (e)" onClick={() => move.mutate({ state: 'solved' })}>
                      <CheckIcon />
                      Solve
                    </Button>
                  </>
                )}
              </>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon-sm" className="ms-auto" aria-label="More actions" title="More actions">
                  <EllipsisIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-w-72">
                {inbox && state !== 'waiting' ? <DropdownMenuItem onSelect={() => move.mutate({ state: 'waiting' })}>Mark as waiting for the person</DropdownMenuItem> : null}
                {inbox && state !== 'open' && !solved ? <DropdownMenuItem onSelect={() => move.mutate({ state: 'open' })}>Mark as open</DropdownMenuItem> : null}
                <DropdownMenuItem onSelect={() => rank.mutate({ priority: conversation.priority === 'urgent' ? 'normal' : 'urgent' })}>{conversation.priority === 'urgent' ? 'Mark as not urgent' : 'Mark as urgent'}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setAsking('subject')}>Change the subject…</DropdownMenuItem>
                {mayLink(crashDatabases) ? <DropdownMenuItem onSelect={() => setAsking('link')}>Link a crash…</DropdownMenuItem> : null}
                {inbox ? <DropdownMenuItem onSelect={() => setAsking('merge')}>Merge into another…</DropdownMenuItem> : null}
                {requester.userIdVerified ? null : <DropdownMenuItem onSelect={() => setAsking('attach')}>Attach to a user ID…</DropdownMenuItem>}
                <DropdownMenuSeparator />
                {filteredReason ? <DropdownMenuItem onSelect={() => restore.mutate()}>Bring back to the inbox</DropdownMenuItem> : <DropdownMenuItem onSelect={() => setAsking('spam')}>Mark as spam…</DropdownMenuItem>}
                {block ? <DropdownMenuItem onSelect={() => lift.mutate()}>{block.kind === 'domain' ? `Lift the block of ${block.value}` : 'Lift the block'}</DropdownMenuItem> : target ? <DropdownMenuItem onSelect={() => setAsking('block')}>Block the person…</DropdownMenuItem> : null}
                {isAdmin ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => setAsking('delete')}>
                    Delete…
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">{assignee ? `Assigned to ${assignee.name}` : 'Unassigned'}</p>
        )}
        {error && !isSessionError(error) ? <Notice>{deleted ? 'This conversation was deleted meanwhile. What you see is what it was.' : 'Not up to date: Inlet does not answer. It is asked again every few seconds.'}</Notice> : null}
        {snoozed ? (
          <Notice>
            <span className="numeric">Snoozed until {conversation.snoozedGroup ? 'the crash is fixed' : conversation.snoozedUntil ? formatDateTime(conversation.snoozedUntil) : `${name} writes`}.</span>
            {editable ? (
              <button type="button" className="font-medium underline underline-offset-4" onClick={() => (onSnooze(null), heading.current?.focus())}>
                End the snooze
              </button>
            ) : null}
            {conversation.snoozedGroup ? (
              // A line of its own, whose height is kept until the name is there.
              <span dir="auto" className="h-5 w-full truncate text-left text-muted-foreground" title={awaited && capital(crashWord(awaited))}>
                {awaited ? capital(crashWord(awaited)) : null}
              </span>
            ) : null}
          </Notice>
        ) : back ? (
          <Notice>
            <span>
              The crash group you were waiting for {back.words}
              {back.release ? (
                <>
                  {' '}
                  in <bdi className="break-all font-medium">{back.release}</bdi>
                </>
              ) : null}
              .
            </span>
          </Notice>
        ) : null}
        {conversation.mergedFrom ? <Notice>Conversation {conversation.mergedFrom.number} was merged into this one.</Notice> : null}
        {filteredReason ? (
          <Notice>
            <span>
              In Filtered. {FILTERED_WORDS[filteredReason] ?? 'Filtered'}.{conversation.filteredAt ? ` Deleted on ${new Date(Date.parse(conversation.filteredAt) + FILTERED_DAYS * 86_400_000).toLocaleDateString(undefined, { dateStyle: 'medium' })} unless it is brought back.` : ''}
            </span>
            {editable ? (
              <button type="button" className="font-medium underline underline-offset-4" onClick={() => restore.mutate()}>
                Bring it back
              </button>
            ) : null}
          </Notice>
        ) : null}
      </header>

      <Timeline
        key={`timeline-${id}`}
        databaseId={database.id}
        conversation={conversation}
        userId={userId}
        personName={name}
        claimed={isClaimed(requester) && !isGiven(conversation)}
        nameOf={nameOf}
        crashOf={crashOf}
        editable={editable}
        mail={mail}
        newAfter={newAfter}
        seen={seen}
        gap={gap}
        onSeen={onSeen}
        reveal={reveal}
        region={region}
        over={strip}
        ready={slot !== null || !editable}
        onEarlier={() => readEarlier(queryClient, database.id, asked).catch((error: unknown) => void toast.error(errorText(error)))}
      >
        {editable ? <div ref={setSlot} /> : conversation.proposal ? <Proposal proposal={conversation.proposal} name={name} /> : null}
      </Timeline>

      {editable ? (
        <ReplyBox
          key={id}
          database={database}
          conversation={conversation}
          deleted={deleted}
          reach={isCurrent ? reach.data : linked === null ? inAppAlone(conversation) : undefined}
          reachFailed={reach.error}
          onAddress={() => setTaking({ what: 'address' })}
          asked={asked}
          members={members}
          userId={userId}
          lastSeen={lastSeen}
          onSeen={onSeen}
          onSent={setNewAfter}
          onShow={onShow}
          wanted={wanted}
          onTyping={onTyping}
          slot={slot}
        />
      ) : null}

      {taking ? <TakingDialog databaseId={database.id} conversation={conversation} taking={taking} onClose={() => setTaking(null)} onDone={() => region.current} /> : null}
      {asking === 'link' ? <LinkDialog databaseId={database.id} projectId={database.projectId} conversation={conversation} onClose={() => setAsking(null)} /> : asking ? (
        <ConversationDialog
          asking={asking}
          databaseId={database.id}
          conversation={conversation}
          userId={userId}
          onClose={() => setAsking(null)}
          onGone={onGone}
          onMerged={(into) => (setAsking(null), go({ conversation: into, about: null }, { replace: true }))}
          onSnooze={onSnooze}
        />
      ) : null}
    </section>
  );
}

const Notice = ({ children }: { children: ReactNode }) => <p className="flex flex-wrap gap-x-2 rounded-md border bg-rail px-2.5 py-1.5 text-[13px]">{children}</p>;
