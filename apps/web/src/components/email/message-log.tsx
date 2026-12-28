import { useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { SearchIcon, XIcon } from 'lucide-react';
import { messagesApi, noSubject, type LoggedMessage, type MessageFilter, type MessageState } from '@/lib/email-messages';
import { STREAMS } from '@/lib/email-delivery';
import { formatDateTime, toLocalInput } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { State, STREAM_WORDS } from './delivery-parts';
import { KIND_WORDS, MESSAGE_STATES, useTemplates, waitText, whyWords } from './message-words';
import { Failed, Field, Pager, peopleKey, useKept, useLists, usePages, usePeople, usePlace } from './parts';

/** The message log (EM-090): every message, whatever sent it, and the one somebody asks about. */

const SEARCHES = [
  { field: 'address', label: 'Address', example: 'ada@example.com' },
  { field: 'userId', label: 'User ID', example: 'user_42' },
  { field: 'messageId', label: 'Message ID', example: 'msg_…' },
  { field: 'providerMessageId', label: 'Provider’s ID', example: 'As the provider writes it' },
] as const;
type Search = { field: (typeof SEARCHES)[number]['field']; text: string };
const PAGE = 50;

/** Where a message stands, and why. */
export function MessageStateWords({ message }: { message: Pick<LoggedMessage, 'state' | 'reason' | 'waitingFor'> }) {
  const { words, tone } = MESSAGE_STATES[message.state];
  return (
    <State tone={tone}>
      {words}
      {message.reason ? `, ${whyWords(message.reason)}` : ''}
      {message.waitingFor ? <span className="block text-[13px] text-muted-foreground">{`${waitText(message.waitingFor)[0]!.toUpperCase()}${waitText(message.waitingFor).slice(1)}`}</span> : null}
    </State>
  );
}

export function LogPanel() {
  const { database } = usePeople();
  const { params, go, to } = usePlace();
  // What is searched is often somebody's address: it is kept in memory and never in the address of the page (EM-090, DECISIONS 37.14).
  const [search, setSearch] = useKept<Search | null>('log-search', null);
  const [typed, setTyped] = useState<Search>(search ?? { field: 'address', text: '' });
  const templates = useTemplates();
  const lists = useLists();
  const labels = useQuery({ queryKey: peopleKey(database.id, 'labels'), queryFn: () => messagesApi.labels(database.id) });

  const time = (name: string) => {
    const value = params.get(name);
    return value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
  };
  const filter: MessageFilter = Object.fromEntries(
    Object.entries({ stream: params.get('stream'), state: params.get('state'), label: params.get('label'), sendingId: params.get('sending'), from: time('since'), to: time('before'), ...(search ? { [search.field]: search.text } : {}) }).filter(([, value]) => value),
  );
  const key = JSON.stringify(filter);
  const pages = usePages('log', key);
  const messages = useQuery({
    queryKey: peopleKey(database.id, 'log', key, pages.cursor),
    queryFn: () => messagesApi.search(database.id, { ...filter, limit: PAGE, ...(pages.cursor ? { cursor: pages.cursor } : {}) }),
    placeholderData: keepPreviousData,
    // While something on the page has no outcome yet, it is read again.
    refetchInterval: (query) => (query.state.data?.messages.some(({ state }) => ['queued', 'sending', 'accepted'].includes(state)) ? 5_000 : false),
  });
  const filters = ['stream', 'state', 'label', 'sending', 'since', 'before'];
  const filtered = search !== null || filters.some((name) => params.get(name));
  const set = (name: string) => (value: string) => go({ [name]: value || null }, { replace: true });
  const clear = () => {
    setSearch(null);
    setTyped({ field: typed.field, text: '' });
    go(Object.fromEntries(filters.map((name) => [name, null])), { replace: true });
  };
  const sending = params.get('sending');
  const sendings = [...(templates.data?.templates ?? []).filter(({ purpose }) => purpose === 'transactional').map(({ id, name }) => ({ id, name })), ...(lists.data ?? []).map(({ id, name }) => ({ id, name: `Confirmations of ${name}` }))];
  const select = (label: string, name: string, options: { value: string; label: string }[], all: string) => (
    <Field label={label} className="w-full min-[420px]:w-40">
      {(id) => (
        <select id={id} className="select-native w-full" value={params.get(name) ?? ''} onChange={(event) => set(name)(event.target.value)}>
          <option value="">{all}</option>
          {options.map((one) => (
            <option key={one.value} value={one.value}>
              {one.label}
            </option>
          ))}
          {params.get(name) && !options.some((one) => one.value === params.get(name)) ? <option value={params.get(name)!}>{params.get(name)}</option> : null}
        </select>
      )}
    </Field>
  );
  const example = SEARCHES.find(({ field }) => field === typed.field)!;
  return (
    <div className="space-y-4">
      <form
        role="search"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const text = typed.text.trim();
          setSearch(text ? { field: typed.field, text } : null);
        }}
      >
        <Field label="Look for" className="w-full min-[420px]:w-40">
          {(id) => (
            <select id={id} className="select-native w-full" value={typed.field} onChange={(event) => setTyped({ ...typed, field: event.target.value as Search['field'] })}>
              {SEARCHES.map(({ field, label }) => (
                <option key={field} value={field}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="flex min-w-0 flex-1 basis-64 items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor="log-search">{example.label}, whole</Label>
            <Input id="log-search" type="search" autoComplete="off" spellCheck={false} maxLength={500} placeholder={example.example} value={typed.text} onChange={(event) => setTyped({ field: event.target.value.trim().startsWith('msg_') ? 'messageId' : typed.field, text: event.target.value })} />
          </div>
          <Button type="submit" variant="outline">
            <SearchIcon />
            Search
          </Button>
          {filtered ? (
            <Button type="button" variant="ghost" onClick={clear}>
              <XIcon />
              Clear
            </Button>
          ) : null}
        </div>
      </form>
      <div className="flex flex-wrap items-end gap-2">
        {select('State', 'state', (Object.keys(MESSAGE_STATES) as MessageState[]).map((state) => ({ value: state, label: MESSAGE_STATES[state].words })), 'Every state')}
        {select('Stream', 'stream', STREAMS.map((stream) => ({ value: stream, label: STREAM_WORDS[stream].name })), 'Every stream')}
        {select('Sent for', 'sending', sendings.map(({ id, name }) => ({ value: id, label: name })), 'Anything')}
        {select('Label', 'label', (labels.data ?? []).map(({ label }) => ({ value: label, label })), 'Any label')}
        <Field label="From" className="w-full min-[420px]:w-auto">{(id) => <Input id={id} type="datetime-local" value={params.get('since') ? toLocalInput(params.get('since')) : ''} onChange={(event) => set('since')(event.target.value ? new Date(event.target.value).toISOString() : '')} />}</Field>
        <Field label="Before" className="w-full min-[420px]:w-auto">{(id) => <Input id={id} type="datetime-local" value={params.get('before') ? toLocalInput(params.get('before')) : ''} onChange={(event) => set('before')(event.target.value ? new Date(event.target.value).toISOString() : '')} />}</Field>
      </div>
      {search && filters.some((name) => params.get(name)) ? <p className="text-[13px] text-muted-foreground">Only messages that also match the filters below the search are shown.</p> : null}

      {messages.isLoading ? (
        <Skeleton className="h-96" />
      ) : !messages.data ? (
        <Failed error={messages.error} retry={messages.refetch} />
      ) : messages.data.messages.length === 0 && pages.index === 0 ? (
        filtered ? (
          <EmptyState
            title="No message matches"
            description={search?.field === 'address' ? 'The address is compared whole, as it was written to. A message to somebody since erased has no address left.' : 'Check what you typed: an ID is compared whole.'}
            action={
              <Button variant="outline" onClick={clear}>
                See every message
              </Button>
            }
          />
        ) : (
          <EmptyState
            title="No message yet"
            description="Each message is here from the moment it is written, with what became of it."
            action={
              <Button asChild>
                <Link to={to({ panel: 'transactional', open: 'send' })}>Send a message</Link>
              </Button>
            }
          />
        )
      ) : (
        <Card>
          <Table>
            <caption className="sr-only">Messages, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>To</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>State</TableHead>
                <TableHead>For</TableHead>
                <TableHead>Written</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {messages.data.messages.map((message) => (
                <TableRow key={message.id} data-testid="message-row">
                  <TableCell className="min-w-44 max-w-64">
                    <Link className="line-clamp-2 break-all font-medium underline-offset-4 hover:underline" to={to({ open: message.id })}>
                      {message.to ?? (message.recipientDeleted ? 'A deleted contact' : 'No address')}
                    </Link>
                  </TableCell>
                  <TableCell className="min-w-52 max-w-md">
                    <span className="line-clamp-2 break-words" dir="auto">
                      {message.subject ?? <span className="text-muted-foreground">{message.sendingKind === 'support' ? (message.conversation ? 'Its words are in the conversation' : 'Its conversation was deleted') : noSubject(message)}</span>}
                    </span>
                  </TableCell>
                  <TableCell className="min-w-44 max-w-64">
                    <MessageStateWords message={message} />
                  </TableCell>
                  <TableCell className="min-w-36">
                    {message.sendingKind === 'transactional' ? (sendings.find(({ id }) => id === message.templateId)?.name ?? (message.templateId ? 'A deleted template' : 'Its own content')) : (KIND_WORDS[message.sendingKind] ?? message.sendingKind)}
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {message.critical ? <Badge variant="outline">critical</Badge> : null}
                      {message.test ? <Badge variant="outline">test</Badge> : null}
                      {message.labels.slice(0, 3).map((label) => (
                        <Badge key={label} className="max-w-32">
                          <span className="truncate">{label}</span>
                        </Badge>
                      ))}
                    </span>
                  </TableCell>
                  <TableCell className="numeric whitespace-nowrap">{formatDateTime(message.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={messages.data.messages.length} next={messages.data.nextCursor} noun="messages" busy={messages.isPlaceholderData} />
        </Card>
      )}
      {sending && templates.data && !sendings.some(({ id }) => id === sending) ? <p className="text-[13px] text-muted-foreground">What these messages were sent for has been deleted since.</p> : null}
    </div>
  );
}
