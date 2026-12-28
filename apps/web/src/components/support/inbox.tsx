import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { InboxIcon, KeyboardIcon, ListFilterIcon, MessagesSquareIcon, PenLineIcon, SearchIcon, XIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SUPPORT_VIEWS } from '@inlet/shared/support-core';
import { api } from '@/lib/api';
import { actAs, inboxApi, isSessionError, useSessionState, type SupportConversationRow } from '@/lib/support-inbox';
import { EmptyState } from '@/components/empty-state';
import { Failed, Pager, usePlace } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { BULK_MAX, BulkBar, type Outcome } from './bulk-bar';
import { Conversation } from './conversation';
import { ConversationList } from './conversation-list';
import { ExportMenu } from './export-menu';
import { FiltersDialog, asQuery, filterWords, useFilters } from './filters-dialog';
import { crashWord } from './link-dialog';
import { forgetStarted, resumeOpenings, useOpening } from './openings';
import { VIEW_WORDS, canEdit, countWords, isSeen, quoted, type SupportPanelProps } from './parts';
import { RequesterPanel } from './requester-panel';
import { resumeSending } from './sending';
import { SessionNotice } from './session-notice';
import { useShortcuts } from './shortcuts';
import { ShortcutsDialog } from './shortcuts-dialog';
import { StartDialog } from './start-dialog';
import { LIVE, useConversation } from './use-conversation';
import { useTakeBack } from './use-take-back';

const PAGE = 50;
const ORDER = { to_answer: 'Longest wait first', snoozed: 'Next to come back first' } as Partial<Record<string, string>>;

/**
 * The inbox (Customer Support 8.1, SU-080 to SU-089, SU-110 to SU-112): the conversations of a view, the one that is
 * open, and who it is with. Side by side where there is room, else a page each.
 *
 * The address holds the view, its filters and the open conversation, by its ID or its number: Slack links here. What is
 * searched for is not in it, since it may be somebody's address.
 */
