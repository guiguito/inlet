import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { KeyRoundIcon, PauseIcon, PlayIcon, PlusIcon, SendIcon, TrashIcon, WebhookIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ALL_WEBHOOK_EVENTS, isWebhookAddress, WEBHOOK_LIMITS, type WebhookEventName } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { deliveryApi, STREAMS, type Stream, type Webhook, type WebhookDelivery, type WebhookInput } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { CodeBlock } from '@/components/code-block';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActProblem, ago, CopyLine, EncryptionKeyMissing, Note, State, STREAM_WORDS, useWritten } from './delivery-parts';
import { Choice, Failed, Field, Pager, peopleKey, useAct, useKept, useLists, usePages, usePeople, usePlace, useWayBack, ViewHeader } from './parts';

/** Outbound webhooks (EM-130 to EM-132, Foundations FD-034): the team's own programs, told what happens. Everything here is an Admin's. */

/** What differs between the types of database that have webhooks. */
export type WebhookKind = {
  api: Pick<typeof deliveryApi, 'webhooks' | 'createWebhook' | 'changeWebhook' | 'deleteWebhook' | 'rotateWebhook' | 'webhookAct' | 'testWebhook' | 'deliveries' | 'redeliver'>;
  /** Each event by its name, in the order it is offered. */
  events: Record<string, string>;
  /** Email's limits by list, kind of message and label. */
  filtered: boolean;
  words: { intro: string; leaving: string; notYours: string; where: string; which: string; /** A name for an endpoint, and the document that says how to check a request. */ example: string; checking: ReactNode };
};

const EMAIL: WebhookKind = {
  api: deliveryApi,
  get events() {
    return EVENT_WORDS;
  },
  filtered: true,
  words: {
    intro: 'Inlet tells a program of yours, such as a CRM or your own server, as soon as somebody subscribes or leaves, or a message bounces. Each request is signed, and tried again for a day when your program does not answer.',
    leaving: 'Contacts’ addresses leave with each request',
    notYours: 'Their log holds the addresses of your contacts, and the address of a program is often a secret in itself. An Admin of this email database can see them.',
    where: 'Requests carry the address and the user ID of the person each is about, because your program needs them to act. Send them only to a program that may hold them.',
    example: 'CRM',
    checking: (
      <>
        <span className="font-medium">docs/EMAIL.md</span>, “Telling your own programs”
      </>
    ),
    which: 'Imports and changes to many contacts cause the same events, one for each person. Tests, erasures and the deletion of a list cause none.',
  },
};
export const WebhookKindContext = createContext<WebhookKind>(EMAIL);

function useWebhooks() {
  const { database, isAdmin } = usePeople();
  const { api } = useContext(WebhookKindContext);
  return useQuery({ queryKey: peopleKey(database.id, 'webhooks'), queryFn: () => api.webhooks(database.id), enabled: isAdmin });
}

function NotYours() {
  const { words } = useContext(WebhookKindContext);
  return <EmptyState title="Webhooks are for Admins" description={words.notYours} />;
}

function WebhookState({ webhook }: { webhook: Webhook }) {
  if (webhook.state === 'disabled') return <State tone="bad">Disabled after three days of failures</State>;
  if (webhook.state === 'paused') return <State tone="paused">Paused</State>;
  if (webhook.state === 'failing') return <State tone="warn">Failing since {webhook.failingSince ? formatDateTime(webhook.failingSince) : 'a moment ago'}</State>;
  return <State tone="good">Active</State>;
}

