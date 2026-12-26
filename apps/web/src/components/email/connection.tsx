import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PauseIcon, PlayIcon, PlusIcon, RefreshCwIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { deliveryApi, WAITING_COUNTED, type Connection, type FollowedMessage, type ProviderForm, type Resource } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { CodeBlock } from '@/components/code-block';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { complete, Permissions, ProviderFields, settingsFrom, typedFrom, type Typed } from './connection-form';
import { ActProblem, ago, ConnectionState, CopyLine, DeliveryLink, DomainStateWords, EncryptionKeyMissing, Note, State, streamList, useDomains, useProviders, useSenders, useWritten } from './delivery-parts';
import { waitText } from './message-words';
import { Failed, Field, peopleKey, useAct, useEdits, usePeople, usePlace, ViewHeader } from './parts';
import { NextStep } from './setup-steps';

/** One connection (EM-200 to EM-206): what the last check found, its events, a message to try it, its settings, its end. */
export function ConnectionPage({ connectionId }: { connectionId: string }) {
  const { database, canEdit, isAdmin } = usePeople();
  const [deleted, setDeleted] = useState<Resource[] | null>(null);
  const connection = useQuery({ queryKey: peopleKey(database.id, 'connection', connectionId), queryFn: () => deliveryApi.connection(database.id, connectionId), enabled: canEdit && !deleted, refetchInterval: 30_000 });
  const forms = useProviders();
  if (!canEdit) return <EmptyState title="Connections are for those who send" description="A Creator or an Admin of this email database can see them." />;
  if (deleted) return <Deleted name={connection.data?.name ?? 'The connection'} remains={deleted} />;
  if (!connection.data && connection.error) return <><ViewHeader back="Connections" title="Connection" /><div className="mt-4"><Failed error={connection.error} retry={connection.refetch} /></div></>;
  if (!connection.data || forms.isLoading) return <Skeleton className="h-64" />;
  const one = connection.data;
  const form = forms.data?.providers.find(({ provider }) => provider === one.provider);
  return (
    <div className="space-y-5" data-testid="connection-page">
      <ViewHeader back="Connections" title={one.name} meta={<>{form && form.name !== one.name ? <span>{form.name}</span> : null}<ConnectionState connection={one} /></>} actions={<Actions connection={one} />} />
      {one.test ? null : <NextStep connectionId={one.id} />}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-5">
          <Found connection={one} />
          {one.test ? null : <Events connection={one} form={form} canStore={forms.data?.canStoreCredentials ?? true} />}
          <Diagnostic connection={one} />
        </div>
        <div className="min-w-0 space-y-5">
          {one.test ? (
            <TestAddresses />
          ) : (
            <>
              <DomainsOf connection={one} />
              <SuppressionList connection={one} />
            </>
          )}
        </div>
      </div>
      {isAdmin && !one.test ? (
        <div className="settings space-y-5">
          {form ? <Settings key={one.id} connection={one} form={form} canStore={forms.data!.canStoreCredentials} /> : null}
          <DeleteConnection connection={one} onDeleted={setDeleted} />
        </div>
      ) : null}
    </div>
  );
}

