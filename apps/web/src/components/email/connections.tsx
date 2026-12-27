import { useState } from 'react';
import { Link } from 'react-router';
import { PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { deliveryApi, STREAMS, type Connection, type ProviderForm, type Sender, type Stream, type StreamAssignment } from '@/lib/email-delivery';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { complete, Permissions, ProviderFields, settingsFrom, typedFrom, type Typed } from './connection-form';
import { ActProblem, ConnectionState, DeliveryLink, EncryptionKeyMissing, Note, STREAM_WORDS, useConnections, useDomains, useProviders, useSenders, useStreams, useWritten } from './delivery-parts';
import { Failed, Field, useAct, usePeople, usePlace, ViewHeader } from './parts';
import { SetupSteps } from './setup-steps';

const CONNECTIONS_MAX = 5;

/** EM-200 to EM-203: the accounts mail leaves through, and what leaves through each. */
export function ConnectionsPanel() {
  const { canEdit, isAdmin } = usePeople();
  const { to } = usePlace();
  const connections = useConnections();
  const forms = useProviders();
  if (!canEdit) return <EmptyState title="Connections are for those who send" description="A connection is an account at a mail provider. A Creator or an Admin of this email database can see them. The state of your domains and of your reputation is open to you." />;
  if (!connections.data && connections.error) return <Failed error={connections.error} retry={connections.refetch} />;
  if (!connections.data) return <Skeleton className="h-64" />;
  const named = (provider: string) => forms.data?.providers.find((form) => form.provider === provider)?.name;
  const real = connections.data.filter(({ test }) => !test).length;
  return (
    <div className="space-y-5">
      <SetupSteps />
      <Streams connections={connections.data} />
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Connections</CardTitle>
            <CardDescription>Each is an account at a mail provider. A message never moves to another connection by itself, even when its own does not work.</CardDescription>
          </div>
          {isAdmin ? (
            real < CONNECTIONS_MAX ? (
              <Button size="sm" asChild>
                <Link to={to({ open: 'new-connection' })}>
                  <PlusIcon />
                  Connect a provider
                </Link>
              </Button>
            ) : (
              <p className="text-[13px] text-muted-foreground">Five at most. Delete one to add another.</p>
            )
          ) : (
            <p className="text-[13px] text-muted-foreground">Only an Admin adds or changes one.</p>
          )}
        </CardHeader>
        <ul className="divide-y border-t">
          {connections.data.map((one) => (
            <li key={one.id} data-testid="connection-row" className="grid grid-cols-1 gap-x-6 gap-y-1.5 px-5 py-3.5 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto]">
              <div className="min-w-0">
                <Link className="break-words text-sm font-medium underline-offset-4 hover:underline" to={to({ open: one.id })}>
                  {one.name}
                </Link>
                {!one.test && named(one.provider) && named(one.provider) !== one.name ? <p className="text-[13px] text-muted-foreground">{named(one.provider)}</p> : null}
              </div>
              <div className="min-w-0 space-y-0.5 text-sm">
                <ConnectionState connection={one} />
                {one.reasons[0] ? <p className="line-clamp-2 max-w-[84ch] text-[13px] text-muted-foreground">{one.reasons[0].message}</p> : null}
              </div>
              <div className="flex flex-wrap items-start gap-1.5 md:justify-end">
                {one.streams.length === 0 ? <span className="text-[13px] text-muted-foreground">Nothing leaves through it</span> : one.streams.map((stream) => <Badge key={stream}>{STREAM_WORDS[stream].name}</Badge>)}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

// --- Streams ---------------------------------------------------------------------

/** EM-201: which connection and which sender each kind of message uses. */
function Streams({ connections }: { connections: Connection[] }) {
  const { isAdmin } = usePeople();
  const streams = useStreams();
  const senders = useSenders();
  const domains = useDomains();
  // In the address, so that the first steps lead to the choice itself.
  const { open: over, params, go } = usePlace();
  const changing = isAdmin ? STREAMS.find((stream) => over === `stream-${stream}`) : undefined;
  if ((!streams.data && streams.error) || (!senders.data && senders.error)) return <Failed error={streams.error ?? senders.error} retry={() => Promise.all([streams.refetch(), senders.refetch()])} />;
  if (!streams.data || !senders.data) return <Skeleton className="h-48" />;
  const connection = (id: string) => connections.find((one) => one.id === id);
  const sender = (id: string) => senders.data.find((one) => one.id === id);
  const of = (stream: Stream) => streams.data.find((one) => one.stream === stream);
  const together = sharedReputation(of('marketing'), of('transactional'), connection, sender, (name) => domains.data?.find((one) => one.name === name)?.dns?.zone ?? name);
  const open = changing && of(changing);
  return (
    <Card>
      <CardHeader>
        <CardTitle>What leaves through what</CardTitle>
        <CardDescription>There are three kinds of messages, called streams. Each has one connection and a default sender.</CardDescription>
      </CardHeader>
      <ul className="divide-y border-t">
        {STREAMS.map((stream) => {
          const [via, from] = [connection(of(stream)?.connectionId ?? ''), sender(of(stream)?.defaultSenderId ?? '')];
          return (
            <li key={stream} data-testid="stream-row" className="grid grid-cols-1 items-start gap-x-6 gap-y-1.5 px-5 py-3.5 sm:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_minmax(0,13rem)_minmax(0,20rem)_auto]">
              <div className="min-w-0">
                <p className="text-sm font-medium">{STREAM_WORDS[stream].name}</p>
                <p className="text-[13px] text-muted-foreground">{STREAM_WORDS[stream].what}</p>
              </div>
              <div className="min-w-0 text-sm max-lg:col-start-1">
                <span className="text-[13px] text-muted-foreground lg:sr-only">Through </span>
                <span className="break-words">{via?.name ?? 'Unknown'}</span>
                {via?.test ? <span className="block text-[13px] text-muted-foreground">Delivers nothing</span> : null}
              </div>
              <div className="min-w-0 text-sm max-lg:col-start-1">
                <span className="text-[13px] text-muted-foreground lg:sr-only">From </span>
                <span className="break-words">{from ? `${from.fromName} <${from.fromAddress}>` : 'Unknown'}</span>
              </div>
              {isAdmin ? (
                <Button id={`change-${stream}`} variant="outline" size="sm" className="justify-self-start sm:max-lg:col-start-2 sm:max-lg:row-start-1" aria-label={`Change what ${STREAM_WORDS[stream].name.toLowerCase()} messages use`} onClick={() => go({ open: `stream-${stream}` })}>
                  Change
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {together ? (
        <div className="border-t p-5">
          <Note>{together}</Note>
        </div>
      ) : null}
      {open ? <AssignDialog key={open.stream} assignment={open} connections={connections} senders={senders.data} on={params.get('on')} onClose={() => (go({ open: null, on: null }, { replace: true }), window.requestAnimationFrame(() => document.getElementById(`change-${open.stream}`)?.focus()))} /> : null}
    </Card>
  );
}

/** EM-201's recommendation, while it is not followed. */
function sharedReputation(marketing: StreamAssignment | undefined, transactional: StreamAssignment | undefined, connection: (id: string) => Connection | undefined, sender: (id: string) => Sender | undefined, zoneOf: (domain: string) => string): string | null {
  if (!marketing || !transactional || marketing.connectionId !== transactional.connectionId) return null;
  const via = connection(marketing.connectionId);
  const domain = (one: StreamAssignment) => sender(one.defaultSenderId)?.fromAddress.split('@').at(-1)?.toLowerCase();
  const same = domain(marketing);
  if (!via || via.test || !same || same !== domain(transactional)) return null;
  // Beside the one in use, and not under it.
  const another = [`news.${zoneOf(same)}`, `letters.${zoneOf(same)}`].find((name) => name !== same);
  return `Marketing leaves through ${via.name}, from the same domain as your receipts. People complain about marketing, and then receipts reach fewer inboxes too. Give marketing a connection of its own, or at least another domain, such as ${another}.`;
}

/** `on`: the connection the first steps are about, chosen beforehand. */
function AssignDialog({ assignment, connections, senders, on, onClose }: { assignment: StreamAssignment; connections: Connection[]; senders: Sender[]; on: string | null; onClose: () => void }) {
  const { database } = usePeople();
  const written = useWritten();
  const domains = useDomains();
  const { stream } = assignment;
  const { name } = STREAM_WORDS[stream];
  const own = senders.filter(({ sample }) => !sample);
  const [connectionId, setConnectionId] = useState(() => connections.find(({ id }) => id === on)?.id ?? assignment.connectionId);
  const [picked, setSenderId] = useState(assignment.defaultSenderId);
  const via = connections.find(({ id }) => id === connectionId);
  const current = connections.find(({ id }) => id === assignment.connectionId);
  // The sample sender serves the test connection only: in its place, one of the team's whose domain is verified there.
  const offered = via?.test ? senders : own;
  const verifiedThere = (one: Sender) => (domains.data ?? []).some((domain) => domain.connectionId === connectionId && domain.state === 'verified' && one.fromAddress.toLowerCase().endsWith(`@${domain.name}`));
  const senderId = offered.some(({ id }) => id === picked) ? picked : ((offered.find(verifiedThere) ?? offered[0])?.id ?? '');
  const assign = useAct({
    mutationFn: (only: 'both' | 'sender') =>
      deliveryApi.assignStream(database.id, stream, { ...(only === 'both' && connectionId !== assignment.connectionId ? { connectionId } : {}), ...(senderId !== assignment.defaultSenderId ? { defaultSenderId: senderId } : {}) }),
    onSuccess: async (_, only) => {
      await written('streams');
      toast.success(only === 'both' ? `${name} messages: saved.` : `${name} messages have another default sender.`);
      onClose();
    },
  });
  const obstacles = stream === 'transactional' || via?.test ? [] : (via?.transactionalOnly ?? []);
  // Published templates keep the sender they were published with: they are published again in between.
  const templates = assign.error instanceof ApiError && assign.error.code === 'domain_not_verified' && assign.error.details.some(({ message }) => message.includes('template'));
  const same = connectionId === assignment.connectionId && senderId === assignment.defaultSenderId;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{name} messages</DialogTitle>
          <DialogDescription>{STREAM_WORDS[stream].what} The change applies to messages that have not left yet.</DialogDescription>
        </DialogHeader>
        <form
          id="assign-stream"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            assign.mutate('both');
          }}
        >
          <Field label="Connection">
            {(id) => (
              <select id={id} className="select-native w-full" value={connectionId} onChange={(event) => (assign.reset(), setConnectionId(event.target.value))}>
                {connections.map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.name}
                    {one.test ? ', delivers nothing' : ''}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            label="Default sender"
            hint={
              own.length > 0 ? (
                'For messages that name no other.'
              ) : (
                <>
                  You have no sender of your own yet.{' '}
                  <DeliveryLink panel="domains" open="new-sender">
                    Create one
                  </DeliveryLink>
                  , then come back.
                </>
              )
            }
          >
            {(id, hint) => (
              <select id={id} className="select-native w-full" aria-describedby={hint} value={senderId} onChange={(event) => (assign.reset(), setSenderId(event.target.value))}>
                {offered.length === 0 ? <option value="">None yet</option> : null}
                {offered.map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.fromName} &lt;{one.fromAddress}&gt;{one.sample ? ', for tests' : ''}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {via?.test && current && !current.test ? <Note>The test connection delivers nothing. From now on these messages are accepted and reach nobody, those that wait now included.</Note> : null}
          {obstacles.length > 0 ? (
            <Note>
              <p>
                {via!.name} cannot carry {name.toLowerCase()} messages yet:
              </p>
              {obstacles.map(({ code, message }) => (
                <p key={code}>{message}</p>
              ))}
            </Note>
          ) : null}
          <ActProblem error={assign.error} />
          {templates ? (
            <Note
              tone="plain"
              action={
                senderId === assignment.defaultSenderId ? undefined : (
                  <Button type="button" variant="outline" size="sm" disabled={assign.isPending} onClick={() => assign.mutate('sender')}>
                    Change the sender only
                  </Button>
                )
              }
            >
              A published template keeps the sender it was published with. Change the default sender first, publish those templates again, then come back and change the connection.
            </Note>
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="assign-stream" disabled={same || senderId === '' || obstacles.length > 0 || assign.isPending}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// --- Adding one -----------------------------------------------------------------------

export function NewConnection() {
  const { isAdmin } = usePeople();
  const forms = useProviders();
  const [provider, setProvider] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const form = forms.data?.providers.find((one) => one.provider === provider);
  return (
    <div className="space-y-5">
      <ViewHeader back="Connections" title="Connect a mail provider" />
      {!isAdmin ? (
        <EmptyState title="An Admin connects a provider" description="The credential of a mail account goes with it. Ask an Admin of this email database, and send them this page." />
      ) : forms.error ? (
        <Failed error={forms.error} retry={forms.refetch} />
      ) : !forms.data ? (
        <Skeleton className="h-64" />
      ) : (
        <>
          <AskBeforeLeaving when={dirty} lost="What you pasted is not saved." />
          {forms.data.canStoreCredentials ? null : <EncryptionKeyMissing what="a provider’s credential" />}
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Which provider do you have an account at?</legend>
            <RadioGroup className="grid-cols-1 sm:grid-cols-2 xl:max-w-4xl" value={provider ?? ''} onValueChange={(next) => (setProvider(next), setDirty(false))}>
              {forms.data.providers.map((one) => (
                <Label key={one.provider} htmlFor={`provider-${one.provider}`} className={cn('flex items-start gap-3 rounded-lg border bg-card p-4 font-normal leading-snug shadow-xs', provider === one.provider && 'border-foreground')}>
                  <RadioGroupItem id={`provider-${one.provider}`} value={one.provider} className="mt-0.5" aria-label={one.name} />
                  <span className="space-y-1">
                    <span className="block text-sm font-medium">{one.name}</span>
                    <span className="block text-[13px] text-muted-foreground">{one.notes[0]}</span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          </fieldset>
          {form ? <ConnectForm key={form.provider} form={form} canStore={forms.data.canStoreCredentials} onDirty={setDirty} /> : null}
        </>
      )}
    </div>
  );
}

function ConnectForm({ form, canStore, onDirty }: { form: ProviderForm; canStore: boolean; onDirty: (dirty: boolean) => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const written = useWritten();
  const { data: others = [] } = useConnections();
  // Two accounts at one provider are common, and are told apart by their names.
  const [named, setName] = useState<string | null>(null);
  const name = named ?? (others.some((one) => one.name === form.name) ? `${form.name} ${others.filter(({ provider }) => provider === form.provider).length + 1}` : form.name);
  const [empty] = useState(() => typedFrom(form.fields));
  const [typed, setTyped] = useState<Typed>(empty);
  const add = useAct({
    mutationFn: () => deliveryApi.addConnection(database.id, { name: name.trim(), provider: form.provider, settings: settingsFrom(form.fields, typed, empty) }),
    onSuccess: async (connection) => {
      onDirty(false);
      await written('connection', connection);
      go({ open: connection.id }, { replace: true, settled: true });
    },
  });
  // Without a key, only a connection that stores no secret can be made.
  const refused = !canStore && form.fields.some(({ store, name: field }) => store !== 'settings' && String(typed[field] ?? '').trim() !== '');
  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>1. Get a credential at {form.name}</CardTitle>
          <CardDescription>It lets Inlet send through your account. If you have one already, compare what it may do with what is below.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Permissions form={form} />
          {form.notes.length > 1 ? (
            <div className="space-y-1.5">
              <h4 className="text-sm font-medium">Good to know</h4>
              <ul className="list-disc space-y-1 pl-4 text-[13px] text-muted-foreground">
                {form.notes.slice(1).map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>2. Connect with it</CardTitle>
          <CardDescription>Inlet checks it at once and tells you what the account may do. Nothing is sent.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="max-w-3xl space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              add.mutate();
            }}
          >
            <Field label="Name" hint="How your team calls it.">
              {(id, hint) => <Input id={id} maxLength={120} aria-describedby={hint} value={name} onChange={(event) => (setName(event.target.value), onDirty(true))} />}
            </Field>
            <ProviderFields adding fields={form.fields} typed={typed} error={add.error} onChange={(patch) => (setTyped({ ...typed, ...patch }), onDirty(true))} />
            <ActProblem error={add.error} secret="a provider’s credential" lost="The answer did not arrive, so the connection may have been added all the same. Look under Connections before you try again." />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={add.isPending || refused || name.trim() === '' || !complete(form.fields, typed)}>
                {add.isPending ? 'Connecting and checking' : `Connect ${form.name}`}
              </Button>
              <span role="status" className="text-[13px] text-muted-foreground">
                {add.isPending ? `Asking ${form.name} what this account may do.` : refused ? 'The server needs its encryption key first.' : ''}
              </span>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

