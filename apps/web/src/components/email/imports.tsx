import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileUpIcon, TriangleAlertIcon } from 'lucide-react';
import { KEY_PATTERN, KNOWN_STATUSES, statusKey, type ImportStatus } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { emailApi, type AttributeColumnType, type EmailImport, type ImportColumn, type ImportDetail, type ImportKind, type SuppressionReason } from '@/lib/email';
import { countNow, isLost } from '@/lib/email-sendings';
import { formatBytes, formatDateTime, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Choice, ConsentField, errorText, Failed, Field, Pager, peopleKey, Progress, reasonOptions, REASONS, tagsDraft, TagsField, tagsOf, Toggle, useAct, useLists, usePages, usePeople, usePlace, useRefresh, useRest, useWelcomes, ViewHeader } from './parts';

/** Imports (EM-017, EM-018, EM-056): a file or a paste, what each column is, what each status means, then its progress and its refusals. */

const TITLES: Record<ImportKind, string> = { contacts: 'Import contacts', suppressions: 'Import suppressions' };
/** Said here: a browser whose upload is refused half-way never reads why, and waits for ever. */
const MAX_BYTES = 50 * 1024 * 1024;
const uploadKey = (importId: string) => ['email-import-upload', importId];

// --- The file ---------------------------------------------------------------

export function NewImport({ back, kind, to }: { back: string; kind: ImportKind; to: string | null }) {
  const { database, canEdit } = usePeople();
  const { go, to: place } = usePlace();
  const queryClient = useQueryClient();
  const [from, setFrom] = useState('file');
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [separator, setSeparator] = useState('');
  const upload = useAct({
    // What is pasted goes as a file too: JSON has a lower limit.
    mutationFn: () => emailApi.uploadImport(database.id, kind, separator, from === 'file' ? file! : new File([text], 'pasted.csv', { type: 'text/csv' })),
    onSuccess: (uploaded) => {
      queryClient.setQueryData(uploadKey(uploaded.id), uploaded.problems);
      queryClient.setQueryData(peopleKey(database.id, 'import', uploaded.id), uploaded);
      go({ open: uploaded.id }, { replace: true, settled: true });
    },
  });
  if (!canEdit) return <EmptyState title="A Creator or Admin imports files" />;
  const bytes = from === 'file' ? (file?.size ?? 0) : new Blob([text]).size;
  return (
    <div className="space-y-5">
      <ViewHeader
        back={back}
        title={TITLES[kind]}
        actions={
          <Button variant="ghost" size="sm" asChild>
            <Link to={place({ open: 'imports', to: null })}>Past imports</Link>
          </Button>
        }
      />
      <Card className="max-w-3xl">
        <CardHeader>
          <CardTitle>Your file</CardTitle>
          <CardDescription>
            {kind === 'contacts'
              ? 'A CSV with one person a line and at least a column of addresses, 50 MB at most, saved as UTF-8 (Excel calls it “CSV UTF-8”). Nothing is written until you have seen what each column is.'
              : 'A CSV of the addresses that must not be written to, with their reason and a note when you have them. Export it from your former tool, or from another email database of Inlet.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              upload.mutate();
            }}
          >
            <Tabs value={from} onValueChange={setFrom}>
              <TabsList aria-label="Where the rows come from">
                <TabsTrigger value="file">A file</TabsTrigger>
                <TabsTrigger value="paste">Paste rows</TabsTrigger>
              </TabsList>
              <TabsContent value="file" className="mt-4">
                <Field label="CSV file">{(id) => <Input id={id} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />}</Field>
              </TabsContent>
              <TabsContent value="paste" className="mt-4">
                <Field label="Rows" hint="With the names of the columns on the first line.">
                  {(id, hint) => <Textarea id={id} rows={8} className="font-mono text-xs" spellCheck={false} aria-describedby={hint} placeholder={'email,first name,status\nada@example.com,Ada,active'} value={text} onChange={(event) => setText(event.target.value)} />}
                </Field>
              </TabsContent>
            </Tabs>
            <Field label="Values are separated by" className="sm:max-w-72">
              {(id) => (
                <select id={id} className="select-native w-full" value={separator} onChange={(event) => setSeparator(event.target.value)}>
                  <option value="">Found by itself</option>
                  <option value=",">Commas</option>
                  <option value=";">Semicolons</option>
                  <option value={'\t'}>Tabs</option>
                </select>
              )}
            </Field>
            <Problem>
              {bytes > MAX_BYTES
                ? `This is ${formatBytes(bytes)}, and an import holds at most 50 MB. Cut it in several, each with its first line.`
                : upload.error
                  ? errorText(upload.error, 'The file did not arrive. Check your connection and try again.')
                  : null}
            </Problem>
            <Button type="submit" disabled={upload.isPending || bytes > MAX_BYTES || (from === 'file' ? file === null : text.trim() === '')}>
              <FileUpIcon />
              {upload.isPending ? 'Reading the file' : 'Read the file'}
            </Button>
          </form>
        </CardContent>
      </Card>
      {to ? <TargetNote listId={to} /> : null}
      <AskBeforeLeaving when={text.trim() !== ''} title="Leave the import?" lost="The rows you pasted are lost. Nothing was imported." leave="Leave" stay="Stay here" />
    </div>
  );
}