/** EM-229, 7.2: a Creator pauses, only an Admin resumes. Requests are refused meanwhile, receipts included (EM-203), so it is asked about first. */
function Actions({ connection }: { connection: Connection }) {
  const { database, isAdmin } = usePeople();
  const written = useWritten();
  const [asking, setAsking] = useState(false);
  const act = useAct({
    mutationFn: (what: 'check' | 'pause' | 'resume') => deliveryApi.connectionAct(database.id, connection.id, what),
    onSuccess: async (answer, what) => {
      setAsking(false);
      await written('connection', answer);
      toast.success(what === 'check' ? 'Checked. What it found is on the page.' : what === 'pause' ? 'Paused. Nothing leaves through it any more.' : answer.state === 'ready' || answer.state === 'limited' ? 'Resumed. What waited leaves now.' : 'It still does not send. The page says why.');
    },
    // Of the pause, the dialog says it.
    onError: (error, what) => (what === 'pause' ? undefined : toast.error(error instanceof ApiError ? error.message : 'That did not complete. Try again.')),
  });
  const paused = connection.state === 'paused';
  return (
    <>
      {connection.test ? null : (
        <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate('check')}>
          <RefreshCwIcon />
          Check now
        </Button>
      )}
      {paused ? (
        isAdmin ? (
          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate('resume')}>
            <PlayIcon />
            Resume
          </Button>
        ) : (
          <span className="self-center text-[13px] text-muted-foreground">Only an Admin resumes it</span>
        )
      ) : (
        <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => (act.reset(), setAsking(true))}>
          <PauseIcon />
          Pause
        </Button>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Pause ${connection.name}?`}
        confirmLabel="Pause it"
        pendingLabel="Pausing"
        pending={act.isPending}
        onConfirm={() => act.mutate('pause')}
        description={
          <>
            {connection.streams.length > 0 ? (
              <>
                <p>
                  The {streamList(connection.streams)} messages leave through it. Those accepted already wait, and leave when it is resumed. <strong className="text-foreground">New requests are refused</strong> until then, with <code className="font-mono text-[12.5px]">connection_not_ready</code>: your backend has to
                  send them again.
                </p>
              </>
            ) : (
              <p>No stream uses it, so only tests and diagnostic messages stop.</p>
            )}
            {isAdmin ? null : <p className="text-foreground">Only an Admin can resume it.</p>}
          </>
        }
      >
        <ActProblem error={act.error} />
      </ConfirmDialog>
    </>
  );
}

const goTo = (card: string) => {
  const heading = document.getElementById(card);
  heading?.scrollIntoView({ block: 'start' });
  heading?.focus({ preventScroll: true });
};
/** Where on the page a reason is put right. A code that is not here has its way out in its sentence. */
const WAY_OUT: Record<string, { card: string; label: string }> = {
  ...Object.fromEntries(
    ['no_events', 'no_event_destination', 'queue_not_subscribed', 'queue_missing', 'events_incomplete', 'queue_region', 'configuration_set_missing', 'webhook_missing', 'webhook_address', 'webhook_disabled', 'webhook_events_missing', 'signing_secret_missing', 'signing_secret_wrong'].map((code) => [code, { card: 'events', label: 'Set up events' }]),
  ),
  ...Object.fromEntries(['credential_refused', 'credential_unreadable', 'no_identity', 'access_denied', 'sending_only', 'account_refused'].map((code) => [code, { card: 'settings', label: 'Replace the credential' }])),
  daily_quota_used: { card: 'settings', label: 'Change the limits' },
  monthly_quota_used: { card: 'settings', label: 'Change the limits' },
  no_verified_domain: { card: 'domains', label: 'See its domains' },
};

/** What the last check found, in sentences, and the figures of the account. */
function Found({ connection }: { connection: Connection }) {
  const { isAdmin } = usePeople();
  const { state, reasons, capabilities, pausedBy, pausedUntil, waiting } = connection;
  // EM-203: while nobody can say when it goes on, what is asked for is refused. What was accepted before waits.
  const refuses = state === 'failing' || (state === 'paused' && pausedUntil === null);
  const held = (
    <p>
      {waiting === 0 ? 'No message waits for it.' : `${messagesWaiting(waiting)} accepted before ${waiting === 1 ? 'waits' : 'wait'}, and ${waiting === 1 ? 'leaves' : 'leave in their order'} when it sends again.`}{' '}
      {refuses ? (
        <>
          New requests are refused meanwhile, with <code className="font-mono text-[12.5px]">connection_not_ready</code>, so your backend has to send them again.
        </>
      ) : (
        'New ones are accepted, and wait too.'
      )}
    </p>
  );
  const daily = capabilities.daily.messages;
  const seen = new Set<string>();
  return (
    <Card>
      <CardHeader>
        <CardTitle>What the last check found</CardTitle>
        <CardDescription>
          {connection.test ? 'Nothing leaves this server through it.' : `Checked ${ago(connection.lastCheckAt)}, and every 15 minutes by itself.`} {connection.streams.length > 0 ? `It carries the ${streamList(connection.streams)} messages.` : 'No stream uses it yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div role="status" className="space-y-3">
          {state === 'paused' ? (
            <Note>
              <p className="font-medium">Nothing leaves through it.</p>
              <p>
                {pausedBy === 'person'
                  ? 'Your team paused it. It stays so until an Admin resumes it.'
                  : pausedUntil && new Date(pausedUntil) > new Date()
                    ? `It goes on by itself on ${formatDateTime(pausedUntil)}.`
                    : 'After each check one message is tried, and the others follow once the provider takes it. An Admin can also resume it at once.'}
              </p>
              {held}
            </Note>
          ) : null}
          {state === 'failing' ? (
            <Note tone="bad">
              <p className="font-medium">Nothing can leave through it.</p>
              {held}
            </Note>
          ) : null}
          {reasons.length === 0 ? (
            <p className="text-sm">{connection.test ? 'It works as a provider does, so you can try everything before you connect a real one.' : 'The credential works, news of your messages comes back, and nothing is missing.'}</p>
          ) : pausedBy === 'person' ? null : (
            <ul className="space-y-2.5">
              {reasons.map(({ code, message }) => {
                const way = isAdmin ? WAY_OUT[code] : undefined;
                const first = way !== undefined && !seen.has(way.card);
                if (way) seen.add(way.card);
                return (
                  <li key={code} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5">
                    <State tone={state === 'failing' ? 'bad' : code === 'account_shared' ? 'waiting' : 'warn'} className="max-w-[84ch] flex-1 basis-72 text-sm">
                      {message}
                    </State>
                    {first ? (
                      <Button variant="outline" size="sm" onClick={() => goTo(way.card)}>
                        {way.label}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {connection.test ? null : (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-t pt-4 text-sm md:grid-cols-4">
            <Fact name={capabilities.daily.window === 'rolling' ? 'Sent in 24 hours' : 'Sent today (UTC)'}>
              {connection.usageToday.toLocaleString()}
              {daily === null ? ', no daily limit known' : ` of ${daily.toLocaleString()}`}
            </Fact>
            <Fact name="At most">{capabilities.rate.messages === null ? 'As fast as it takes them' : `${pluralize(capabilities.rate.messages, 'message')} a second`}</Fact>
            <Fact name="Can carry">{connection.transactionalOnly.length > 0 ? 'Transactional messages only' : 'Every kind of message'}</Fact>
            <Fact name="Last news received">{ago(connection.lastEventAt, 'Never')}</Fact>
            {waiting > 0 && (state === 'ready' || state === 'limited') ? <Fact name="Waiting to leave">{messagesWaiting(waiting)}</Fact> : null}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
const messagesWaiting = (waiting: number) => (waiting > WAITING_COUNTED ? `More than ${pluralize(WAITING_COUNTED, 'message')}` : pluralize(waiting, 'message'));
function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[13px] text-muted-foreground">{name}</dt>
      <dd className="numeric break-words">{children}</dd>
    </div>
  );
}

const SIMULATED: [string, string][] = [
  ['delivered@test.inlet', 'Delivered. So is any address that is not in this list'],
  ['bounced@test.inlet', 'Refused for good, which suppresses the address'],
  ['soft@test.inlet', 'Refused for now, such as a full mailbox'],
  ['complained@test.inlet', 'Delivered, then reported as spam, which suppresses the address'],
  ['delayed@test.inlet', 'Late, then delivered'],
  ['failed@test.inlet', 'Taken by the provider, which then gives up'],
  ['unknown@test.inlet', 'No answer: nobody knows whether it left'],
];
/** EM-202. */
function TestAddresses() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Addresses that make something happen</CardTitle>
        <CardDescription>Write to one of them to see how Inlet shows it. For several of a kind, add a number: bounced+1@test.inlet, bounced+2@test.inlet.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="divide-y text-sm">
          {SIMULATED.map(([address, what]) => (
            <div key={address} className="grid grid-cols-1 gap-x-6 py-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
              <dt className="font-mono text-[12.5px] leading-5">{address}</dt>
              <dd className="text-muted-foreground">{what}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

// --- Events ----------------------------------------------------------------------

/** EM-283, EM-293: what will be made at the provider is named before anything is, and there is a way without the permission. */
function Events({ connection, form, canStore }: { connection: Connection; form: ProviderForm | undefined; canStore: boolean }) {
  const { database, isAdmin } = usePeople();
  const written = useWritten();
  const works = connection.capabilities.events.proof !== null;
  const [again, setAgain] = useState(false);
  const showing = isAdmin && (!works || again);
  const preview = useQuery({ queryKey: peopleKey(database.id, 'setup-events', connection.id), queryFn: () => deliveryApi.setUpEvents(database.id, connection.id, false), enabled: showing });
  const create = useAct({
    mutationFn: () => deliveryApi.setUpEvents(database.id, connection.id, true),
    onSuccess: async () => {
      setAgain(false);
      document.getElementById('events')?.focus({ preventScroll: true });
      await written('connection');
    },
  });
  const provider = form?.name ?? 'the provider';
  return (
    <Card>
      <CardHeader>
        <CardTitle id="events" tabIndex={-1} className="scroll-mt-20">
          News of your messages
        </CardTitle>
        <CardDescription>Deliveries, bounces and complaints come from {provider}. Inlet needs them to stop writing to addresses that refuse your mail and to people who report it.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div role="status" className="space-y-1.5 text-sm">
          {works ? (
            <State tone="good">{connection.lastEventAt ? `They arrive. The last one came ${ago(connection.lastEventAt)}.` : 'Everything is in place. Send a diagnostic message below to see the first one arrive.'}</State>
          ) : (
            <State tone="warn">They do not arrive yet, so only transactional messages can leave through this connection.</State>
          )}
          {connection.eventsRefused > 0 ? <p className="text-[13px] text-muted-foreground">{pluralize(connection.eventsRefused, 'event')} refused: nothing proved that they came from this account. If you replaced a secret at {provider}, set up events again.</p> : null}
          {connection.eventsUnmatched > 0 ? <p className="text-[13px] text-muted-foreground">{pluralize(connection.eventsUnmatched, 'event')} about messages Inlet did not send. That is normal when another application uses the same account.</p> : null}
        </div>
        {works && isAdmin ? (
          <Button variant="outline" size="sm" aria-expanded={again} onClick={() => setAgain(!again)}>
            {again ? 'Leave it as it is' : 'Set up again'}
          </Button>
        ) : null}
        {!isAdmin && !works ? <p className="text-[13px] text-muted-foreground">Only an Admin can set them up.</p> : null}
        {showing ? (
          <div className="space-y-4 border-t pt-4">
            {canStore ? null : <EncryptionKeyMissing what="the signing secret of the events" />}
            {preview.error ? <Failed error={preview.error} retry={preview.refetch} /> : null}
            {preview.data ? (
              <>
                <div className="space-y-2">
                  <p className="text-sm">
                    Inlet creates {preview.data.resources.length === 1 ? 'this' : 'these'} at {provider} and changes nothing else there. Doing it twice is harmless: it repairs what is missing.
                  </p>
                  <ul className="divide-y rounded-md border text-sm">
                    {preview.data.resources.map(({ kind, name }) => (
                      <li key={`${kind} ${name}`} className="grid grid-cols-1 gap-x-4 px-3 py-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
                        <span className="first-letter:uppercase">{kind}</span>
                        <code className="break-all font-mono text-[12.5px]">{name}</code>
                      </li>
                    ))}
                  </ul>
                </div>
                <Button disabled={create.isPending} onClick={() => create.mutate()}>
                  {create.isPending ? 'Setting up' : `Create ${preview.data.resources.length === 1 ? 'it' : 'them'} at ${provider}`}
                </Button>
                <ActProblem error={create.error} secret="the signing secret of the events" />
                {create.error ? <p className="text-sm">{preview.data.template ? 'If the credential may not create them, use the template below.' : 'If the credential may not create it, do it by hand as described below.'}</p> : null}
              </>
            ) : preview.error ? null : (
              <Skeleton className="h-24" />
            )}
            {preview.data?.template ? (
              <details>
                <summary className="text-sm font-medium">Create them yourself, with a template</summary>
                <div className="space-y-3 pt-3 text-sm">
                  <ol className="list-decimal space-y-1 pl-5">
                    {(preview.data.templateSteps ?? []).map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                    <li>
                      Copy them into the{' '}
                      <button type="button" className="font-medium underline underline-offset-4" onClick={() => goTo('settings')}>
                        settings of this connection
                      </button>{' '}
                      and save.
                    </li>
                  </ol>
                  <CodeBlock code={preview.data.template} label="the template" className="[&_pre]:max-h-80 [&_pre]:overflow-y-auto" />
                </div>
              </details>
            ) : null}
            {connection.eventAddress && form?.eventAddressHelp ? (
              <details open={create.error !== null || undefined}>
                <summary className="text-sm font-medium">Do it yourself at {provider}</summary>
                <div className="space-y-3 pt-3 text-sm">
                  <p className="max-w-[84ch]">{form.eventAddressHelp}</p>
                  <CopyLine value={connection.eventAddress} label="the address for events" />
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

// --- The diagnostic message ------------------------------------------------------------

const NEWS: Record<string, string> = { delivered: 'Delivered', delayed: 'Late', bounced: 'Refused', complained: 'Reported as spam', failed: 'Given up by the provider', suppressed: 'On the provider’s own list', opened: 'Opened', clicked: 'Clicked' };
const OVER = new Set(['delivered', 'bounced', 'failed', 'skipped', 'canceled', 'unknown']);

/** EM-205: does it leave, and does news come back? Followed as it happens. */
function Diagnostic({ connection }: { connection: Connection }) {
  const { database, members, userId } = usePeople();
  const senders = useSenders();
  const domains = useDomains();
  const [to, setTo] = useState(() => (members.some((member) => member.userId === userId) ? userId : (members[0]?.userId ?? '')));
  const [messageId, setMessageId] = useState<string | null>(null);
  const send = useAct({ mutationFn: () => deliveryApi.diagnose(database.id, connection.id, to), onSuccess: (answer) => setMessageId(answer.messageId) });
  const message = useQuery({
    queryKey: peopleKey(database.id, 'message', messageId),
    queryFn: () => deliveryApi.message(database.id, messageId!),
    enabled: messageId !== null,
    // Late news can still come, so it is asked for less often and not given up.
    refetchInterval: (query) => (query.state.data && OVER.has(query.state.data.state) && query.state.data.state !== 'unknown' ? false : query.state.dataUpdateCount < 60 ? 1_500 : 15_000),
  });
  // The first event also changes what the page says above.
  const heard = message.data?.events.some(({ type }) => type !== 'accepted') === true;
  const written = useWritten();
  useEffect(() => {
    if (heard) void written('connection');
  }, [heard]);
  const own = new Set((domains.data ?? []).filter(({ connectionId }) => connectionId === connection.id).map(({ name }) => name));
  const canWrite = connection.test || (senders.data ?? []).some(({ sample, fromAddress }) => !sample && own.has(fromAddress.split('@').at(-1)!.toLowerCase()));
  const stopped = connection.state === 'failing' || (connection.state === 'paused' && (connection.pausedUntil === null || new Date(connection.pausedUntil) <= new Date()));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Try it with a diagnostic message</CardTitle>
        <CardDescription>
          It answers two questions: does mail leave, and does news of it come back? It goes to somebody of your team{connection.test ? ', and here it is only simulated' : ''}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {senders.data && domains.data && !canWrite ? (
          <Note tone="plain">
            It needs a sender on a domain of this connection.{' '}
            {own.size === 0 ? (
              'Add the domain first.'
            ) : (
              <DeliveryLink panel="domains" open="new-sender">
                Create one
              </DeliveryLink>
            )}
          </Note>
        ) : (
          <form
            className="flex max-w-2xl flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              setMessageId(null);
              send.mutate();
            }}
          >
            <Field label="To" className="flex-1 basis-60">
              {(id) => (
                <select id={id} className="select-native w-full" value={to} onChange={(event) => setTo(event.target.value)}>
                  {members.map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.displayName} &lt;{member.email}&gt;
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Button type="submit" variant="outline" disabled={send.isPending || stopped || to === ''}>
              Send it
            </Button>
          </form>
        )}
        {stopped ? <p className="text-[13px] text-muted-foreground">The connection does not send now, so there is nothing to try.</p> : null}
        <ActProblem error={send.error} />
        {message.error ? <Failed error={message.error} retry={message.refetch} /> : null}
        {messageId ? <Followed message={message.data} hears={connection.capabilities.events.proof !== null} /> : null}
      </CardContent>
    </Card>
  );
}

function Followed({ message, hears }: { message: FollowedMessage | undefined; hears: boolean }) {
  const [since] = useState(Date.now);
  const event = message?.events.find(({ type }) => type !== 'accepted' && type !== 'informational');
  // One the provider refused as it was handed over is an event too, and never left.
  const gone = message !== undefined && (message.acceptedAt !== null || (event !== undefined && event.type !== 'failed'));
  const news = gone ? event : undefined;
  const refused = message !== undefined && !gone && OVER.has(message.state);
  const bad = news && news.type !== 'delivered' && news.type !== 'opened' && news.type !== 'clicked';
  const slow = gone && !news && Date.now() - since > 60_000;
  return (
    <ol role="status" className="max-w-3xl divide-y rounded-md border text-sm" data-testid="diagnostic">
      <li className="px-3 py-2.5">
        <State tone={gone ? 'good' : refused ? 'bad' : 'waiting'}>
          <span className="font-medium">Does it leave? </span>
          {gone
            ? `Yes. The provider took it${message.acceptedAt ? ` at ${new Date(message.acceptedAt).toLocaleTimeString()}` : ''}.`
            : refused
              ? message.state === 'unknown'
                ? 'Nobody knows. The provider did not answer, so it may have left.'
                : `No. ${message.diagnostic ?? 'It was not sent.'}`
              : message?.waitingFor && message.waitingFor.reason !== 'turn'
                ? `Not yet: ${waitText(message.waitingFor)}.${message.diagnostic ? ` The provider said: ${message.diagnostic}` : ''}`
                : 'On its way to the provider.'}
        </State>
      </li>
      <li className="px-3 py-2.5">
        <State tone={news ? (bad ? 'warn' : 'good') : slow || (gone && !hears) ? 'warn' : 'waiting'}>
          <span className="font-medium">Does news come back? </span>
          {news
            ? `Yes. ${NEWS[news.type] ?? news.type}, at ${new Date(news.occurredAt).toLocaleTimeString()}.${news.diagnostic ? ` The provider said: ${news.diagnostic}` : ''}`
            : refused
              ? 'There is nothing to report on.'
              : gone && !hears
                ? 'Not on this connection yet. Set up events above, then send another.'
                : slow
                  ? 'Nothing after a minute. A slow mailbox can take longer. If it lasts, check the connection and set up events again.'
                  : gone
                    ? 'Waiting for the first event, which usually takes a few seconds.'
                    : 'Asked once it has left.'}
        </State>
      </li>
    </ol>
  );
}

// --- What belongs to it ---------------------------------------------------------------------

function DomainsOf({ connection }: { connection: Connection }) {
  const { to } = usePlace();
  const domains = useDomains();
  const own = (domains.data ?? []).filter(({ connectionId }) => connectionId === connection.id);
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle id="domains" tabIndex={-1} className="scroll-mt-20">
            Domains
          </CardTitle>
          <CardDescription>What it may send from. Each connection verifies its own.</CardDescription>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to={to({ panel: 'domains', open: 'new-domain', on: connection.id })}>
            <PlusIcon />
            Add a domain
          </Link>
        </Button>
      </CardHeader>
      {domains.error ? (
        <CardContent>
          <Failed error={domains.error} retry={domains.refetch} />
        </CardContent>
      ) : own.length > 0 ? (
        <ul className="divide-y border-t text-sm">
          {own.map((domain) => (
            <li key={domain.id} className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-5 py-3">
              <Link className="min-w-0 break-all font-medium underline-offset-4 hover:underline" to={to({ panel: 'domains', open: domain.id })}>
                {domain.name}
              </Link>
              <DomainStateWords domain={domain} />
            </li>
          ))}
        </ul>
      ) : (
        <CardContent>
          <p className="text-sm text-muted-foreground">{domains.isLoading ? 'Loading' : 'None yet.'}</p>
        </CardContent>
      )}
    </Card>
  );
}

/** EM-236. */
function SuppressionList({ connection }: { connection: Connection }) {
  const { database } = usePeople();
  const list = connection.suppressionList;
  const written = useWritten();
  const read = useAct({
    mutationFn: () => deliveryApi.readSuppressions(database.id, connection.id),
    onSuccess: async () => {
      await written('connection');
      toast.success('The provider’s list is being read, within half a minute.');
    },
  });
  if (!list) return null;
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>The provider’s own suppression list</CardTitle>
          <CardDescription>
            The provider remembers who bounced or complained, whatever sent the message. Inlet reads that list every day and stops writing to those people too, under People, Suppressions.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" disabled={read.isPending} onClick={() => read.mutate()}>
          Read it again
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        <div role="status" className="text-sm">
          {list.problem ? <State tone="warn">{list.problem}</State> : list.readAt ? <State tone="good">Read {ago(list.readAt)}.</State> : <State tone="waiting">It is being read for the first time.</State>}
        </div>
        <ActProblem error={read.error} />
      </CardContent>
    </Card>
  );
}

// --- Settings and end -------------------------------------------------------------------------

/** EM-206: a credential is replaced and never shown. Everything else is edited as it is. */
function Settings({ connection, form, canStore }: { connection: Connection; form: ProviderForm; canStore: boolean }) {
  const { database } = usePeople();
  const written = useWritten();
  const secrets = form.fields.filter(({ store }) => store !== 'settings');
  const plain = form.fields.filter(({ store }) => store === 'settings');
  const [replacing, setReplacing] = useState(false);
  const fields = replacing ? form.fields : plain;
  // What this person wrote, over what is stored: setting up events, or a colleague, may change the rest meanwhile.
  const stored = typedFrom(form.fields, connection.settings);
  const { draft: typed, edit, reset } = useEdits<Typed>(stored);
  const naming = useEdits({ name: connection.name });
  const { name } = naming.draft;
  const changed = settingsFrom(fields, typed, stored);
  const dirty = Object.keys(changed).length > 0 || name.trim() !== connection.name;
  const save = useAct({
    mutationFn: () => deliveryApi.changeConnection(database.id, connection.id, { ...(name.trim() === connection.name ? {} : { name: name.trim() }), ...(Object.keys(changed).length > 0 ? { settings: changed } : {}) }),
    onSuccess: async (answer) => {
      setReplacing(false);
      const read = written('connection', answer);
      reset();
      naming.reset();
      await read;
      toast.success(answer.state === 'failing' ? 'Saved, and it does not work yet. The page says why.' : 'Saved and checked.');
    },
  });
  const credential = secrets.filter(({ store }) => store === 'credential');
  const given = credential.some(({ name: field }) => String(typed[field] ?? '').trim() !== '');
  return (
    <Card>
      <CardHeader>
        <CardTitle id="settings" tabIndex={-1} className="scroll-mt-20">
          Settings and credential
        </CardTitle>
        <CardDescription>Its messages and their history stay whatever you change. The connection is checked again when you save.</CardDescription>
      </CardHeader>
      <CardContent>
        <AskBeforeLeaving when={dirty} lost="What you changed in the settings of this connection is not saved." />
        <form
          className="max-w-3xl space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Name">{(id) => <Input id={id} maxLength={120} value={name} onChange={(event) => naming.edit({ name: event.target.value })} />}</Field>
          <div className="rounded-md border px-3 py-2.5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p>
                {connection.credentialHint ? (
                  <>
                    Credential ending in <code className="font-mono text-[12.5px]">{connection.credentialHint}</code>
                  </>
                ) : (
                  'No credential is stored'
                )}
                {connection.signingSecretHint ? (
                  <>
                    , signing secret ending in <code className="font-mono text-[12.5px]">{connection.signingSecretHint}</code>
                  </>
                ) : null}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={replacing}
                onClick={() => {
                  if (replacing) edit(Object.fromEntries(secrets.map(({ name: field }) => [field, ''])));
                  setReplacing(!replacing);
                }}
              >
                {replacing ? 'Keep it' : 'Replace'}
              </Button>
            </div>
            <p className="text-[13px] text-muted-foreground">They cannot be read again, by you or by anybody.</p>
          </div>
          {replacing && !canStore ? <EncryptionKeyMissing what="a provider’s credential" /> : null}
          <ProviderFields fields={fields.map((field) => (field.store === 'credential' && !given ? { ...field, required: false } : field))} typed={typed} error={save.error} onChange={edit} />
          <ActProblem error={save.error} secret="a provider’s credential" />
          <Button type="submit" disabled={!dirty || save.isPending || name.trim() === '' || (given && !complete(credential, typed)) || !complete(plain, typed)}>
            {save.isPending ? 'Saving and checking' : 'Save'}
          </Button>
        </form>
        <details className="mt-5">
          <summary className="text-sm font-medium">What the credential must be allowed to do</summary>
          <div className="pt-3">
            <Permissions form={form} />
          </div>
        </details>
      </CardContent>
    </Card>
  );
}

const Remains = ({ remains }: { remains: Resource[] }) => (
  <ul className="list-disc space-y-0.5 pl-5">
    {remains.map(({ kind, name }) => (
      <li key={`${kind} ${name}`} className="break-all">
        {kind} {name}
      </li>
    ))}
  </ul>
);

/** EM-206, EM-006: refused while something needs it, and said beforehand what stays at the provider. */
function DeleteConnection({ connection, onDeleted }: { connection: Connection; onDeleted: (remains: Resource[]) => void }) {
  const { database } = usePeople();
  const written = useWritten();
  const [open, setOpen] = useState(false);
  const [lose, setLose] = useState(false);
  const impact = useQuery({ queryKey: ['email-deletion-impact', database.id], queryFn: () => api.emailDeletionImpact(database.id), enabled: open });
  const remains = (impact.data?.remainsAtProvider ?? []).filter((item) => item.connectionId === connection.id);
  const remove = useAct({
    mutationFn: () => deliveryApi.deleteConnection(database.id, connection.id, lose),
    onSuccess: async (answer) => {
      onDeleted(answer.remainsAtProvider);
      await written('connection-deleted');
    },
  });
  // The refusal says how many: "3 messages".
  const waiting = remove.error instanceof ApiError ? remove.error.details.find(({ path }) => path === 'acceptLosingEvents')?.message : undefined;
  const used = connection.streams.length > 0;
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this connection</CardTitle>
        <CardDescription>
          {used ? `The ${streamList(connection.streams)} messages leave through it. Give them another connection first.` : 'Its credential is erased here, and its domains are forgotten. Nothing is deleted at the provider.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" disabled={used} onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => (remove.reset(), setLose(false), setOpen(next))}
          title={`Delete ${connection.name}?`}
          pending={remove.isPending}
          blocked={waiting !== undefined && !lose}
          onConfirm={() => remove.mutate()}
          description={
            <>
              <p>Its credential and its domains are deleted here, with their warm-up plans. Messages already sent stay in the log. Senders on those domains stay too, and can send again once the domain is verified on another connection.</p>
              {remains.length > 0 ? (
                <div className="space-y-1">
                  <p>These stay at the provider, for you to remove there if nothing else uses them:</p>
                  <Remains remains={remains} />
                </div>
              ) : null}
            </>
          }
        >
          {waiting ? (
            <div className="space-y-2.5">
              <p role="alert" className="text-sm text-destructive">
                It was not deleted: {waiting} sent through it in the last seven days {/^1 /.test(waiting) ? 'waits' : 'wait'} for news. Without the connection, their bounces and complaints are never known here, and Inlet may write to those people again.
              </p>
              <div className="flex items-start gap-2.5">
                <Checkbox id="lose-events" className="mt-0.5" checked={lose} onCheckedChange={(checked) => setLose(checked === true)} />
                <Label htmlFor="lose-events" className="font-normal leading-snug">
                  I accept to lose that news. Delete it all the same.
                </Label>
              </div>
            </div>
          ) : (
            <ActProblem error={remove.error} />
          )}
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}

function Deleted({ name, remains }: { name: string; remains: Resource[] }) {
  return (
    <div className="space-y-4">
      <ViewHeader back="Connections" title={`${name} is deleted`} takesFocus />
      {remains.length > 0 ? (
        <Card>
          <CardContent className="space-y-2 pt-5 text-sm">
            <p>These are still at the provider. Remove them there if nothing else uses them:</p>
            <Remains remains={remains} />
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing of it remains at the provider.</p>
      )}
    </div>
  );
}
