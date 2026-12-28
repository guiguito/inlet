import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { InboxIcon, PlusIcon, RefreshCwIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { deliveryApi, type Connection, type ReceivingDomain, type ReceivingEnd } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, ago, DeliveryLink, DnsRecord, Note, PasteHelp, Remains, SetUpResources, SetUpTemplate, State, useConnections, useDomains, useProviders, useWritten } from './delivery-parts';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';

/**
 * Receiving domains (EM-247, EM-289, EM-297), for an Admin who has never set up an MX record. Mail needs two things, and each has its card:
 * the provider takes it, and the MX record leads it there. A Viewer reads both, and is offered nothing that would be refused.
 */

const MAX = 5;
const LOOK_AGAIN_MS = 5_000;

function useReceivingDomains() {
  const { database } = usePeople();
  return useQuery({
    queryKey: peopleKey(database.id, 'receiving-domains'),
    queryFn: () => deliveryApi.receivingDomains(database.id),
    refetchInterval: (query) => (query.state.data?.some((domain) => !arrives(domain)) ? 2 * LOOK_AGAIN_MS : 60_000),
  });
}

// --- Words ---------------------------------------------------------------------------

/** What setting up again puts right. Anything else is done on another page, or waited for. */
const REPAIRED = new Set(['receiving_settings', 'receiving_not_set_up', 'receiving_off', 'receiving_domain_missing', 'receipt_rule_missing', 'receipt_rule_changed', 'mail_queue_missing', 'mail_bucket_missing']);
/** By hand or by the template, it is right too. */
export const toSetUp = ({ setUpAt, problems }: ReceivingDomain) => problems.some(({ code, stopsMail }) => REPAIRED.has(code) || (setUpAt === null && code === 'receiving_permission' && stopsMail));
/** The provider has not answered since the last set-up, or at all. */
const isUntold = ({ problemsReadAt }: ReceivingDomain) => problemsReadAt === null;
/** What the provider needs comes before the record: mail that is brought to it before that is refused. Resend finds the record itself, so that one is no fault, nor is what Inlet only cannot tell. */
export const providerFirst = (domain: ReceivingDomain) => toSetUp(domain) || domain.record === null || (domain.setUpAt === null && isUntold(domain)) || faultsOf(domain).length > 0;
export const faultsOf = ({ problems }: ReceivingDomain) => problems.filter(({ code, stopsMail }) => stopsMail && code !== 'receiving_not_verified');
export const arrives = ({ state, problems, problemsReadAt }: ReceivingDomain) => state === 'found' && problems.length === 0 && problemsReadAt !== null;

function stateOf(domain: ReceivingDomain): { tone: 'good' | 'warn' | 'bad' | 'waiting'; words: string } {
  if (domain.testConnection) return { tone: 'waiting', words: 'For tests: it receives nothing from people' };
  if (domain.state === 'lost') return { tone: 'bad', words: 'Its mail no longer arrives' };
  if (arrives(domain)) return { tone: 'good', words: 'Receives mail' };
  if (domain.state === 'found') return domain.problems.length > 0 ? { tone: 'warn', words: 'Its mail may not arrive' } : { tone: 'waiting', words: 'Waiting for the provider to answer' };
  return { tone: 'waiting', words: toSetUp(domain) ? 'Not set up yet' : isUntold(domain) && domain.setUpAt === null ? 'Waiting for the provider to answer' : 'Waiting for its MX record' };
}
export function StateWords({ domain }: { domain: ReceivingDomain }) {
  const { tone, words } = stateOf(domain);
  return <State tone={tone}>{words}</State>;
}

/**
 * What was found of its region may be older than the regions Inlet knows: a check from before an update stands until the next one. The API checks again before
 * it refuses, so this is said, and stops nobody.
 */
const isOfItsRegion = ({ state, capabilities, reasons, settings }: Connection): boolean => capabilities.receives === false && state !== 'failing' && state !== 'paused' && typeof settings.region === 'string' && !reasons.some(({ code }) => code === 'sending_only');
const isRefused = (connection: Connection): boolean => whyNot(connection) !== null && !isOfItsRegion(connection);
/** Why no mail can arrive through a connection, with the next step. Null: it can, as far as its last check knows. */
function whyNot(connection: Connection): string | null {
  const { name, state, capabilities, reasons, settings } = connection;
  if (capabilities.receives !== false) return null;
  // The region is known to be the cause only after a check that succeeded: before one, the API answers what is assumed.
  if (state === 'failing') return `${name} is failing, so it receives nothing either. Open it to see why.`;
  if (state === 'paused') return `${name} is paused, and whether it can receive is known once it works again and was checked. Open it to see why.`;
  if (reasons.some(({ code }) => code === 'sending_only')) return `The API key of ${name} may only send, and receiving mail needs one with full access. An Admin replaces it on the page of the connection.`;
  if (isOfItsRegion(connection)) return `At its last check, the provider of ${name} did not receive mail in its region, ${settings.region as string}. It is asked again when you go on. Sending is not affected. To receive, connect the same account a second time, in a region that receives, such as eu-west-1 or us-east-1.`;
  return `The provider of ${name} receives no mail for Inlet. Use another connection.`;
}