function TargetNote({ listId }: { listId: string }) {
  const name = useLists().data?.find((list) => list.id === listId)?.name;
  return name ? <p className="text-[13px] text-muted-foreground">The next step proposes to subscribe these people to {name}.</p> : null;
}

// --- One import -------------------------------------------------------------

export function ImportPage({ importId, back, to }: { importId: string; back: string; to: string | null }) {
  const { database, canEdit } = usePeople();
  const { to: place } = usePlace();
  const run = useQuery({
    queryKey: peopleKey(database.id, 'import', importId),
    queryFn: () => emailApi.import(database.id, importId),
    refetchInterval: (query) => (query.state.data?.state === 'running' ? 1_000 : false),
  });
  if (run.isLoading) return <Skeleton className="h-96" />;
  if (!run.data) {
    const gone = run.error instanceof ApiError && run.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back={back} title={gone ? 'No such import' : 'This import could not be read'} />
        {gone ? <EmptyState title="It never existed, or its file has gone" /> : <Failed error={run.error} retry={run.refetch} />}
      </div>
    );
  }
  const { data } = run;
  return (
    <div className="space-y-5" data-testid="import-page">
      <ViewHeader
        back={back}
        title={data.filename ?? 'Pasted rows'}
        meta={
          <>
            <StateBadge state={data.state} />
            <span className="numeric">
              {pluralize(data.records, 'line')}, {formatBytes(data.bytes)}
            </span>
            <span className="numeric">{formatDateTime(data.createdAt)}</span>
          </>
        }
        actions={
          <Button variant="ghost" size="sm" asChild>
            <Link to={place({ open: 'imports', to: null })}>All imports</Link>
          </Button>
        }
      />
      {data.state !== 'uploaded' ? <Outcome run={data} /> : canEdit && data.preview ? <Mapping run={data} preview={data.preview} to={to} /> : data.filesDeletedAt ? <EmptyState title="Its file has been deleted" description="It waited seven days without being started. Import it again." /> : <EmptyState title="Waiting to be started" description="A Creator or Admin says what its columns are." />}
    </div>
  );
}

const STATES: Record<EmailImport['state'], string> = { uploaded: 'Not started', running: 'Running', finished: 'Finished', failed: 'Failed' };
function StateBadge({ state }: { state: EmailImport['state'] }) {
  return <Badge variant={state === 'failed' ? 'destructive' : state === 'running' ? 'primary' : 'outline'}>{STATES[state]}</Badge>;
}

// --- What each column is ----------------------------------------------------

const COLUMN_WORDS: Record<string, string> = {
  address: 'Address',
  userId: 'User ID',
  firstName: 'First name',
  lastName: 'Last name',
  company: 'Company',
  language: 'Language',
  timezone: 'Timezone',
  tags: 'Tags',
  attribute: 'An attribute',
  status: 'Status: who left, who bounced',
  list: 'Their state on one list',
  listSince: 'Since when, on one list',
  listConsent: 'Where they agreed, for one list',
  tracking: 'Choice about tracking',
  trackingConsent: 'Where they answered about tracking',
  suppressions: 'Suppressions, as Inlet exports them',
  marketingPausedUntil: 'Marketing paused until',
  createdAt: 'Added on',
  note: 'Note',
  leftList: 'Key of the list they left',
};
const CHOICES: Record<ImportKind, string[]> = {
  contacts: ['address', 'userId', 'firstName', 'lastName', 'company', 'language', 'timezone', 'tags', 'attribute', 'status', 'list', 'listSince', 'listConsent', 'tracking', 'trackingConsent', 'suppressions', 'marketingPausedUntil', 'createdAt'],
  suppressions: ['address', 'status', 'note', 'createdAt', 'leftList'],
};
const PER_LIST = ['list', 'listSince', 'listConsent'];
const TYPE_WORDS: Record<AttributeColumnType, string> = { text: 'Text', number: 'Number', boolean: 'Yes or no', instant: 'Date', typed: 'As Inlet exports it' };
const STATUS_WORDS: Record<ImportStatus, string> = {
  subscribed: 'Subscribed',
  unsubscribed: 'Left',
  pending: 'Has not confirmed',
  hard_bounce: REASONS.hard_bounce.label,
  complaint: REASONS.complaint.label,
  manual: REASONS.manual.label,
  unsubscribed_all: REASONS.unsubscribed_all.label,
  ignore: 'Nothing: ignore it',
};
/** Names under which other tools keep who left. Read by none of the usual names, such a column is the one worth a second look. */
const MAY_SAY_WHO_LEFT = /stat|sub|opt|left|leav|bounce|complain|spam|clean|suppress|block|reason|désab|desab|désinscr|desinscr|abgemeldet|baja|activ/i;