export function WebhooksPanel() {
  const { isAdmin } = usePeople();
  const { to } = usePlace();
  const webhooks = useWebhooks();
  const { words } = useContext(WebhookKindContext);
  useWayBack();
  if (!isAdmin) return <NotYours />;
  if (!webhooks.data && webhooks.error) return <Failed error={webhooks.error} retry={webhooks.refetch} />;
  if (!webhooks.data) return <Skeleton className="h-48" />;
  const { webhooks: all, allowedOrigins, canStoreSecrets } = webhooks.data;
  const full = all.length >= WEBHOOK_LIMITS.endpoints;
  const add =
    allowedOrigins.length > 0 && canStoreSecrets && !full ? (
      <Button size="sm" asChild>
        <Link to={to({ open: 'new-webhook' })}>
          <PlusIcon />
          New webhook
        </Link>
      </Button>
    ) : undefined;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-[84ch] text-sm text-muted-foreground">
          {words.intro}
        </p>
        {all.length > 0 ? add : null}
      </div>
      {allowedOrigins.length === 0 ? (
        <Note>
          <p className="font-medium">This server allows no address to send to yet.</p>
          <p>
            {words.leaving}, so whoever runs the server decides where they may go. <strong>If that is you:</strong> list the origins of your programs in{' '}
            <code className="font-mono text-[12.5px]">INLET_WEBHOOK_ORIGINS</code>, separated by commas, and restart Inlet. For example:
          </p>
          <CopyLine label="the example" value="INLET_WEBHOOK_ORIGINS=https://hooks.example.com" />
          <p>
            <strong>If it is somebody else:</strong> send them the origin you need, which is the address of your program up to its first single slash.
          </p>
        </Note>
      ) : null}
      {canStoreSecrets ? null : <EncryptionKeyMissing what="the secret that signs each request" />}
      {full ? <p className="text-[13px] text-muted-foreground">Ten at most. Delete one to add another.</p> : null}
      {all.length === 0 ? (
        <EmptyState icon={<WebhookIcon />} title="No webhook" description="Add the address of a program that accepts a POST request with JSON." action={add} />
      ) : (
        <ul className="divide-y rounded-lg border bg-card text-sm shadow-xs">
          {all.map((one) => (
            <li key={one.id} data-testid="webhook-row" className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
              <div className="min-w-0">
                <Link className="break-words font-medium underline-offset-4 hover:underline" to={to({ open: one.id })}>
                  {one.name}
                </Link>
                <p className="break-all text-[13px] text-muted-foreground">{one.url}</p>
              </div>
              <div className="space-y-0.5">
                <WebhookState webhook={one} />
                <p className="text-[13px] text-muted-foreground">
                  {one.events.includes(ALL_WEBHOOK_EVENTS) ? 'Every event' : pluralize(one.events.length, 'event')}. {one.lastDeliveryAt ? `Last one taken ${ago(one.lastDeliveryAt)}.` : 'None taken yet.'}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// --- One webhook ------------------------------------------------------------------

/** `secret`: what the answer that made it, or rotated it, said of it once. */
export function WebhookPage({ webhookId, secret, onSecret }: { webhookId: string | null; secret: string | null; onSecret: (secret: string | null, webhookId: string) => void }) {
  const { isAdmin } = usePeople();
  const { go } = usePlace();
  const webhooks = useWebhooks();
  const [dirty, setDirty] = useState(false);
  const webhook = webhooks.data?.webhooks.find((one) => one.id === webhookId);
  const stored = () => onSecret(null, webhookId!);
  if (!isAdmin) return <NotYours />;
  return (
    <div className="space-y-5">
      <ViewHeader back="Webhooks" title={webhook?.name ?? (webhookId === null ? 'New webhook' : 'Webhook')} meta={webhook ? <><WebhookState webhook={webhook} /><span className="break-all">{webhook.url}</span></> : undefined} actions={webhook ? <Actions webhook={webhook} onSecret={(value) => onSecret(value, webhook.id)} /> : undefined} />
      {/* One question at a time: the router holds a single one. */}
      {secret !== null ? (
        <AskBeforeLeaving key="secret" when title="Have you stored the secret?" lost="It is not shown again. Without it your program cannot check that a request comes from Inlet, and you would have to rotate it." leave="I have stored it" stay="Go back to it" onLeave={stored} />
      ) : (
        <AskBeforeLeaving key="form" when={dirty} lost="What you wrote about this webhook is not saved." />
      )}
      {secret ? <Secret secret={secret} onStored={stored} /> : null}
      {!webhooks.data && webhooks.error ? (
        <Failed error={webhooks.error} retry={webhooks.refetch} />
      ) : !webhooks.data ? (
        <Skeleton className="h-64" />
      ) : webhook ? (
        <>
          {webhook.state === 'disabled' ? <Note>Your program did not answer for three days. Its events wait, for 30 days at most. Correct it, send a test, then resume.</Note> : null}
          {secret === null ? (
            <p className="text-[13px] text-muted-foreground">
              Its secret ends in <code className="font-mono text-xs">{webhook.secretHint}</code> and is not shown again. If nobody kept it, rotate it to have a new one.
            </p>
          ) : null}
          {webhook.state === 'paused' ? <Note tone="plain">Its events wait, for 30 days at most, and leave when you resume. A test and a delivery sent again leave all the same.</Note> : null}
          <Deliveries webhook={webhook} />
          <WebhookForm key={webhook.id} webhook={webhook} allowedOrigins={webhooks.data.allowedOrigins} onDirty={setDirty} />
          <DeleteWebhook webhook={webhook} onGone={stored} />
        </>
      ) : webhookId === null ? (
        <WebhookForm
          webhook={null}
          allowedOrigins={webhooks.data.allowedOrigins}
          onDirty={setDirty}
          onCreated={(answer) => {
            // Its own page: after a reload that loses the secret, what is there is the webhook, and not a form that would make a second.
            onSecret(answer.secret, answer.id);
            go({ open: answer.id }, { replace: true, settled: true });
          }}
        />
      ) : secret !== null || webhooks.isFetching ? (
        <Skeleton className="h-64" />
      ) : (
        <EmptyState title="That webhook does not exist" description="It may have been deleted." />
      )}
    </div>
  );
}

function Secret({ secret, onStored }: { secret: string; onStored: () => void }) {
  const { words } = useContext(WebhookKindContext);
  return (
    <Note
      action={
        <Button variant="outline" size="sm" onClick={onStored}>
          I have stored it
        </Button>
      }
    >
      <p className="font-medium">Copy the secret now. It is not shown again.</p>
      <p>Your program uses it to check that a request comes from Inlet and was not changed. Keep it where your program reads its other secrets.</p>
      <CopyLine label="the secret" value={secret} />
      <p className="text-[13px]">
        How to check a request, with a function to paste, is in {words.checking}.
      </p>
    </Note>
  );
}

function Actions({ webhook, onSecret }: { webhook: Webhook; onSecret: (secret: string) => void }) {
  const { database } = usePeople();
  const { api } = useContext(WebhookKindContext);
  const written = useWritten();
  const [rotating, setRotating] = useState(false);
  const act = useAct({
    mutationFn: (what: 'pause' | 'resume') => api.webhookAct(database.id, webhook.id, what),
    onSuccess: async (_, what) => {
      await written('webhooks');
      toast.success(what === 'pause' ? 'Paused. Its events wait.' : 'Resumed. What waited leaves, the oldest first.');
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'That did not complete. Try again.'),
  });
  const rotate = useAct({
    mutationFn: () => api.rotateWebhook(database.id, webhook.id),
    onSuccess: async (answer) => {
      setRotating(false);
      onSecret(answer.secret);
      await written('webhooks');
    },
  });
  const stopped = webhook.state === 'paused' || webhook.state === 'disabled';
  return (
    <>
      <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate(stopped ? 'resume' : 'pause')}>
        {stopped ? <PlayIcon /> : <PauseIcon />}
        {stopped ? 'Resume' : 'Pause'}
      </Button>
      <Button variant="outline" size="sm" onClick={() => setRotating(true)}>
        <KeyRoundIcon />
        Rotate the secret
      </Button>
      <ConfirmDialog
        open={rotating}
        onOpenChange={(open) => (rotate.reset(), setRotating(open))}
        title="Rotate the secret?"
        confirmLabel="Rotate"
        pendingLabel="Rotating"
        pending={rotate.isPending}
        onConfirm={() => rotate.mutate()}
        description={
          <>
            <p>You get a new secret, shown once. For 24 hours each request carries two signatures, one of each secret, so that you can change your program without missing one.</p>
            {webhook.previousSecretUntil && new Date(webhook.previousSecretUntil) > new Date() ? <p className="text-foreground">It was rotated already, and the secret before that one stops at once.</p> : null}
          </>
        }
      >
        <ActProblem error={rotate.error} secret="the new secret" />
      </ConfirmDialog>
    </>
  );
}

// --- What it is told ----------------------------------------------------------------

const EVENT_WORDS: Record<WebhookEventName, string> = {
  'contact.created': 'A contact is added',
  'contact.deleted': 'A contact is deleted',
  'subscription.pending': 'Somebody is asked to confirm',
  'subscription.confirmed': 'Somebody is subscribed',
  'subscription.ended': 'Somebody leaves a list',
  'contact.suppressed': 'An address must not be written to any more',
  'message.accepted': 'The provider takes a message',
  'message.delivered': 'A message is delivered',
  'message.bounced': 'A message is refused',
  'message.complained': 'A message is reported as spam',
  'message.clicked': 'Somebody who agreed to it clicks',
  'message.failed': 'A message is given up',
  'sending.finished': 'An issue or a campaign is over',
  'sending.paused': 'An issue or a campaign is paused',
  'sending.held': 'An issue or a campaign waits for somebody',
  'sending.failed': 'An issue or a campaign fails',
};

type Form = { name: string; url: string; all: boolean; events: string[]; listIds: string[]; streams: Stream[]; labels: string };
const formOf = (webhook: Webhook | null): Form => ({
  name: webhook?.name ?? '',
  url: webhook?.url ?? '',
  all: webhook ? webhook.events.includes(ALL_WEBHOOK_EVENTS) : false,
  events: webhook?.events.filter((event) => event !== ALL_WEBHOOK_EVENTS) ?? [],
  listIds: webhook?.filters?.listIds ?? [],
  streams: webhook?.filters?.streams ?? [],
  labels: webhook?.filters?.labels.join(', ') ?? '',
});
const inputOf = (form: Form, { events, filtered }: WebhookKind): WebhookInput => ({
  name: form.name.trim(),
  url: form.url.trim(),
  events: (form.all ? [ALL_WEBHOOK_EVENTS] : Object.keys(events).filter((event) => form.events.includes(event))) as WebhookInput['events'],
  ...(filtered ? { filters: { listIds: form.listIds, streams: form.streams, labels: [...new Set(form.labels.split(',').map((label) => label.trim()).filter(Boolean))] } } : {}),
});

function WebhookForm({ webhook, allowedOrigins, onDirty, onCreated }: { webhook: Webhook | null; allowedOrigins: string[]; onDirty: (dirty: boolean) => void; onCreated?: (answer: Webhook & { secret: string }) => void }) {
  const { database } = usePeople();
  const { api, events, filtered, words } = useContext(WebhookKindContext);
  const written = useWritten();
  const [before, setBefore] = useState(() => formOf(webhook));
  const [form, setForm] = useState(before);
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const kind = useContext(WebhookKindContext);
  const [was, is] = [inputOf(before, kind), inputOf(form, kind)];
  const change = Object.fromEntries(Object.entries(is).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(was[field as keyof WebhookInput]))) as Partial<WebhookInput>;
  const changed = Object.keys(change).length > 0;
  useEffect(() => onDirty(changed), [changed]);
  const save = useAct({
    mutationFn: async () => (webhook ? await api.changeWebhook(database.id, webhook.id, change) : await api.createWebhook(database.id, is)),
    onSuccess: async (answer) => {
      setBefore(formOf(answer));
      setForm(formOf(answer));
      // The secret first: a read that fails must not lose it.
      if ('secret' in answer) onCreated?.(answer as Webhook & { secret: string });
      await written('webhooks');
      toast.success(webhook ? 'Webhook saved.' : 'Webhook created.');
    },
  });
  const origin = URL.canParse(is.url) ? new URL(is.url).origin : null;
  const wrong = is.url === '' ? null : !isWebhookAddress(is.url) ? 'Give an address that begins with https://.' : allowedOrigins.includes(origin!) || is.url === webhook?.url ? null : `This server does not allow ${origin}. Whoever runs it lists it in INLET_WEBHOOK_ORIGINS first.`;
  const flip = <T extends string>(all: T[], one: T, on: boolean) => (on ? [...all, one] : all.filter((other) => other !== one));
  const check = (id: string, label: string, checked: boolean, onChange: (on: boolean) => void, code?: string) => (
    <div key={id} className="flex items-start gap-2.5">
      <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={(on) => onChange(on === true)} />
      <Label htmlFor={id} className="min-w-0 break-words font-normal leading-snug">
        {label}
        {code ? <span className="block font-mono text-xs text-muted-foreground">{code}</span> : null}
      </Label>
    </div>
  );
  return (
    <form
      className="settings space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <Card>
        <CardHeader>
          <CardTitle>Where</CardTitle>
          <CardDescription>{words.where}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Field label="Name" hint="How your team calls it.">
            {(id, hint) => <Input id={id} maxLength={120} placeholder={words.example} aria-describedby={hint} value={form.name} onChange={(event) => set({ name: event.target.value })} />}
          </Field>
          <Field label="Address" hint={wrong ? <span className="text-destructive">{wrong}</span> : `Allowed on this server: ${allowedOrigins.join(', ')}.${webhook ? ' What waits goes to the new address.' : ''}`}>
            {(id, hint) => <Input id={id} type="url" autoComplete="off" spellCheck={false} maxLength={WEBHOOK_LIMITS.urlLength} className="font-mono text-[12.5px]" placeholder={`${allowedOrigins[0] ?? 'https://hooks.example.com'}/inlet`} aria-invalid={wrong !== null} aria-describedby={hint} value={form.url} onChange={(event) => set({ url: event.target.value })} />}
          </Field>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Which events</CardTitle>
          <CardDescription>{words.which}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <RadioGroup aria-label="Events" value={form.all ? 'all' : 'some'} onValueChange={(value) => set({ all: value === 'all' })}>
            <Choice value="some" label="Those you choose" explains="Your program is sent nothing else." />
            <Choice value="all" label="Everything" explains="The events that later versions of Inlet add come too, so your program must ignore what it does not know." />
          </RadioGroup>
          {form.all ? null : (
            <fieldset className="grid grid-cols-1 gap-x-6 gap-y-2.5 border-t pt-4 sm:grid-cols-2">
              <legend className="sr-only">Chosen events</legend>
              {Object.entries(events).map(([event, word]) => check(`event-${event}`, word, form.events.includes(event), (on) => set({ events: flip(form.events, event, on) }), event))}
            </fieldset>
          )}
        </CardContent>
      </Card>
      {filtered ? <Filters form={form} set={set} check={check} flip={flip} /> : null}
      <ActProblem error={save.error} secret="the secret that signs each request" lost={webhook ? undefined : 'The answer did not arrive, so the webhook may have been made all the same. Look under Webhooks before you try again: its secret is lost, and rotating it gives another.'} />
      <Button type="submit" disabled={save.isPending || !changed || is.name === '' || is.url === '' || wrong !== null || is.events.length === 0}>
        {webhook ? 'Save' : 'Create the webhook'}
      </Button>
    </form>
  );
}

/** Email's alone: it reads the lists there are. */
function Filters({ form, set, check, flip }: { form: Form; set: (patch: Partial<Form>) => void; check: (id: string, label: string, checked: boolean, onChange: (on: boolean) => void) => ReactNode; flip: <T extends string>(all: T[], one: T, on: boolean) => T[] }) {
  const lists = useLists();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Only some of them (optional)</CardTitle>
        <CardDescription>A limit applies to the events that have what it names, and lets the others pass. Leave everything empty for no limit.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {lists.error ? <Failed error={lists.error} retry={lists.refetch} /> : null}
        {(lists.data ?? []).length > 0 ? (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">Only these lists</legend>
            <div className={cn('grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2', lists.data!.length > 12 && 'max-h-64 overflow-y-auto rounded-md border p-3')}>
              {lists.data!.map((list) => check(`list-${list.id}`, list.name, form.listIds.includes(list.id), (on) => set({ listIds: flip(form.listIds, list.id, on) })))}
            </div>
          </fieldset>
        ) : null}
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium">Only these kinds of messages</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-2">{STREAMS.map((stream) => check(`stream-${stream}`, STREAM_WORDS[stream].name, form.streams.includes(stream), (on) => set({ streams: flip(form.streams, stream, on) })))}</div>
        </fieldset>
        <Field label="Only messages with one of these labels" hint="Separated by commas.">
          {(id, hint) => <Input id={id} aria-describedby={hint} placeholder="receipt, invoice" value={form.labels} onChange={(event) => set({ labels: event.target.value })} />}
        </Field>
      </CardContent>
    </Card>
  );
}

// --- What was sent -------------------------------------------------------------------------

const PAGE = 25;
const STATUS: Record<WebhookDelivery['status'], { tone: 'good' | 'bad' | 'waiting'; words: string }> = { sent: { tone: 'good', words: 'Taken' }, pending: { tone: 'waiting', words: 'Waiting' }, failed: { tone: 'bad', words: 'Given up' } };
const answerOf = (one: WebhookDelivery) => (one.responseStatus !== null ? `HTTP ${one.responseStatus}${one.durationMs === null ? '' : ` in ${one.durationMs.toLocaleString()} ms`}` : one.attempts === 0 ? '—' : 'No answer');

function Deliveries({ webhook }: { webhook: Webhook }) {
  const { database } = usePeople();
  const { api } = useContext(WebhookKindContext);
  const written = useWritten();
  const [failed, setFailed] = useKept(`webhook-failed:${webhook.id}`, false);
  const [shown, setShown] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const pages = usePages(`webhook:${webhook.id}`, String(failed));
  const log = useQuery({
    queryKey: peopleKey(database.id, 'webhook-deliveries', webhook.id, failed, pages.cursor),
    queryFn: () => api.deliveries(database.id, webhook.id, { failed, cursor: pages.cursor, limit: PAGE }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (testing || query.state.data?.deliveries.some(({ status }) => status === 'pending') ? 1_500 : 15_000),
  });
  const test = useAct({
    mutationFn: () => api.testWebhook(database.id, webhook.id),
    onSuccess: async (one) => {
      setFailed(false);
      setTesting(one.id);
      await written('webhooks');
    },
  });
  const again = useAct({
    mutationFn: (id: string) => api.redeliver(database.id, webhook.id, id),
    onSuccess: async () => {
      await written('webhooks');
      toast.success('It is being sent again, with the same ID.');
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'That did not complete. Try again.'),
  });
  const rows = log.data?.deliveries ?? [];
  const tested = testing ? rows.find(({ id }) => id === testing) : undefined;
  return (
    <Card data-testid="deliveries">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>What was sent</CardTitle>
          <CardDescription>The last 30 days, with what your program answered. Anything but an answer of 2xx within eight seconds is tried again, eight times over a day.</CardDescription>
        </div>
        <Button variant="outline" size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
          <SendIcon />
          Send a test
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <div role="status" className="text-sm empty:hidden">
          {testing ? (
            !tested || tested.status === 'pending' ? (
              <State tone="waiting">The test is on its way.</State>
            ) : tested.status === 'sent' ? (
              <State tone="good">Your program took the test: {answerOf(tested)}.</State>
            ) : (
              <State tone="bad">
                Your program did not take the test: {answerOf(tested)}. {tested.responseText ? <span className="break-words">It said: {tested.responseText}</span> : null}
              </State>
            )
          ) : null}
        </div>
        <ActProblem error={test.error} />
        <div className="flex items-center gap-2.5">
          <Checkbox id="failed-only" checked={failed} onCheckedChange={(on) => setFailed(on === true)} />
          <Label htmlFor="failed-only" className="font-normal">
            Only those given up
          </Label>
        </div>
        {log.error ? <Failed error={log.error} retry={log.refetch} /> : null}
        {log.data && rows.length === 0 ? <p className="text-sm text-muted-foreground">{failed ? 'None was given up.' : 'Nothing yet. What happened before this webhook existed is not sent.'}</p> : null}
      </CardContent>
      {log.isLoading ? (
        <CardContent>
          <Skeleton className="h-24" />
        </CardContent>
      ) : rows.length > 0 ? (
        <>
          <Table className={cn(log.isPlaceholderData && 'opacity-60')}>
            <caption className="sr-only">Deliveries, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Answer</TableHead>
                <TableHead className="text-right">Attempts</TableHead>
                <TableHead>Happened</TableHead>
                <TableHead>
                  <span className="sr-only">Send again</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((one) => {
                const open = shown === one.id;
                return (
                  <Fragment key={one.id}>
                    <TableRow data-testid="delivery-row">
                      <TableCell className="whitespace-nowrap">
                        <button type="button" aria-expanded={open} aria-label={`${one.event}, ${open ? 'hide' : 'show'} what was sent`} className="font-mono text-[12.5px] underline-offset-4 hover:underline" onClick={() => setShown(open ? null : one.id)}>
                          {one.event}
                        </button>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <State tone={STATUS[one.status].tone}>{STATUS[one.status].words}</State>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{answerOf(one)}</TableCell>
                      <TableCell className="numeric text-right">{one.attempts}</TableCell>
                      <TableCell className="numeric whitespace-nowrap text-muted-foreground">{formatDateTime(one.occurredAt)}</TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="sm" disabled={again.isPending} aria-label={`Send again: ${one.event}`} onClick={() => again.mutate(one.id)}>
                          Send again
                        </Button>
                      </TableCell>
                    </TableRow>
                    {open ? (
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={6} className="max-w-0 whitespace-normal">
                          <div className="grid grid-cols-1 gap-4 py-1 lg:grid-cols-2">
                            <div className="min-w-0 space-y-1.5">
                              <p className="text-[13px] text-muted-foreground">What was sent, as {one.id}</p>
                              <CodeBlock code={JSON.stringify(one.data, null, 2)} label="the data" className="[&_pre]:max-h-72 [&_pre]:overflow-y-auto" />
                            </div>
                            <div className="min-w-0 space-y-1.5 text-sm">
                              <p className="text-[13px] text-muted-foreground">What your program answered, up to 500 characters</p>
                              {/* Written by somebody's server: text, and never more. */}
                              <p className="whitespace-pre-wrap break-words">{one.responseText || 'Nothing.'}</p>
                              {one.status === 'pending' && one.nextAttemptAt ? <p className="text-[13px] text-muted-foreground">{webhook.state === 'paused' || webhook.state === 'disabled' ? 'It leaves when the webhook is resumed.' : `Tried next on ${formatDateTime(one.nextAttemptAt)}.`}</p> : null}
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={rows.length} next={log.data!.nextCursor} noun="deliveries" busy={log.isPlaceholderData} />
        </>
      ) : null}
    </Card>
  );
}

function DeleteWebhook({ webhook, onGone }: { webhook: Webhook; onGone: () => void }) {
  const { database } = usePeople();
  const { api } = useContext(WebhookKindContext);
  const { go } = usePlace();
  const written = useWritten();
  const [open, setOpen] = useState(false);
  const remove = useAct({
    mutationFn: () => api.deleteWebhook(database.id, webhook.id),
    onSuccess: async () => {
      onGone();
      go({ open: null }, { settled: true });
      toast.success('Webhook deleted.');
      await written('webhooks');
    },
  });
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this webhook</CardTitle>
        <CardDescription>To stop for a while, pause it: its events then wait.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => (remove.reset(), setOpen(next))}
          title={`Delete ${webhook.name}?`}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={<p>Your program is told nothing more, what waits included. Its log is deleted, and so is its secret.</p>}
        >
          <ActProblem error={remove.error} />
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}