export default function InboxPanel({ database, role, members, userId }: SupportPanelProps) {
  const { params, go } = usePlace();
  const queryClient = useQueryClient();
  // Before the first request: each one says for whom it is.
  actAs(userId);
  const session = useSessionState();
  useEffect(() => {
    resumeSending(queryClient, userId);
    resumeOpenings(queryClient, { userId, databaseId: database.id });
  }, [userId]);
  const view = SUPPORT_VIEWS.find((one) => one === params.get('view')) ?? 'to_answer';
  const asked = params.get('conversation');
  const about = asked !== null && params.has('about');
  const filters = useFilters();
  const filter = asQuery(filters);
  const editable = canEdit(role);
  const [search, setSearch] = useState<{ text: string; in: 'inbox' | 'filtered' } | null>(null);
  const [typed, setTyped] = useState('');
  const [dialog, setDialog] = useState<'keys' | 'filters' | null>(null);
  const [starting, setStarting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  // --- The list ------------------------------------------------------------------

  /** Another question, another first page, and nothing selected that is not on screen. */
  const question = JSON.stringify([view, filter, search]);
  const [at, setAt] = useState<{ question: string; cursors: string[] }>({ question, cursors: [] });
  const cursors = at.question === question ? at.cursors : [];
  const cursor = cursors.at(-1);
  const pages = { cursor, index: cursors.length, back: () => setAt({ question, cursors: cursors.slice(0, -1) }), next: (next: string) => setAt({ question, cursors: [...cursors, next] }) };
  const [chosen, setChosen] = useState<{ question: string; rows: Map<string, SupportConversationRow> }>({ question, rows: new Map() });
  const selected = chosen.question === question ? chosen.rows : new Map<string, SupportConversationRow>();
  const choose = (rows: Map<string, SupportConversationRow>) => setChosen({ question, rows });

  const list = useQuery({
    queryKey: ['support-conversations', database.id, view, filter, search ? undefined : cursor],
    queryFn: () => inboxApi.list(database.id, { ...filter, view, cursor: search ? undefined : cursor, limit: PAGE }),
    placeholderData: keepPreviousData,
    ...LIVE,
  });
  const found = useQuery({
    queryKey: ['support-search', database.id, search, cursor],
    queryFn: () => inboxApi.search(database.id, { query: search!.text, in: search!.in, cursor, limit: PAGE }),
    enabled: search !== null,
    placeholderData: keepPreviousData,
  });
  const shown = search ? found : list;
  const rows = shown.data?.conversations ?? [];
  const counts = list.data?.counts;
  const isNew = counts !== undefined && counts.all + counts.filtered === 0 && asked === null;

  const read = useConversation(database.id, asked);
  const names = useMemo(() => new Map(members.map((member) => [member.userId, member.displayName])), [members]);
  const nameOf = (id: string) => names.get(id) ?? 'somebody who left';
  // Somebody who joined since the page was opened: who is here is read again, once for each.
  const strangers = [...rows, ...(read.data ? [read.data] : [])].flatMap(({ presence }) => presence.map((one) => one.userId)).find((id) => !names.has(id));
  useEffect(() => {
    if (strangers) void queryClient.invalidateQueries({ queryKey: ['members', 'supportDatabase', database.id] });
  }, [strangers]);
  const tags = useQuery({ queryKey: ['support-tags', database.id], queryFn: () => api.listSupportTags(database.id), enabled: filters.tag !== undefined });
  // What the crash group of the filter is, by the rights of the reader: every row is linked to it, so the links of one say it.
  const crashGroupId = filter.crashGroupId;
  const linkedRow = crashGroupId && !search && !list.isPlaceholderData ? rows[0]?.id : undefined;
  const crashRead = useQuery({
    queryKey: ['support-filter-crash', database.id, crashGroupId],
    queryFn: async ({ signal }) => (await inboxApi.links(database.id, linkedRow!, signal)).links.find(({ groupId }) => groupId === crashGroupId) ?? null,
    enabled: linkedRow !== undefined,
    staleTime: 60_000,
  });
  const crash = crashRead.data;
  const words = filterWords(filters, nameOf, (id) => tags.data?.find((tag) => tag.id === id)?.name ?? id, crash ? crashWord(crash) : null);

  const anchor = useRef<string | null>(null);
  const onSelect = (row: SupportConversationRow, on: boolean, range: boolean) => {
    const [from, to] = [rows.findIndex(({ id }) => id === anchor.current), rows.findIndex(({ id }) => id === row.id)];
    const among = range && from >= 0 ? rows.slice(Math.min(from, to), Math.max(from, to) + 1) : [row];
    const next = new Map(selected);
    for (const one of among) if (!on) next.delete(one.id);
      else if (next.size < BULK_MAX) next.set(one.id, one);
    anchor.current = row.id;
    choose(next);
  };
  const allShown = rows.length > 0 && rows.every(({ id }) => selected.has(id));

  // --- The open conversation --------------------------------------------------------

  const conversation = asked === null ? undefined : read.data;
  const openId = conversation?.id ?? asked;
  const field = useRef<HTMLInputElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const wanted = useRef<string | null>(null);

  /** Where the open one stands, kept once it has left the view: solved, the next one takes its place. */
  const stood = useRef({ id: '', index: -1 });
  const index = rows.findIndex(({ id }) => id === openId);
  if (openId && index >= 0) stood.current = { id: openId, index };
  const move = (step: 1 | -1) => {
    const left = stood.current.id === openId ? stood.current.index : -1;
    const next = index >= 0 ? index + step : left >= 0 ? (step === 1 ? left : left - 1) : 0;
    const row = rows[Math.min(next, rows.length - 1)];
    // One conversation after the other is one step back to the list.
    if (next >= 0 && row && row.id !== openId) go({ conversation: row.id, about: null }, { replace: asked !== null });
  };
  useShortcuts({
    j: () => move(1),
    k: () => move(-1),
    '/': () => {
      if (field.current?.offsetParent == null) go({ conversation: null, about: null });
      window.requestAnimationFrame(() => field.current?.focus());
    },
    '?': () => setDialog('keys'),
  });
  // Back on the list, the keyboard goes on from the line one left by.
  const left = useRef(openId);
  useEffect(() => {
    if (left.current && !asked && (document.activeElement === document.body || document.activeElement === null)) (region.current?.querySelector<HTMLElement>(`[data-still="${CSS.escape(left.current)}"] a`) ?? field.current)?.focus();
    left.current = openId;
  }, [openId]);

  const strip = useTakeBack({ databaseId: database.id, userId, conversation, wanted, onDeleted: () => setStarting(true) });

  // A conversation the team opened is there: it is shown to whoever still waits for it, and told to whoever went on.
  const { started } = useOpening({ userId, databaseId: database.id });
  useEffect(() => {
    if (!started) return;
    forgetStarted({ userId, databaseId: database.id });
    if (!starting) return void toast.success('Your first message is on its way.');
    setStarting(false);
    go({ conversation: started, about: null });
  }, [started]);

  // --- What is drawn ---------------------------------------------------------------------

  const dialogs = (
    <>
      {dialog === 'keys' ? <ShortcutsDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'filters' ? <FiltersDialog databaseId={database.id} members={members} onClose={() => setDialog(null)} /> : null}
      {starting ? <StartDialog databaseId={database.id} userId={userId} onClose={() => setStarting(false)} /> : null}
    </>
  );

  if (isNew && search === null)
    return (
      <div className="mt-6 space-y-4">
        <SessionNotice />
        <EmptyState
          icon={<InboxIcon />}
          title="Nobody has written yet"
          description="People write to you from your application, or by email. Channels has the code to put in it and the addresses to write to, and the first message shows here within seconds."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button asChild>
                <Link to="?tab=channels">Connect an application</Link>
              </Button>
              {editable ? (
                <Button variant="outline" onClick={() => setStarting(true)}>
                  Write to somebody
                </Button>
              ) : null}
            </div>
          }
        />
        {dialogs}
      </div>
    );

  const place = search?.in === 'filtered' ? 'Filtered' : 'the inbox';
  return (
    <div
      data-frame
      className={cn(
        '@container/inbox flex flex-col -mx-4 -mb-6 h-[calc(100dvh-6.25rem)] min-h-[26rem] sm:-mx-6 lg:-mx-8',
        // On a phone an open conversation has the page to itself (`SupportDatabasePage` hides what is above).
        asked && 'max-md:-mt-6 max-md:h-[calc(100dvh-3.25rem)] max-md:min-h-0',
      )}
    >
      <SessionNotice />
      <div className="flex min-h-0 flex-1">
        <section aria-label="Inbox" className={cn('min-h-0 w-full shrink-0 flex-col border-r @min-[44rem]/inbox:flex @min-[44rem]/inbox:w-72 @min-[84rem]/inbox:w-88', asked ? 'hidden' : 'flex')}>
          <div className="shrink-0 space-y-2 border-b px-3 py-2.5">
            <div className="flex items-center gap-1">
              <label htmlFor="support-view" className="sr-only">
                View
              </label>
              <select
                id="support-view"
                className="select-native h-8 min-w-0 flex-1 font-medium"
                value={view}
                onChange={(event) => {
                  setSearch(null);
                  setTyped('');
                  go({ view: event.target.value });
                }}
              >
                {SUPPORT_VIEWS.map((one) => (
                  <option key={one} value={one}>
                    {VIEW_WORDS[one]}
                    {counts ? ` (${countWords(counts[one])})` : ''}
                  </option>
                ))}
              </select>
              {editable ? (
                <Button variant="ghost" size="icon-sm" aria-label="Write to somebody" title="Write to somebody" onClick={() => setStarting(true)}>
                  <PenLineIcon />
                </Button>
              ) : null}
              <ExportMenu databaseId={database.id} view={view} filter={filter} />
              <Button variant="ghost" size="icon-sm" aria-label="Keys" title="Keys (?)" onClick={() => setDialog('keys')}>
                <KeyboardIcon />
              </Button>
            </div>
            <div className="flex items-center gap-1">
              <form
                role="search"
                className="relative min-w-0 flex-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  const text = typed.trim();
                  setSearch(text === '' ? null : { text, in: search?.in ?? (view === 'filtered' ? 'filtered' : 'inbox') });
                  // The letters work again, on what is found.
                  region.current?.focus();
                  field.current?.blur();
                }}
              >
                <SearchIcon aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
                <input
                  ref={field}
                  type="search"
                  aria-label="Search"
                  placeholder="Search"
                  title="Search (/)"
                  autoComplete="off"
                  maxLength={500}
                  value={typed}
                  className="h-8 w-full rounded-md border border-input bg-card pl-8 pr-2 text-sm shadow-xs placeholder:text-muted-foreground focus-visible:outline-offset-0 [&::-webkit-search-cancel-button]:hidden"
                  onChange={(event) => setTyped(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape') return;
                    setTyped('');
                    setSearch(null);
                    field.current?.blur();
                  }}
                />
              </form>
              <Button variant={words.length > 0 ? 'secondary' : 'ghost'} size="icon-sm" aria-label="Filter" title="Filter" disabled={search !== null} onClick={() => setDialog('filters')}>
                <ListFilterIcon />
              </Button>
            </div>
            {search ? (
              <div className="space-y-1.5 text-[13px]">
                <div className="flex items-center justify-between gap-2">
                  <div role="group" aria-label="Where to search" className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-secondary p-0.5">
                    {(['inbox', 'filtered'] as const).map((one) => (
                      <button key={one} type="button" aria-pressed={search.in === one} className={cn('h-7 rounded-md px-2.5 font-medium text-muted-foreground hover:text-foreground', search.in === one && 'bg-card text-foreground shadow-xs')} onClick={() => setSearch({ ...search, in: one })}>
                        {one === 'inbox' ? 'Inbox' : 'Filtered'}
                      </button>
                    ))}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2"
                    onClick={() => {
                      setSearch(null);
                      setTyped('');
                      field.current?.focus();
                    }}
                  >
                    <XIcon />
                    End the search
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">Whole words, in every view of {place}. Also an address, a user ID, the beginning of a name, or a number.</p>
              </div>
            ) : words.length > 0 ? (
              <ul aria-label="Filters" className="flex flex-wrap gap-1.5">
                {words.map(({ name, words: said }) => (
                  <li key={name} className="flex max-w-full items-center gap-1 rounded-full bg-secondary py-0.5 pl-2.5 pr-1 text-xs">
                    <span className="truncate">{said}</span>
                    <button type="button" aria-label={`Remove the filter ${said}`} className="grid size-4 shrink-0 place-items-center rounded-full hover:bg-foreground/15" onClick={() => go({ [name]: null, ...(name === 'crashGroupId' ? { waits: null } : {}) })}>
                      <XIcon className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {selected.size > 0 ? (
            <BulkBar
              databaseId={database.id}
              // What a search finds is of the whole inbox, and linked to anything.
              crash={!search && crash?.readable && crash.state === 'open' ? crash : null}
              onSnoozeOpen={() => linkedRow && void crashRead.refetch()}
              selected={selected}
              members={members}
              userId={userId}
              onClear={() => (choose(new Map()), region.current?.focus())}
              onDone={(done) => {
                setOutcome(done);
                // Those that were refused stay selected, for whoever wants to do something else with them.
                choose(new Map([...selected].filter(([id]) => done.refused.some((one) => one.id === id))));
                region.current?.focus();
              }}
            />
          ) : null}
          {outcome ? (
            <div role="status" className="shrink-0 space-y-1 border-b bg-rail px-3 py-2 text-[13px]">
              <div className="flex items-start justify-between gap-2">
                <p>
                  {outcome.did}
                  {outcome.refused.length > 0 ? ` ${pluralize(outcome.refused.length, 'was not', 'were not')}:` : ''}
                </p>
                <Button variant="ghost" size="icon-sm" className="-mr-1 size-6" aria-label="Close this message" onClick={() => (setOutcome(null), region.current?.focus())}>
                  <XIcon />
                </Button>
              </div>
              {outcome.refused.length > 0 ? (
                <ul className="max-h-40 space-y-1 overflow-y-auto">
                  {outcome.refused.map(({ id, row, why }) => (
                    <li key={id} className="break-words">
                      <span className="font-medium" dir="auto">
                        {row ? `${row.number}, ${isSeen(row.subject) ? quoted(row.subject) : 'no subject'}` : id}
                      </span>
                      : {why}.
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {shown.error && !shown.data ? (
            // An ended session is said once, over the page.
            isSessionError(shown.error) ? null : <div className="p-3">
              <Failed error={shown.error} retry={shown.refetch} />
            </div>
          ) : !shown.data ? (
            <Skeleton className="m-3 h-40" />
          ) : (
            <>
              <div className="flex h-8 shrink-0 items-center gap-2.5 border-b px-3 text-xs text-muted-foreground">
                {editable && rows.length > 0 ? (
                  <Checkbox
                    aria-label="Select all that are shown"
                    checked={allShown}
                    onCheckedChange={(on) => {
                      const next = new Map(selected);
                      for (const row of rows) if (on !== true) next.delete(row.id);
                        else if (next.size < BULK_MAX) next.set(row.id, row);
                      choose(next);
                    }}
                  />
                ) : null}
                <span aria-live="polite" className="min-w-0 truncate">
                  {shown.error ? `Not up to date: ${!isSessionError(shown.error) ? 'Inlet does not answer' : session === 'another' ? 'somebody else is signed in' : 'you are signed out'}` : shown.isPlaceholderData ? 'Loading' : search ? `Found in ${place}, the latest first` : (ORDER[view] ?? 'Latest first')}
                </span>
              </div>
              <div ref={region} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-hidden focus-visible:outline-hidden">
                {rows.length === 0 ? (
                  <div className="space-y-3 px-4 py-10 text-center text-sm">
                    {search ? (
                      <>
                        <p className="break-words font-medium">
                          Nothing in {place} matches “{search.text}”.
                        </p>
                        <Button variant="outline" size="sm" onClick={() => setSearch({ ...search, in: search.in === 'inbox' ? 'filtered' : 'inbox' })}>
                          Look in {search.in === 'inbox' ? 'Filtered' : 'the inbox'}
                        </Button>
                      </>
                    ) : words.length > 0 ? (
                      <>
                        <p className="font-medium">No conversation here matches the filters.</p>
                        <Button variant="outline" size="sm" onClick={() => go(Object.fromEntries(words.map(({ name }) => [name, null])))}>
                          Clear the filters
                        </Button>
                      </>
                    ) : (
                      <p className="font-medium">{view === 'to_answer' ? 'Nothing waits for you.' : 'No conversations in this view'}</p>
                    )}
                  </div>
                ) : (
                  <ConversationList rows={rows} open={openId} userId={userId} nameOf={nameOf} selected={editable ? new Set(selected.keys()) : null} onSelect={onSelect} />
                )}
              </div>
              {pages.index > 0 || shown.data.nextCursor ? <Pager pages={pages} size={PAGE} shown={rows.length} next={shown.data.nextCursor} noun="conversations" busy={shown.isPlaceholderData} /> : null}
            </>
          )}
          {asked === null ? strip : null}
        </section>

        <div className={cn('min-h-0 min-w-0 flex-1 flex-col', asked === null ? 'hidden @min-[44rem]/inbox:flex' : about ? 'hidden @min-[60rem]/inbox:flex' : 'flex')}>
          {asked === null ? (
            <div className="grid flex-1 place-items-center px-6 text-center">
              <div className="space-y-2 text-sm text-muted-foreground">
                <MessagesSquareIcon aria-hidden="true" className="mx-auto size-6" />
                <p>Choose a conversation, or press j for the first one.</p>
                <p>Press ? for the other keys.</p>
              </div>
            </div>
          ) : conversation ? (
            <Conversation
              key={asked}
              database={database}
              conversation={conversation}
              asked={asked}
              fetched={read.isFetchedAfterMount}
              error={read.error}
              members={members}
              userId={userId}
              editable={editable}
              isAdmin={role === 'admin'}
              nameOf={nameOf}
              strip={strip}
              wanted={wanted}
              onGone={() => {
                go({ conversation: null, about: null }, { replace: true });
                queryClient.removeQueries({ queryKey: ['support-conversation', database.id, asked] });
              }}
            />
          ) : read.error ? (
            isSessionError(read.error) ? null : <div className="space-y-3 p-4">
              <Failed error={read.error} retry={read.refetch} />
              <Button variant="outline" size="sm" onClick={() => go({ conversation: null, about: null })}>
                Back to the inbox
              </Button>
            </div>
          ) : (
            <div className="space-y-4 p-4">
              <Skeleton className="h-6 w-2/3" />
              <Skeleton className="h-24" />
            </div>
          )}
        </div>

        {conversation ? (
          <aside aria-label="About the person" className={cn('min-h-0 overflow-y-auto overscroll-contain @min-[60rem]/inbox:block @min-[60rem]/inbox:w-64 @min-[60rem]/inbox:flex-none @min-[60rem]/inbox:border-l @min-[84rem]/inbox:w-80', about ? 'min-w-0 flex-1' : 'hidden')}>
            <RequesterPanel key={conversation.id} databaseId={database.id} conversation={conversation} editable={editable} userId={userId} nameOf={nameOf} onMerged={(into) => go({ conversation: into, about: null }, { replace: true })} />
          </aside>
        ) : null}
      </div>
      {dialogs}
    </div>
  );
}