/** How many different values of a column the server shows. */
const SAMPLES_MAX = 20;

const looksLikeAddress = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

function Mapping({ run, preview, to }: { run: ImportDetail; preview: NonNullable<ImportDetail['preview']>; to: string | null }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const lists = useLists();
  const uploadProblems = useQuery<{ line: number; message: string }[]>({ queryKey: uploadKey(run.id), queryFn: () => [], enabled: false });
  const contacts = run.kind === 'contacts';
  const [header, setHeader] = useState(() => !preview.rows[0]?.some(looksLikeAddress));
  const [columns, setColumns] = useState<(ImportColumn | null)[]>(() =>
    // Without names, the addresses at least can be told by themselves.
    preview.columns.map(({ column, name, samples, proposed }) => proposed ?? (looksLikeAddress(name) && samples.every(looksLikeAddress) ? { column, to: 'address' } : null)),
  );
  const [listId, setListId] = useState(contacts ? (to ?? '') : '');
  const [consent, setConsent] = useState('');
  // EM-024: each person the file would subscribe is asked by a message, in place of saying where they agreed.
  const [ask, setAsk] = useState(false);
  const [greet, setGreet] = useState(false);
  const [recipients, setRecipients] = useState<number | null>(null);
  /** The number of before, when the one confirmed is no longer true. */
  const [was, setWas] = useState<number | null>(null);
  const [resting, rest] = useRest();
  const [trackingConsent, setTrackingConsent] = useState('');
  const [reason, setReason] = useState<SuppressionReason>('manual');
  const [tags, setTags] = useState(tagsDraft);
  const [said, setSaid] = useState<Record<string, ImportStatus | ''>>({});
  const [more, setMore] = useState<string[]>([]);
  const [word, setWord] = useState('');
  const answers = JSON.stringify([header, columns, listId, consent, ask, greet, trackingConsent, reason, tags, said, more, word]);
  const [proposed] = useState(answers);

  const chosen = columns.filter((one) => one !== null);
  const has = (what: string) => chosen.some((one) => one.to === what);
  const status = chosen.find((one) => one.to === 'status');
  // One word however it is written, as the import reads it.
  const words = useMemo(() => {
    const found = new Map<string, string>();
    if (status) for (const word of [...(header ? [] : [preview.rows[0]?.[status.column] ?? '']), ...preview.columns[status.column]!.samples, ...more]) if (word.trim() !== '' && !found.has(statusKey(word))) found.set(statusKey(word), word);
    return [...found];
  }, [status?.column, header, preview, more]);
  const meaning = (key: string): ImportStatus | '' => said[key] ?? KNOWN_STATUSES[key] ?? '';
  const unexplained = words.filter(([key]) => meaning(key) === '');

  const nameOf = (column: number) => (header && preview.columns[column]!.name) || `Column ${column + 1}`;
  const unread = preview.columns.filter((_, index) => columns[index] === null);
  const list = lists.data?.find((one) => one.id === listId);
  const subscribing = listId !== '' || has('list');
  const welcomes = useWelcomes([listId, ...chosen.flatMap((one) => (one.to === 'list' && one.list ? [listIdOf(one.list, lists.data)] : []))].filter(Boolean));
  // Never by default, and only where there is one to send.
  const greeting = subscribing && !ask && greet && welcomes;
  const suspects = unread.filter((one) => MAY_SAY_WHO_LEFT.test(one.name));

  const count = run.records - (header ? 1 : 0);
  const twice = chosen.find((one, index) => one.to !== 'tags' && chosen.some((other, before) => before < index && other.to === one.to && other.key === one.key && other.list === one.list));
  const blocker = !has('address') && !(contacts && has('userId'))
    ? 'Say which column holds the address.'
    : twice
      ? `Two columns are for the same thing: ${COLUMN_WORDS[twice.to]!.toLowerCase()}${twice.key ? ` ${twice.key}` : ''}. Leave one out.`
      : chosen.some((one) => one.to === 'attribute' && !KEY_PATTERN.test(one.key ?? ''))
        ? 'Name each attribute: a letter first, then letters, digits and _.'
        : chosen.some((one) => PER_LIST.includes(one.to) && !one.list)
          ? 'Say which list each of those columns is about.'
          : listId !== '' && chosen.some((one) => one.to === 'list' && one.list === listId)
            ? `A column says already who is on ${list?.name ?? 'this list'}. Choose “Nobody” below, or leave that column out.`
            : status && word.trim() !== ''
              ? 'A word is typed and not added. Press “Add the word”, or clear it.'
            : unexplained.length > 0
              ? 'Say what each status means.'
              : subscribing && !ask && consent.trim() === ''
                ? 'Say where these people agreed.'
                : has('tracking') && trackingConsent.trim() === ''
                  ? 'Say where these people answered about tracking.'
                  : count < 1
                    ? 'There is nobody after the names of the columns.'
                    : null;

  const start = useAct({
    mutationFn: (confirmed: number | null) =>
      emailApi.startImport(database.id, run.id, {
        header,
        columns: chosen,
        ...(listId ? { list: listId } : {}),
        ...(!subscribing ? {} : ask ? { sendConfirmations: true as const, ...(confirmed === null ? {} : { confirmRecipientCount: confirmed }) } : { consent: consent.trim(), ...(greeting ? { sendWelcome: true as const, ...(confirmed === null ? {} : { confirmRecipientCount: confirmed }) } : {}) }),
        ...(status ? { statuses: Object.fromEntries(words.filter(([, word]) => word.length <= 200).map(([key, word]) => [word, meaning(key) as ImportStatus])) } : {}),
        ...(contacts ? { tags: tagsOf(tags) } : { reason }),
        ...(has('tracking') ? { trackingConsent: trackingConsent.trim() } : {}),
      }),
    // Asked without a number, the start is refused with it, and nothing has begun: the question then names it (EM-151).
    onError: (error, confirmed) => {
      const now = countNow(error);
      if (now !== null) {
        setWas(confirmed);
        setRecipients(now);
        if (confirmed !== null) rest();
      } else if (isLost(error)) {
        // It may have begun all the same: the page then follows it, and offers no second start.
        void queryClient.invalidateQueries({ queryKey: peopleKey(database.id, 'import', run.id) });
      }
    },
    onSuccess: async (started) => {
      setRecipients(null);
      queryClient.setQueryData(peopleKey(database.id, 'import', run.id), started);
      await refresh();
    },
  });
  const addWord = () => {
    if (word.trim() === '') return;
    setMore([...more, word.trim()]);
    setWord('');
  };
  const set = (index: number, next: ImportColumn | null) => setColumns(columns.map((one, place) => (place === index ? next : one)));
  const noun = contacts ? 'line' : 'address';

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocker) start.mutate(null);
      }}
    >
      {uploadProblems.data && uploadProblems.data.length > 0 ? (
        <Notice title={`${pluralize(uploadProblems.data.length, 'line')} cannot be read, and will be refused`}>
          <ul className="space-y-0.5">
            {uploadProblems.data.map((problem) => (
              <li key={problem.line}>
                Line {problem.line}: {problem.message}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>What each column is</CardTitle>
            <CardDescription>Inlet guessed from the names. Check each one: a column that is not read is lost.</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox id="import-header" checked={header} onCheckedChange={(checked) => setHeader(checked === true)} />
            <Label htmlFor="import-header" className="font-normal">
              The first line names the columns
            </Label>
          </div>
        </CardHeader>
        <Table>
          <caption className="sr-only">Columns of the file</caption>
          <TableHeader>
            <TableRow>
              <TableHead className="w-2/5 whitespace-normal">In the file</TableHead>
              <TableHead>Becomes</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {preview.columns.map((column, index) => {
              const choice = columns[index] ?? null;
              const name = nameOf(column.column);
              const samples = header ? column.samples : [column.name, ...column.samples];
              return (
                <TableRow key={column.column} data-testid="import-column">
                  <TableCell className="max-w-0 align-top">
                    <p className="break-words font-medium">{name}</p>
                    <p className="line-clamp-2 break-words text-[13px] text-muted-foreground">{samples.slice(0, 4).join(' · ') || 'Empty'}</p>
                  </TableCell>
                  <TableCell className="align-top">
                    <div className="flex flex-wrap gap-2">
                      <select
                        className="select-native w-full sm:w-60"
                        aria-label={`What ${name} becomes`}
                        value={choice?.to ?? ''}
                        onChange={(event) => {
                          const next = event.target.value;
                          set(
                            index,
                            next === ''
                              ? null
                              : { column: column.column, to: next, ...(next === 'attribute' ? { key: attributeName(header ? column.name : ''), type: 'text' as const } : PER_LIST.includes(next) ? { list: '' } : {}) },
                          );
                        }}
                      >
                        <option value="">Nothing: it is not read</option>
                        {CHOICES[run.kind].map((to) => (
                          <option key={to} value={to}>
                            {COLUMN_WORDS[to]}
                          </option>
                        ))}
                      </select>
                      {choice?.to === 'attribute' ? (
                        <>
                          <Input className="w-full font-mono text-[13px] sm:w-40" aria-label={`Attribute for ${name}`} placeholder="plan" spellCheck={false} value={choice.key ?? ''} onChange={(event) => set(index, { ...choice, key: event.target.value })} />
                          <select className="select-native" aria-label={`Type of ${name}`} value={choice.type} onChange={(event) => set(index, { ...choice, type: event.target.value as AttributeColumnType })}>
                            {(Object.keys(TYPE_WORDS) as AttributeColumnType[]).map((type) => (
                              <option key={type} value={type}>
                                {TYPE_WORDS[type]}
                              </option>
                            ))}
                          </select>
                        </>
                      ) : null}
                      {choice && PER_LIST.includes(choice.to) ? (
                        <ListSelect label={`List for ${name}`} none="Which list?" value={listIdOf(choice.list, lists.data)} onChange={(list) => set(index, { ...choice, list })} />
                      ) : null}
                    </div>
                    {choice === null ? (
                      <p className="mt-1.5 flex items-start gap-1.5 text-[13px]">
                        <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                        {MAY_SAY_WHO_LEFT.test(column.name) ? 'Not read. If it says who left or bounced, choose Status.' : 'Not read.'}
                      </p>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <details className="border-t px-5 py-3 text-sm">
          <summary className="font-medium">The first lines of the file</summary>
          <div className="mt-3 overflow-x-auto rounded-md border" tabIndex={0} role="region" aria-label="First lines of the file">
            <table className="text-xs">
              <tbody>
                {preview.rows.map((row, line) => (
                  <tr key={line} className={line === 0 && header ? 'border-b bg-rail font-medium' : 'border-b last:border-0'}>
                    {row.map((cell, index) => (
                      <td key={index} className="max-w-60 truncate px-2.5 py-1.5">
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </Card>

      {status ? (
        <Card>
          <CardHeader>
            <CardTitle>What each status means</CardTitle>
            <CardDescription>
              {contacts
                ? `The words found in ${nameOf(status.column)}. ${listId ? '“Left” unsubscribes them from the list below.' : 'Without a list below, “Left” means they left everything.'} A line with another word further down is refused and reported; one with no word is imported and not subscribed.`
                : `The words found in ${nameOf(status.column)}. A line with another word further down is refused and reported.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {words.length === 0 ? <p className="text-sm text-muted-foreground">This column is empty in the first lines.</p> : null}
            <ul className="grid grid-cols-1 gap-x-8 gap-y-2 md:grid-cols-2">
              {words.map(([key, word]) => (
                <li key={key} className="flex flex-wrap items-center gap-2" data-testid="status-word">
                  <span className="min-w-24 flex-1 break-words font-mono text-[13px]">{word}</span>
                  <select className="select-native w-52" aria-label={`Meaning of ${word}`} aria-invalid={meaning(key) === ''} value={meaning(key)} onChange={(event) => setSaid({ ...said, [key]: event.target.value as ImportStatus })}>
                    <option value="">Choose what it means</option>
                    {(Object.entries(STATUS_WORDS) as [ImportStatus, string][])
                      .filter(([one]) => contacts || !['subscribed', 'pending', 'ignore'].includes(one))
                      .map(([one, label]) => (
                        <option key={one} value={one}>
                          {label}
                        </option>
                      ))}
                  </select>
                </li>
              ))}
            </ul>
            {preview.columns[status.column]!.samples.length >= SAMPLES_MAX ? (
              <p className="mt-3 text-[13px]">These are the first {SAMPLES_MAX} different values. A status has fewer: check that this is the right column.</p>
            ) : null}
            <div className="mt-4 flex flex-wrap items-end gap-2">
              <Field label="A word that comes later in the file (optional)" className="w-full sm:w-72">
                {(id) => (
                  <Input
                    id={id}
                    maxLength={200}
                    value={word}
                    onChange={(event) => setWord(event.target.value)}
                    onKeyDown={(event) => event.key === 'Enter' && (event.preventDefault(), addWord())}
                  />
                )}
              </Field>
              <Button type="button" variant="outline" disabled={word.trim() === ''} onClick={addWord}>
                Add the word
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{contacts ? 'What they agreed to' : 'Why they are suppressed'}</CardTitle>
          <CardDescription>
            {contacts
              ? `Whoever left a list, or is suppressed, is imported and stays as they are. No address changes${ask || greeting ? '.' : ', and no message is sent.'}`
              : status
                ? 'The status column says it for each address.'
                : 'For every address of the file, since no column says it.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="max-w-3xl space-y-4">
          {contacts ? (
            <>
              <Field label="Subscribe them to">{(id) => <ListSelect id={id} none="Nobody: only import them" value={listId} onChange={setListId} wide />}</Field>
              {listId !== '' && !status ? (
                <Notice title={`Everybody in this file will be subscribed to ${list?.name ?? 'this list'}`}>
                  {suspects.length > 0
                    ? `${suspects.map((one) => one.name).join(', ')} ${suspects.length === 1 ? 'is' : 'are'} not read. If that says who left, go back up and choose Status, or you will write to people who asked you to stop.`
                    : unread.length > 0
                      ? `No column says who left. ${unread.map((one) => nameOf(one.column)).join(', ')} ${unread.length === 1 ? 'is' : 'are'} not read: check that nothing there does.`
                      : 'No column says who left. If your former tool knows, export it too.'}
                </Notice>
              ) : null}
              {subscribing ? (
                <RadioGroup aria-label="How they agree" value={ask ? 'ask' : 'agreed'} onValueChange={(value) => setAsk(value === 'ask')}>
                  <Choice value="agreed" label="They agreed already" explains={`They are subscribed at once, and no message is sent${welcomes ? ' unless you ask for it below' : ''}. Say where they agreed.`} />
                  <Choice value="ask" label="Ask each of them to confirm" explains="They receive the confirmation message of the list, and are subscribed once they press Confirm. You see how many before anything is sent." />
                </RadioGroup>
              ) : null}
              {subscribing && !ask ? <ConsentField value={consent} onChange={setConsent} /> : null}
              {subscribing && !ask && welcomes ? <Toggle checked={greet} onChange={setGreet} label="Send them the welcome message" explains="Whoever this subscribes receives it once. Whoever has had it already, has left or is suppressed does not. You see how many before anything is sent." /> : null}
              {has('tracking') ? <ConsentField label="Where did they answer about tracking?" value={trackingConsent} onChange={setTrackingConsent} example="Account settings of our former tool" /> : null}
              <TagsField label="Tag them all (optional)" hint="So that you can find the people of this file again." draft={tags} onChange={setTags} />
            </>
          ) : status ? null : (
            <Field label="Reason" hint={REASONS[reason].stops}>
              {(id, hint) => (
                <select id={id} className="select-native w-full" aria-describedby={hint} value={reason} onChange={(event) => setReason(event.target.value as SuppressionReason)}>
                  {reasonOptions.map(([one, { label }]) => (
                    <option key={one} value={one}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
        </CardContent>
      </Card>

      <div className="space-y-2">
        <Problem>{start.error && recipients === null ? errorText(start.error, LOST) : null}</Problem>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={blocker !== null || start.isPending}>
            {start.isPending ? 'Starting' : `Import ${pluralize(count, noun, contacts ? 'lines' : 'addresses')}`}
          </Button>
          {blocker ? (
            <p className="text-[13px] text-muted-foreground" aria-live="polite">
              {blocker}
            </p>
          ) : null}
        </div>
      </div>
      <ConfirmDialog
        open={recipients !== null}
        onOpenChange={(open) => !open && !start.isPending && (setRecipients(null), setWas(null), start.reset())}
        harmless
        title={recipients === 0 ? `Nobody would be ${ask ? 'asked' : 'welcomed'}` : `Send a message to ${pluralize(recipients ?? 0, 'person', 'people')}?`}
        confirmLabel={recipients === 0 ? `Import without ${ask ? 'asking' : 'welcoming'} anybody` : `Import, and ${ask ? 'ask' : 'welcome'} ${pluralize(recipients ?? 0, 'person', 'people')}`}
        pendingLabel="Starting"
        pending={start.isPending}
        blocked={resting}
        onConfirm={() => start.mutate(recipients)}
        description={
          recipients === 0 ? (
            <p>Everybody in the file is subscribed already, has left, is suppressed or was {ask ? 'asked a moment ago' : 'welcomed before'}. The rest of the file is imported all the same.</p>
          ) : !ask ? (
            <p>Each is subscribed, and receives the welcome message once. The others of this file are subscribed already, have left, are suppressed or were welcomed before. A message cannot be taken back once it has left.</p>
          ) : (
            <p>Each receives the confirmation message of the list, and is subscribed once they press Confirm. The others of this file are subscribed already, have left, are suppressed or were asked a moment ago. A message cannot be taken back once it has left.</p>
          )
        }
      >
        {was !== null && recipients !== null && !start.isPending ? (
          <Problem>
            It is for {pluralize(recipients, 'person', 'people')} now, not {was.toLocaleString()}. Nothing was imported or sent. Press again if that is right.
          </Problem>
        ) : (
          <Problem>{start.error && countNow(start.error) === null ? errorText(start.error, LOST) : null}</Problem>
        )}
      </ConfirmDialog>
      <AskBeforeLeaving when={answers !== proposed && !start.isPending} title="Leave the import?" lost="What you said of its columns is lost. The file waits under Past imports for seven days, and nothing is imported until you start it." leave="Leave" stay="Stay here" />
    </form>
  );
}

const LOST = 'No answer came. If the import began, this page shows it. If not, check your connection and press again.';

/** "Plan type" as a name an attribute can have. */
const attributeName = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^[^A-Za-z]+|_+$/g, '').toLowerCase().slice(0, 64);

/** A proposal names a list by its key. */
const listIdOf = (ref: string | undefined, lists: { id: string; key: string }[] | undefined) => lists?.find((list) => list.id === ref || list.key === ref)?.id ?? '';

function ListSelect({ id, label, none, value, onChange, wide = false }: { id?: string; label?: string; none: string; value: string; onChange: (listId: string) => void; wide?: boolean }) {
  const lists = useLists();
  return (
    <select id={id} aria-label={label} className={wide ? 'select-native w-full' : 'select-native w-48'} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">{none}</option>
      {(lists.data ?? []).map((list) => (
        <option key={list.id} value={list.id}>
          {list.name}
        </option>
      ))}
    </select>
  );
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="note" className="flex gap-2.5 rounded-md border border-warning/60 bg-warning/10 px-3 py-2.5 text-[13px]">
      <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 space-y-1 break-words">
        <p className="font-medium">{title}</p>
        {children}
      </div>
    </div>
  );
}

// --- What became of it ------------------------------------------------------

function figures({ kind, counts }: EmailImport): [string, number, string?][] {
  return kind === 'contacts'
    ? [
        ['Created', counts.created],
        ['Updated', counts.updated],
        ['Unchanged', counts.unchanged],
        ['Refused', counts.refused, 'Not imported.'],
        ['Left as they were', counts.leftAlone, 'Imported, but not subscribed or tracked: they had left, are suppressed or had refused.'],
      ]
    : [
        ['Added', counts.created],
        ['Completed', counts.updated, 'Known already, without this note or date.'],
        ['Known already', counts.unchanged],
        ['Refused', counts.refused, 'Not imported.'],
      ];
}

function Outcome({ run }: { run: EmailImport }) {
  const refresh = useRefresh();
  const { kind: panel, tags } = run;
  const { to } = usePlace();
  const running = run.state === 'running';
  // The header is a line of the file and nobody in it.
  const lines = Math.max(run.processed, run.records - 1);
  // The lists and contacts behind this page were read before the import ended.
  useQuery({ queryKey: ['email-import-ended', run.id], queryFn: () => refresh().then(() => true), enabled: !running, staleTime: Infinity });
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>{running ? 'Importing' : run.state === 'failed' ? 'It stopped before the end' : 'Done'}</CardTitle>
          <CardDescription>
            {running ? 'It goes on if you leave this page.' : run.error ?? (run.finishedAt ? `Finished ${formatDateTime(run.finishedAt)}.` : null)}
            {run.filesDeletedAt
              ? ' Its file and its refusals have been deleted; the figures stay.'
              : run.finishedAt
                ? ` Its file and its refusals are deleted on ${formatDateTime(new Date(new Date(run.finishedAt).getTime() + 7 * 86_400_000))}; the figures stay.`
                : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {running ? (
            <div className="space-y-1.5">
              <Progress value={run.processed} max={lines} label="Importing" />
              <p className="numeric text-[13px] text-muted-foreground" role="status">
                {run.processed.toLocaleString()} of {pluralize(lines, 'line')}
              </p>
            </div>
          ) : null}
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {figures(run).map(([label, value, explains]) => (
              <div key={label} className="space-y-1" data-testid={`import-${label.toLowerCase().replaceAll(' ', '-')}`}>
                <dt className="text-[13px] text-muted-foreground">{label}</dt>
                <dd className="numeric text-xl font-semibold leading-none">{value.toLocaleString()}</dd>
                {explains && value > 0 ? <dd className="text-xs text-muted-foreground">{explains}</dd> : null}
              </div>
            ))}
          </dl>
          {run.consent ? (
            <p className="break-words text-[13px] text-muted-foreground">
              Where they agreed: <span className="text-foreground">{run.consent}</span>
            </p>
          ) : null}
          {!running ? (
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ panel, open: null, to: null, ...(tags[0] ? { tag: tags[0] } : {}) })}>{panel === 'suppressions' ? 'See the suppressions' : tags[0] ? `See the contacts tagged ${tags[0]}` : 'See the contacts'}</Link>
            </Button>
          ) : null}
        </CardContent>
      </Card>
      {!running && run.filesDeletedAt === null && (run.counts.refused > 0 || run.counts.leftAlone > 0 || run.kind === 'contacts') ? <Problems importId={run.id} /> : null}
    </div>
  );
}

/** EM-017: each refusal with its line and its reason. The line is in the person's own file: Inlet repeats nothing of it here. */
function Problems({ importId }: { importId: string }) {
  const { database } = usePeople();
  const pages = usePages(`problems:${importId}`, '');
  const problems = useQuery({ queryKey: peopleKey(database.id, 'import-problems', importId, pages.cursor), queryFn: () => emailApi.importProblems(database.id, importId, pages.cursor) });
  if (!problems.data) return problems.error ? <Failed error={problems.error} retry={problems.refetch} /> : <Skeleton className="h-24" />;
  if (problems.data.problems.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>What was refused or left out</CardTitle>
        <CardDescription>By line of your file. Correct those lines and import them again: the others will read as unchanged.</CardDescription>
      </CardHeader>
      <Table region="Refusals">
        <caption className="sr-only">Refusals, in the order of the file</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Line</TableHead>
            <TableHead>Column</TableHead>
            <TableHead>What happened</TableHead>
            <TableHead>Why</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {problems.data.problems.map((problem, index) => (
            <TableRow key={index} data-testid="import-problem">
              <TableCell className="numeric align-top">{problem.line.toLocaleString()}</TableCell>
              <TableCell className="align-top">{problem.column || '—'}</TableCell>
              <TableCell className="whitespace-nowrap align-top">{problem.refused ? <Badge variant="destructive">Refused</Badge> : <Badge variant="outline">Imported without it</Badge>}</TableCell>
              <TableCell className="min-w-64 break-words align-top text-[13px]">{errorText(new ApiError(400, problem.code, problem.message.replace(' in `statuses`', ' before the start')))}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pages.index > 0 || problems.data.nextCursor ? (
        <div className="flex justify-end gap-2 border-t px-5 py-2.5">
          <Button variant="outline" size="sm" disabled={pages.index === 0} onClick={pages.back}>
            Previous
          </Button>
          <Button variant="outline" size="sm" disabled={!problems.data.nextCursor} onClick={() => problems.data.nextCursor && pages.next(problems.data.nextCursor)}>
            Next
          </Button>
        </div>
      ) : null}
    </Card>
  );
}

// --- Past imports -----------------------------------------------------------

export function ImportsPage({ back }: { back: string }) {
  const { database } = usePeople();
  const { to } = usePlace();
  const pages = usePages('imports', '');
  const imports = useQuery({
    queryKey: peopleKey(database.id, 'imports', pages.cursor),
    queryFn: () => emailApi.imports(database.id, pages.cursor),
    refetchInterval: (query) => (query.state.data?.imports.some((one) => one.state === 'running') ? 2_000 : false),
  });
  return (
    <div className="space-y-5">
      <ViewHeader back={back} title="Past imports" meta="A file and its refusals are deleted seven days after the import. Its figures stay." />
      {imports.isLoading ? (
        <Skeleton className="h-48" />
      ) : !imports.data ? (
        <Failed error={imports.error} retry={imports.refetch} />
      ) : imports.data.imports.length === 0 ? (
        <EmptyState title="Nothing was imported yet" />
      ) : (
        <Card>
          <Table>
            <caption className="sr-only">Past imports, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>Of</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="text-right">Lines</TableHead>
                <TableHead className="text-right">Refused</TableHead>
                <TableHead>When</TableHead>
                <TableHead>File kept until</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {imports.data.imports.map((one) => (
                <TableRow key={one.id} data-testid="import-row">
                  <TableCell className="min-w-44 max-w-sm truncate">
                    <Link className="font-medium underline-offset-4 hover:underline" to={to({ open: one.id })}>
                      {one.filename ?? 'Pasted rows'}
                    </Link>
                  </TableCell>
                  <TableCell>{one.kind === 'contacts' ? 'Contacts' : 'Suppressions'}</TableCell>
                  <TableCell>
                    <StateBadge state={one.state} />
                  </TableCell>
                  <TableCell className="numeric text-right">{one.records.toLocaleString()}</TableCell>
                  <TableCell className="numeric text-right">{one.counts.refused.toLocaleString()}</TableCell>
                  <TableCell className="numeric whitespace-nowrap text-muted-foreground">{formatDateTime(one.createdAt)}</TableCell>
                  <TableCell className="numeric whitespace-nowrap text-muted-foreground">
                    {one.filesDeletedAt ? 'Deleted' : one.finishedAt ? formatDateTime(new Date(new Date(one.finishedAt).getTime() + 7 * 86_400_000)) : one.state === 'uploaded' ? 'Seven days, unless started' : '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={25} shown={imports.data.imports.length} next={imports.data.nextCursor} noun="imports" />
        </Card>
      )}
    </div>
  );
}