export const hosts = (some: { host: string }[]) => new Intl.ListFormat('en').format(some.map(({ host }) => host));
/** What a registrar adds by itself, as the short name tells it. */
function zoneOf({ name, record }: ReceivingDomain): string | null {
  if (!record || record.relativeName === null) return null;
  return record.relativeName === '@' ? name : name.slice(record.relativeName.length + 1);
}

// --- Lists --------------------------------------------------------------------------

/** On Domains and senders. */
export function ReceivingCard() {
  const { isAdmin } = usePeople();
  const { to } = usePlace();
  const domains = useReceivingDomains();
  const connections = useConnections();
  const via = (id: string) => connections.data?.find((one) => one.id === id)?.name;
  const add = isAdmin ? (
    <Button size="sm" variant="outline" asChild>
      <Link to={to({ open: 'new-receiving-domain' })}>
        <PlusIcon />
        Add a receiving domain
      </Link>
    </Button>
  ) : null;
  const some = domains.data ?? [];
  return (
    <Card data-testid="receiving-domains">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Receiving domains</CardTitle>
          <CardDescription>Where mail that people write to you arrives. Each takes every address of a name of its own, such as help.example.com, so that the mailboxes of your main domain stay where they are.</CardDescription>
        </div>
        {some.length === 0 ? null : some.length < MAX ? add : <p className="text-[13px] text-muted-foreground">{MAX} at most</p>}
      </CardHeader>
      {!domains.data ? (
        <CardContent>{domains.error ? <Failed error={domains.error} retry={domains.refetch} /> : <Skeleton className="h-24" />}</CardContent>
      ) : some.length === 0 ? (
        <CardContent>
          <EmptyState icon={<InboxIcon />} title="No mail arrives here yet" description={`You only need one to answer people who write to you by email. Sending works without it.${isAdmin ? '' : ' An Admin adds it.'}`} action={add ?? undefined} className="py-10" />
        </CardContent>
      ) : (
        <ul className="divide-y border-t text-sm">
          {some.map((domain) => (
            <li key={domain.id} data-testid="receiving-row" className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,16rem)_minmax(0,16rem)]">
              <div className="min-w-0">
                <Link className="break-all font-medium underline-offset-4 hover:underline" to={to({ open: domain.id })}>
                  {domain.name}
                </Link>
                {via(domain.connectionId) ? <p className="text-[13px] text-muted-foreground">on {via(domain.connectionId)}</p> : null}
              </div>
              <StateWords domain={domain} />
              <div className="text-muted-foreground">
                <p>{domain.lastMailAt ? `Last message ${ago(domain.lastMailAt)}` : 'No message yet'}</p>
                {domain.unknownMail > 0 ? <p className="numeric">{domain.unknownMail.toLocaleString()} to unknown addresses</p> : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** On the page of a connection. */
export function ReceivingOf({ connection }: { connection: Connection }) {
  const { isAdmin } = usePeople();
  const domains = useReceivingDomains();
  const own = (domains.data ?? []).filter(({ connectionId }) => connectionId === connection.id);
  const obstacle = whyNot(connection);
  return (
    <Card data-testid="receiving-of">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle id="receiving" tabIndex={-1} className="scroll-mt-20">
            Its receiving domains
          </CardTitle>
          <CardDescription>{obstacle ? 'Where mail that people write to you arrives.' : 'Mail that people write to you can arrive through this connection too.'}</CardDescription>
        </div>
        {isAdmin && !isRefused(connection) && (domains.data?.length ?? MAX) < MAX ? (
          <Button variant="outline" size="sm" asChild>
            <DeliveryLink panel="domains" open="new-receiving-domain" on={connection.id} className="">
              <PlusIcon />
              Add a receiving domain
            </DeliveryLink>
          </Button>
        ) : null}
      </CardHeader>
      {obstacle ? (
        <CardContent>
          <State tone="warn" className="text-sm">
            {obstacle}
          </State>
        </CardContent>
      ) : null}
      {domains.error && !domains.data ? (
        <CardContent>
          <Failed error={domains.error} retry={domains.refetch} />
        </CardContent>
      ) : own.length > 0 ? (
        <ul className="divide-y border-t text-sm">
          {own.map((domain) => (
            <li key={domain.id} className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-5 py-3">
              <DeliveryLink panel="domains" open={domain.id} className="min-w-0 break-all font-medium underline-offset-4 hover:underline">
                {domain.name}
              </DeliveryLink>
              <StateWords domain={domain} />
            </li>
          ))}
        </ul>
      ) : obstacle ? null : (
        <CardContent>
          <p className="text-sm text-muted-foreground">{domains.isLoading ? 'Loading' : 'None yet.'}</p>
        </CardContent>
      )}
    </Card>
  );
}

// --- Adding one ------------------------------------------------------------------------

export function NewReceivingDomain({ on }: { on: string | null }) {
  const { database, isAdmin } = usePeople();
  const { go } = usePlace();
  const connections = useConnections();
  const written = useWritten();
  const [picked, setPicked] = useState(on);
  const [name, setName] = useState('');
  const add = useAct({
    mutationFn: (connectionId: string) => deliveryApi.addReceivingDomain(database.id, { connectionId, domain: name.trim() }),
    onSuccess: async (domain) => {
      await written('receiving-domain', domain);
      go({ open: domain.id, on: null }, { replace: true, settled: true });
    },
  });
  // A real one that receives, before one that does not, before the test connection.
  const rank = (one: Connection) => (one.test ? 2 : whyNot(one) ? 1 : 0);
  const all = (connections.data ?? []).toSorted((a, b) => rank(a) - rank(b));
  const connection = all.find(({ id }) => id === picked) ?? all[0];
  const obstacle = connection ? whyNot(connection) : null;
  return (
    <div className="space-y-5">
      <ViewHeader back="Domains and senders" title="Add a receiving domain" />
      {!isAdmin ? (
        <EmptyState title="An Admin adds receiving domains" description="Ask one of them, and send them this page." />
      ) : connections.error ? (
        <Failed error={connections.error} retry={connections.refetch} />
      ) : !connection ? (
        <Skeleton className="h-48" />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>On which name should mail arrive?</CardTitle>
            <CardDescription>
              Take a name under a domain you own that has no mail yet, such as help.example.com. Every address of it then arrives here, and nothing changes for the mailboxes you have. You need access to the DNS of the domain, where you bought it or where its site is managed. Nothing is created
              anywhere before the next page tells you what.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="max-w-2xl space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                add.mutate(connection.id);
              }}
            >
              <Field label="Connection" hint="The provider that takes the mail and hands it to Inlet.">
                {(id, hint) => (
                  <select id={id} className="select-native w-full" aria-describedby={hint} value={connection.id} onChange={(event) => (add.reset(), setPicked(event.target.value))}>
                    {all.map((one) => (
                      <option key={one.id} value={one.id}>
                        {one.name}
                        {isRefused(one) ? ', which cannot receive' : whyNot(one) ? ', which may not receive' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <div role="status">
                {obstacle ? (
                  <Note
                    action={
                      <Button variant="outline" size="sm" asChild>
                        <DeliveryLink panel="connections" open={connection.id} className="">
                          Open the connection
                        </DeliveryLink>
                      </Button>
                    }
                  >
                    {obstacle}
                  </Note>
                ) : connection.test ? (
                  <Note tone="plain">The test connection receives nothing from outside. It lets you try the rest, with a name that nobody owns, such as help.example.com.</Note>
                ) : null}
              </div>
              <Field label="Domain" hint="A subdomain is safest. The next page warns you if the name has mail already.">
                {(id, hint) => <Input id={id} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="help.example.com" aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
              </Field>
              <ActProblem error={add.error} />
              <Button type="submit" disabled={add.isPending || isRefused(connection) || name.trim() === ''}>
                {add.isPending ? 'Adding and looking at its DNS' : 'Add the domain'}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// --- One of them ---------------------------------------------------------------------------

/** `test`: on the test connection. `next`: the domain that takes its place. */
type Ended = { domain: ReceivingDomain; end: ReceivingEnd; test: boolean; next?: ReceivingDomain };

export function ReceivingDomainPage({ domainId }: { domainId: string }) {
  const { database, canEdit, isAdmin } = usePeople();
  const [ended, setEnded] = useState<Ended | null>(null);
  const domain = useQuery({
    queryKey: peopleKey(database.id, 'receiving-domain', domainId),
    queryFn: () => deliveryApi.receivingDomain(database.id, domainId),
    enabled: !ended,
    // Inlet looks at the DNS every minute by itself; the page follows what it finds.
    refetchInterval: (query) => (query.state.data && arrives(query.state.data) ? 60_000 : LOOK_AGAIN_MS),
  });
  const connections = useConnections();
  const forms = useProviders();
  if (ended) return <Deleted {...ended} />;
  // Deleted elsewhere, what is still in memory is no more.
  if (domain.error && (!domain.data || (domain.error instanceof ApiError && domain.error.status === 404)))
    return (
      <div className="space-y-4">
        <ViewHeader back="Domains and senders" title="Receiving domain" />
        <Failed error={domain.error} retry={domain.refetch} />
      </div>
    );
  if (!domain.data) return <Skeleton className="h-64" />;
  const one = domain.data;
  const connection = connections.data?.find(({ id }) => id === one.connectionId);
  const provider = forms.data?.providers.find((form) => form.provider === connection?.provider)?.name ?? connection?.name ?? 'the mail provider';
  const received = <Received domain={one} connection={connection} />;
  const works = one.state === 'found';
  const unread = connection?.reasons.some(({ code }) => code === 'receiving_unread') === true;
  return (
    <div className="space-y-5" data-testid="receiving-page">
      <ViewHeader back="Domains and senders" title={<span className="break-all">{one.name}</span>} meta={<><StateWords domain={one} />{connection ? <span>on {connection.name}</span> : null}</>} actions={canEdit ? <CheckButton domain={one} /> : undefined} />
      <Announced domain={one} />
      <HasMailAlready domain={one} test={connection?.test === true} onDeleted={setEnded} />
      {works ? received : null}
      <SetUp domain={one} connection={connection} provider={provider} />
      <MxRecord domain={one} provider={provider} />
      {!works && (one.lastMailAt !== null || one.unknownMail > 0 || unread) ? received : null}
      {isAdmin ? <DeleteReceiving domain={one} test={connection?.test === true} onDeleted={setEnded} /> : null}
    </div>
  );
}

/** A change that happens while one waits is said, and not only drawn. */
function Announced({ domain }: { domain: ReceivingDomain }) {
  const { words } = stateOf(domain);
  const before = useRef(words);
  const [said, setSaid] = useState('');
  useEffect(() => {
    if (before.current !== words) setSaid(`${domain.name}: ${words}.`);
    before.current = words;
  }, [words]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

export function CheckButton({ domain }: { domain: ReceivingDomain }) {
  const { database } = usePeople();
  const written = useWritten();
  const check = useAct({
    mutationFn: () => deliveryApi.checkReceivingDomain(database.id, domain.id),
    onSuccess: async (answer) => {
      await written('receiving-domain', answer);
      if (answer.looked) toast.success(answer.testConnection ? 'Nothing is missing, for a domain that serves tests.' : arrives(answer) ? 'Everything is in place.' : 'Not everything is there yet. The page shows what was found.');
      else toast.info('Inlet looked a moment ago, so it asked nothing again. Press again in a few seconds.');
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'The check did not complete. Try again.'),
  });
  return (
    <Button variant="outline" size="sm" disabled={check.isPending} onClick={() => check.mutate()}>
      <RefreshCwIcon />
      {check.isPending ? 'Looking' : 'Check now'}
    </Button>
  );
}

/** Whether the record is among those public DNS has. */
const isThere = ({ record, found }: ReceivingDomain) => record !== null && (found ?? []).some(({ host }) => host === record.value);

export const hasMailAlready = (domain: ReceivingDomain) => domain.state === 'pending' && domain.replaces.length > 0 && !isThere(domain);

/** EM-247: said before the record is created, since it would take the mail of people who have mailboxes there. */
function HasMailAlready({ domain, test, onDeleted }: { domain: ReceivingDomain; test: boolean; onDeleted: (ended: Ended) => void }) {
  const { database, isAdmin } = usePeople();
  const { go } = usePlace();
  const written = useWritten();
  const { name, replaces, suggestedName, connectionId, setUpAt } = domain;
  const instead = useAct({
    mutationFn: async () => {
      const added = await deliveryApi.addReceivingDomain(database.id, { connectionId, domain: suggestedName! });
      // One that works, or did, is for a person to end.
      const end = setUpAt === null ? await deliveryApi.deleteReceivingDomain(database.id, domain.id).catch((error: unknown) => (error instanceof ApiError ? error.message : 'No answer came, so look whether it is still in the list.')) : null;
      return { added, end };
    },
    onSuccess: async ({ added, end }) => {
      if (end !== null && typeof end === 'object' && end.setUpBy !== null) onDeleted({ domain, end, test, next: added });
      else {
        go({ open: added.id }, { replace: true, settled: true });
        if (end === null) toast.success(`${added.name} is added. ${name} is still in the list: delete it if you do not need it.`);
        else if (typeof end === 'string') toast.warning(`${added.name} is added, and ${name} could not be deleted. ${end}`);
        else toast.success(`${added.name} takes the place of ${name}, whose mail stays as it is.`, { description: `If somebody set up receiving for ${name} at the provider, that is still there.` });
      }
      await written('receiving-domain', added);
    },
  });
  if (!hasMailAlready(domain)) return null;
  const full = instead.error instanceof ApiError && instead.error.code === 'email_limit_reached';
  return (
    <Note
      action={
        isAdmin && suggestedName ? (
          <Button size="sm" className="h-auto max-w-full whitespace-normal py-1.5" disabled={instead.isPending} onClick={() => instead.mutate()}>
            {instead.isPending ? 'Adding' : `Use ${suggestedName} instead`}
          </Button>
        ) : undefined
      }
    >
      <p className="font-medium">
        {name} has mail already, at {hosts(replaces)}.
      </p>
      <p>An MX record for Inlet would replace that: the people who have a mailbox at {name} would receive nothing more in it.</p>
      <p>
        {suggestedName
          ? `Receive on ${suggestedName}, a name of its own, and leave ${name} alone. An address people know, such as help@${name}, can forward to one there.`
          : 'Unless nobody uses that mail any more, delete this domain here and add a name that has none.'}
      </p>
      {full ? (
        <p role="alert" className="text-destructive">
          There are {MAX} receiving domains already, and no more can be. Delete {name} below, then add {suggestedName}.
        </p>
      ) : (
        <ActProblem error={instead.error} />
      )}
    </Note>
  );
}

// --- At the provider -------------------------------------------------------------------------

/** What is put right on another page. Everything else is by setting up again, or in its sentence. */
const ON_THE_CONNECTION = /^(receiving_permission|webhook_|signing_secret_)/;
const BY_A_DOMAIN = new Set(['domain_not_verified', 'receiving_domain_missing']);

function WayOut({ code, domain }: { code: string; domain: ReceivingDomain }) {
  const { canEdit } = usePeople();
  const sending = useDomains();
  if (!canEdit) return null;
  if (ON_THE_CONNECTION.test(code))
    return (
      <DeliveryLink panel="connections" open={domain.connectionId}>
        Open the connection
      </DeliveryLink>
    );
  if (!BY_A_DOMAIN.has(code)) return null;
  // One above it is enough for some, and is offered where it is here already.
  const known = sending.data?.find(({ connectionId, name }) => connectionId === domain.connectionId && (domain.name === name || (code === 'domain_not_verified' && domain.name.endsWith(`.${name}`))));
  return known ? (
    <DeliveryLink panel="domains" open={known.id}>
      Open the sending domain {known.name}
    </DeliveryLink>
  ) : (
    <DeliveryLink panel="domains" open="new-domain" on={domain.connectionId}>
      Add {domain.name} as a sending domain
    </DeliveryLink>
  );
}

function Reasons({ reasons, domain }: { reasons: { code: string; message: string }[]; domain: ReceivingDomain }) {
  return (
    <ul className="space-y-2.5 text-sm">
      {reasons.map(({ code, message }) => (
        <li key={`${code} ${message}`}>
          <State tone={code === 'receiving_not_verified' ? 'waiting' : 'warn'} className="max-w-[84ch]">
            <span className="break-words">{message}</span> <WayOut code={code} domain={domain} />
          </State>
        </li>
      ))}
    </ul>
  );
}

/** EM-289, EM-297: what will be made is named first, and there is a way without the permission. */
function SetUp({ domain, connection, provider }: { domain: ReceivingDomain; connection: Connection | undefined; provider: string }) {
  const { database, isAdmin } = usePeople();
  const written = useWritten();
  const [again, setAgain] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const { name, problems, problemsReadAt, setUpAt } = domain;
  const untold = isUntold(domain);
  const right = !toSetUp(domain);
  const missing = problems.filter(({ code }) => code !== 'receiving_not_verified').length > 0;
  // Before the first time, that it is not there is no fault, and "again" would be wrong.
  const told = setUpAt === null ? problems.filter(({ code }) => !REPAIRED.has(code) || code === 'receiving_domain_missing') : problems;
  const obstacle = connection ? whyNot(connection) : null;
  const showing = isAdmin && !(connection && isRefused(connection)) && (!right || again || (untold && setUpAt === null));
  const preview = useQuery({ queryKey: peopleKey(database.id, 'set-up-receiving', domain.id), queryFn: () => deliveryApi.setUpReceiving(database.id, domain.id, false), enabled: showing, refetchOnWindowFocus: false });
  const create = useAct({
    mutationFn: () => deliveryApi.setUpReceiving(database.id, domain.id, true),
    onSuccess: async (answer) => {
      setAgain(false);
      heading.current?.focus({ preventScroll: true });
      await written('receiving-domain', answer.domain);
    },
    // It may have been done: the page shows what is.
    onError: (error) => (error instanceof ApiError ? undefined : written('receiving-domain')),
  });
  const said = new Set(problems.map(({ message }) => message));
  const news = (some: { code: string; message: string }[] | undefined) => (some ?? []).filter(({ message }) => !said.has(message));
  const warnings = news(showing ? preview.data?.warnings : create.data?.warnings);
  return (
    <Card data-testid="receiving-set-up">
      <CardHeader>
        <CardTitle ref={heading} tabIndex={-1} className="scroll-mt-20">
          {!right ? `${setUpAt ? 'Have' : 'First, have'} ${provider} take its mail${setUpAt ? ' again' : ''}` : untold ? `Waiting for ${provider} to answer` : missing ? `Something is missing at ${provider}` : `${sentence(provider)} takes its mail`}
        </CardTitle>
        <CardDescription>
          {sentence(provider)} receives the messages for {name} and hands them to Inlet. {setUpAt || (right && !untold) ? '' : 'Do this before you create the MX record: mail that comes in between is refused.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div role="status" className="space-y-2.5 text-sm">
          {told.length > 0 ? (
            <Reasons reasons={told} domain={domain} />
          ) : problems.length > 0 ? (
            <State tone="waiting">Not done yet.</State>
          ) : right && problemsReadAt !== null ? (
            <State tone="good">{setUpAt ? 'It is set up, and nothing is missing.' : 'Nothing is missing there. It was set up by hand.'}</State>
          ) : (
            <State tone="waiting">{sentence(provider)} did not say yet how it is there. Inlet asks again by itself.</State>
          )}
          {warnings.length > 0 ? <Reasons reasons={warnings} domain={domain} /> : null}
        </div>
        {setUpAt || problemsReadAt ? (
          <p className="text-[13px] text-muted-foreground">
            {setUpAt ? `Last set up: ${ago(setUpAt)}. ` : ''}
            {problemsReadAt ? `${sentence(provider)} last answered: ${ago(problemsReadAt)}.` : ''}
          </p>
        ) : null}
        {obstacle ? <Note>{obstacle}</Note> : null}
        {!isAdmin && !right ? <p className="text-[13px] text-muted-foreground">Only an Admin can set it up.</p> : null}
        {right && isAdmin && !(untold && setUpAt === null) ? (
          <Button variant="outline" size="sm" aria-expanded={again} onClick={() => setAgain(!again)}>
            {again ? 'Leave it as it is' : 'Set up again'}
          </Button>
        ) : null}
        {showing ? (
          <div className="space-y-4 border-t pt-4">
            {preview.error ? <Failed error={preview.error} retry={preview.refetch} /> : null}
            {preview.data ? (
              <>
                <div className="space-y-2">
                  <p className="max-w-[84ch] text-sm">Inlet sets this up at {provider}, for this domain and the others that receive through the same connection, and changes nothing else there. Doing it twice is harmless: it repairs what is missing.</p>
                  <SetUpResources resources={preview.data.resources} />
                </div>
                <div className="space-y-2">
                  <Button variant={hasMailAlready(domain) ? 'outline' : 'default'} disabled={create.isPending} onClick={() => create.mutate()}>
                    {create.isPending ? 'Setting up' : 'Set up receiving'}
                  </Button>
                  {create.isPending ? (
                    <p role="status" className="text-[13px] text-muted-foreground">
                      This can take a minute. Stay on this page.
                    </p>
                  ) : null}
                  <ActProblem error={create.error} lost={`No answer came. What was made at ${provider} stays, and pressing again goes on from there.`} />
                  {create.error instanceof ApiError ? (
                    <p className="max-w-[84ch] text-sm">What was made before that, if anything, stays there, and pressing again goes on from it.{preview.data.template ? ' If the credential may not create them, use the template below.' : ''}</p>
                  ) : null}
                </div>
                {preview.data.template ? (
                  <SetUpTemplate
                    steps={preview.data.templateSteps}
                    template={preview.data.template}
                    last={
                      <>
                        Copy them into the settings of{' '}
                        <DeliveryLink panel="connections" open={domain.connectionId}>
                          {connection?.name ?? 'the connection'}
                        </DeliveryLink>
                        , save, then come back here and press Check now.
                      </>
                    }
                  />
                ) : null}
              </>
            ) : preview.error ? null : (
              <Skeleton className="h-24" />
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
const sentence = (words: string) => words.replace(/^./, (first) => first.toUpperCase());

// --- In the DNS ----------------------------------------------------------------------------------

export function MxRecord({ domain, provider, action }: { domain: ReceivingDomain; provider: string; action?: ReactNode }) {
  const { name, state, reason, record, found, lastCheckAt, nextCheckAt } = domain;
  const there = state === 'found';
  const zone = zoneOf(domain);
  const drawn = record ? (
    <DnsRecord
      record={record}
      priority={record.priority}
      title="MX"
      explains={`It tells every mail server in the world to bring the messages for ${name} to ${provider}. The priority only matters among several: the lowest number is tried first.`}
      state={there ? <State tone="good">Found</State> : isThere(domain) ? <State tone="warn">Found, beside another</State> : <State tone={state === 'lost' ? 'bad' : 'waiting'}>{state === 'lost' ? 'Not found any more' : 'Not found yet'}</State>}
    />
  ) : null;
  // "It is not there yet" is said by the state of the record. Anything else is worth its sentence.
  const worth = !there && reason !== null && (state === 'lost' || record === null || found === null || isThere(domain));
  return (
    <Card data-testid="receiving-record">
      <CardHeader>
        <CardTitle>{there ? 'Its MX record is in place' : state === 'lost' ? 'Put its MX record right at your DNS provider' : `${record ? 'Then create' : 'Then comes'} its MX record, at your DNS provider`}</CardTitle>
        <CardDescription>
          {there
            ? `Mail servers bring the messages for ${name} to ${provider}.`
            : record
              ? `That is where ${zone ?? 'the domain'} was bought, or where its site is managed. Open the DNS records of ${zone ?? 'the domain'} there, and add this one. If it asks for a TTL, leave what it proposes.`
              : `Once ${provider} is set up to take the mail, the record to create is shown here.`}
        </CardDescription>
        {action ? <div className="pt-1.5">{action}</div> : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {worth ? <Note tone={state === 'lost' || isThere(domain) ? 'warn' : 'plain'}>{reason}</Note> : null}
        {!there && record ? (
          <PasteHelp name={record.name} zone={zone} of={name} short={record.relativeName !== null}>
            <li className="break-words">
              There is no field for the priority. Write it before the value, with a space: {record.priority} {record.value}
            </li>
          </PasteHelp>
        ) : null}
        <p className="text-[13px] text-muted-foreground">
          {lastCheckAt ? `Looked at ${ago(lastCheckAt)}. ` : ''}
          {there ? (new Date(nextCheckAt) > new Date() ? `Inlet looks again by itself on ${formatDateTime(nextCheckAt)}.` : 'Inlet is about to look again.') : record ? 'Inlet looks every minute by itself. A record can take from a minute to a day to be known everywhere, so you can leave this page.' : ''}
        </p>
      </CardContent>
      {drawn ? (
        there ? (
          <details className="border-t">
            <summary className="px-5 py-3.5 text-sm font-medium">The record</summary>
            <div className="border-t">{drawn}</div>
          </details>
        ) : (
          <div className="border-t">{drawn}</div>
        )
      ) : null}
      {found?.some(({ host }) => host !== record?.value) ? (
        <div className="space-y-1.5 border-t px-5 py-4 text-[13px]">
          <p className="text-muted-foreground">What public DNS answers for {name} now, by priority</p>
          <ul className="space-y-1">
            {found.map(({ host, priority }) => (
              <li key={`${priority} ${host}`}>
                <code className="break-all font-mono text-[12.5px]">
                  {priority} {host}
                </code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

// --- What arrived ---------------------------------------------------------------------------------

function Received({ domain, connection }: { domain: ReceivingDomain; connection: Connection | undefined }) {
  const { unknownMail, lastMailAt, name } = domain;
  // Of the whole connection, and it may be the mail of this domain.
  const unread = connection?.reasons.filter(({ code }) => code === 'receiving_unread') ?? [];
  const fact = (label: string, value: ReactNode) => (
    <div className="min-w-0">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="numeric break-words">{value}</dd>
    </div>
  );
  return (
    <Card data-testid="received">
      <CardHeader>
        <CardTitle>What arrived</CardTitle>
        <CardDescription>An address of {name} works once something here uses it, such as the replies to a support conversation. A message to any other is deleted unread, and only counted.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 md:max-w-2xl">
          {fact('Last message', lastMailAt ? <span title={formatDateTime(lastMailAt)}>{ago(lastMailAt)}</span> : 'None yet')}
          {fact('To unknown addresses', unknownMail === 0 ? 'None' : `${pluralize(unknownMail, 'message')}, deleted unread`)}
        </dl>
        {unread.length > 0 ? <Reasons reasons={unread} domain={domain} /> : null}
      </CardContent>
    </Card>
  );
}

// --- Its end ------------------------------------------------------------------------------------------

function DeleteReceiving({ domain, test, onDeleted }: { domain: ReceivingDomain; test: boolean; onDeleted: (ended: Ended) => void }) {
  const { database } = usePeople();
  const written = useWritten();
  const [open, setOpen] = useState(false);
  const remove = useAct({
    mutationFn: () => deliveryApi.deleteReceivingDomain(database.id, domain.id),
    onSuccess: async (end) => {
      onDeleted({ domain, end, test });
      await written('receiving-domain-deleted');
    },
    // It may have been deleted: the page then says that it is no more.
    onError: (error) => (error instanceof ApiError ? undefined : written('receiving-domain')),
  });
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this receiving domain</CardTitle>
        <CardDescription>Inlet stops taking its mail, and ends at the provider what it had set up for this domain alone. The next page names what stays there. What arrived already stays.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => (remove.reset(), setOpen(next))}
          title={`Delete ${domain.name}?`}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={<p>Mail to every address of {domain.name} no longer arrives here, answers to messages already sent included.</p>}
        >
          <ActProblem error={remove.error} lost="No answer came, so it may be deleted already. The page shows what is." />
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}

function Deleted({ domain, end, test, next }: Ended) {
  const { name, record } = domain;
  const { remainsAtProvider: remains, keptAtProvider: kept, keptFor, setUpBy, note, problem } = end;
  const mx = isThere(domain) ? record : null;
  return (
    <div className="space-y-4" data-testid="receiving-deleted">
      <ViewHeader
        back="Domains and senders"
        title={<span className="break-all">{name} is deleted</span>}
        actions={
          next ? (
            <Button size="sm" asChild>
              <DeliveryLink panel="domains" open={next.id} className="">
                Go on with {next.name}
              </DeliveryLink>
            </Button>
          ) : undefined
        }
        takesFocus
      />
      <Card>
        <CardContent className="space-y-3 pt-5 text-sm">
          {test ? (
            <p>It was on the test connection, which makes nothing anywhere.</p>
          ) : setUpBy === null ? (
            <p className="max-w-[84ch]">Inlet had set up nothing for it. If somebody did at the provider, by hand or with the template, that is still there: delete it there if nothing else uses it.</p>
          ) : (
            <>
              {problem ? <Note>{problem}</Note> : <p>{setUpBy === 'hand' ? 'It was set up at the provider by hand. Inlet did not make it, so all of it is still there.' : remains.length > 0 ? 'Inlet could not end all of what it had set up for it at the provider.' : 'Inlet ended what it had set up for it at the provider.'}</p>}
              {remains.length > 0 ? (
                <div className="space-y-1">
                  <p>{problem ? 'This may still be there' : 'This is still there'}. Delete it if nothing else uses it:</p>
                  <Remains remains={remains} />
                </div>
              ) : null}
              {kept.length > 0 ? (
                <div className="space-y-1">
                  <p className="max-w-[84ch]">
                    {keptFor.length > 0
                      ? `The receiving domains of this connection share what follows, and ${new Intl.ListFormat('en').format(keptFor)} ${keptFor.length === 1 ? 'needs' : 'need'} it. Leave it there:`
                      : 'The receiving domains of the connection shared what follows, and none is left. Inlet does not delete it, since mail may wait in it. Delete it there if you will not receive through this connection again:'}
                  </p>
                  <Remains remains={kept} />
                </div>
              ) : null}
              {note ? <p className="max-w-[84ch]">{note}</p> : null}
            </>
          )}
          {mx ? (
            <div className="space-y-1">
              <p>When Inlet last looked, its MX record was in your DNS. It goes on sending its mail to the provider, so remove it where you created it:</p>
              <p className="break-all font-mono text-[12.5px]">
                {mx.name} MX {mx.priority} {mx.value}
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
