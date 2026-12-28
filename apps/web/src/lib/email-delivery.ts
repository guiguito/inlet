import type { LedgerEffect, ReputationCause, ReputationLevel } from '@inlet/shared/email';
import { request } from '@/lib/api';

/** Delivery and what surrounds it (Email Delivery and Providers, hub 6.9, section 11), as the API answers it. */

export const STREAMS = ['transactional', 'service', 'marketing'] as const;
export type Stream = (typeof STREAMS)[number];
export type Reason = { code: string; message: string };
export type Resource = { kind: string; name: string };
export type SettingValue = string | number | boolean | null;

export type ProviderField = {
  name: string;
  label: string;
  help?: string;
  kind: 'text' | 'number' | 'checkbox' | 'select';
  store: 'settings' | 'credential' | 'signingSecret';
  required?: boolean;
  /** Not needed while this checkbox is on. */
  unless?: string;
  /** What setting up events fills in. */
  bySetUp?: boolean;
  /** Every choice of a select, and proposals for a text. */
  options?: { value: string; label: string }[];
  pattern?: string;
  min?: number;
  max?: number;
  placeholder?: string;
};
export type ProviderForm = {
  provider: string;
  name: string;
  notes: string[];
  fields: ProviderField[];
  credentialSteps: string[];
  permissions: { feature: string; permissions: string[]; policy?: string }[];
  policy: string | null;
  eventAddressHelp: string | null;
  domainHelp: string;
};

export type Connection = {
  id: string;
  name: string;
  provider: string;
  test: boolean;
  state: 'ready' | 'limited' | 'paused' | 'failing';
  reasons: Reason[];
  pausedBy: 'person' | 'provider' | null;
  pausedUntil: string | null;
  streams: Stream[];
  settings: Record<string, unknown>;
  credentialHint: string | null;
  signingSecretHint: string | null;
  capabilities: { events: { arrive: 'webhook' | 'pull' | 'none'; proof: string | null }; rate: { messages: number | null }; daily: { messages: number | null; window: 'utc_day' | 'rolling' }; /** False: no mail can arrive through it (EM-247). */ receives: false | object };
  transactionalOnly: Reason[];
  usageToday: number;
  /** Messages due that wait to leave through it; above `WAITING_COUNTED`, there are more. */
  waiting: number;
  eventAddress: string | null;
  lastCheckAt: string | null;
  lastEventAt: string | null;
  eventsRefused: number;
  eventsUnmatched: number;
  suppressionList: { readAt: string | null; nextAt: string | null; problem: string | null } | null;
  createdAt: string;
};
export const WAITING_COUNTED = 10_000;
export type StreamAssignment = { stream: Stream; connectionId: string; defaultSenderId: string };
export type EventSetUp = { resources: Resource[]; template: string | null; templateSteps?: string[]; created: boolean };

export type Sender = {
  id: string;
  label: string;
  fromName: string;
  fromAddress: string;
  replyTo: string | null;
  postalAddress: string | null;
  brandId: string | null;
  sample: boolean;
  defaultOf: Stream[];
};
export type SenderInput = Partial<Pick<Sender, 'label' | 'fromName' | 'fromAddress' | 'replyTo' | 'postalAddress' | 'brandId'>>;

export type DomainState = 'pending' | 'verified' | 'partial' | 'failed';
export type DnsName = { type: string; name: string; relativeName: string | null; value: string };
export type Finding = { check: 'spf' | 'dkim' | 'dmarc' | 'return_path' | 'bimi'; status: 'pass' | 'fail' | 'missing' | 'unknown'; name: string; records: string[]; purpose: string; message: string };
export type Inspection = { domain: string; zone: string | null; findings: Finding[]; aligned: { spf: boolean; dkim: boolean }; readyForBulk: boolean | null; score: number; partial: boolean; proposedDmarc: DnsName | null };
export type Domain = {
  id: string;
  connectionId: string;
  name: string;
  state: DomainState;
  reason: string | null;
  records: (DnsName & { priority: number | null; purpose: string; verified: boolean | null })[];
  returnPath: string | null;
  suggestedReturnPath: string | null;
  howToVerify: string | null;
  paused: { streams: 'all' | 'marketing_and_service'; since: string; until: string | null; reason: string } | null;
  dns: Inspection | null;
  readyForBulk: boolean | null;
  verifiedAt: string | null;
  lastCheckAt: string | null;
  nextCheckAt: string;
};
/** EM-247. */
export type ReceivingDomain = {
  id: string;
  connectionId: string;
  name: string;
  /** Of the MX record alone. */
  state: 'pending' | 'found' | 'lost';
  reason: string | null;
  record: (DnsName & { priority: number }) | null;
  found: { host: string; priority: number }[] | null;
  /** Those the record would take the mail from. */
  replaces: { host: string; priority: number }[];
  suggestedName: string | null;
  /** What the provider has against its mail; without a date below, it has not said since the last set-up. */
  problems: (Reason & { /** False: it only says that Inlet cannot tell. */ stopsMail: boolean })[];
  problemsReadAt: string | null;
  /** Null: not known. */
  providerTakes: boolean | null;
  /** It receives nothing from people. */
  testConnection: boolean;
  setUpAt: string | null;
  lastMailAt: string | null;
  unknownMail: number;
  lastCheckAt: string | null;
  nextCheckAt: string;
};
export type ReceivingEnd = {
  remainsAtProvider: Resource[];
  /** What the domains of a connection share, never deleted, and those that go on using it. */
  keptAtProvider: Resource[];
  keptFor: string[];
  /** Null: not by Inlet, which cannot tell whether somebody did. */
  setUpBy: 'inlet' | 'hand' | null;
  /** What goes on there all the same. */
  note: string | null;
  problem: string | null;
};
export type ReceivingSetUp = EventSetUp & { warnings: Reason[]; domain: ReceivingDomain };
export type LinkDomain = {
  domain: string | null;
  choices: string[];
  inUse: boolean;
  address: string;
  verifiedAt: string | null;
  checkedAt: string | null;
  nextCheckAt: string | null;
  problem: string | null;
  dnsRecord: { type: string; name: string; value: string } | null;
  proxy: { host: string; paths: string[]; methods: string[]; note: string } | null;
};

export type Reputation = { score: number | null; level: ReputationLevel | null; messages: number; causes: ReputationCause[] };
export type GuardMeasure = { crossed: boolean; count: number; of: number; minimum: number; limitPercent: number };
export type Incident = { id: string; kind: string; subject: string; figures: Record<string, unknown>; openedAt: string; closedAt: string | null };
export type LedgerLine = { sendingKind: string; sendingId: string | null; sendingName: string | null; lastDay: string; effect: LedgerEffect; accepted: number; rates: Record<'delivery' | 'hardBounce' | 'complaint' | 'unsubscribe', number | null> };
export type Deliverability = {
  days: number;
  minimumMessages: number;
  overall: Reputation;
  domains: (Reputation & { domain: string })[];
  guard: { bounces: GuardMeasure; complaints: GuardMeasure; windowDays: number };
  ledger: LedgerLine[];
  incidents: Incident[];
  notSeen: { provider: string; message: string; url: string }[];
};
type Percents = { bouncePercent: number; complaintPercent: number };
export type FrequencyCap = { messages: number; days: number };
/** On the clocks of whoever it is for: "22:00". */
export type QuietHours = { from: string; to: string };
export type Limits = { guard: Percents & { defaults: Percents; maximums: Percents; minimums: { bounces: number; complaints: number }; windowDays: number }; frequencyCap: FrequencyCap | null; quietHours: QuietHours | null; proposed: { frequencyCap: FrequencyCap; quietHours: QuietHours } };

export type Warmup = {
  id: string;
  domainId: string;
  domain: string;
  state: 'running' | 'paused' | 'ended';
  advisory: boolean;
  firstVolume: number;
  targetVolume: number;
  volumes: number[];
  day: number;
  days: number;
  today: { date: string; volume: number; sent: number; left: number; over: boolean } | null;
  /** What receipts took of each of the last seven days. */
  transactionalPerDay: number;
  waiting: number;
  finishesOn: string | null;
  createdAt: string;
  endedAt: string | null;
};
export type WarmupInput = { domainId: string; firstVolume: number; targetVolume: number; days: number; advisory: boolean };

export type Webhook = {
  id: string;
  name: string;
  url: string;
  events: string[];
  /** Email's alone. */
  filters?: { listIds: string[]; streams: Stream[]; labels: string[] };
  state: 'active' | 'failing' | 'paused' | 'disabled';
  failingSince: string | null;
  disabledAt: string | null;
  lastDeliveryAt: string | null;
  secretHint: string;
  previousSecretUntil: string | null;
};
export type WebhookInput = Pick<Webhook, 'name' | 'url' | 'events' | 'filters'>;
export type WebhookDelivery = {
  id: string;
  event: string;
  occurredAt: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  responseStatus: number | null;
  responseText: string | null;
  durationMs: number | null;
  data: Record<string, unknown>;
};

export type FollowedMessage = {
  id: string;
  to: string | null;
  state: string;
  reason: string | null;
  waitingFor: { reason: string; until: string | null } | null;
  diagnostic: string | null;
  acceptedAt: string | null;
  events: { type: string; occurredAt: string; diagnostic: string | null }[];
};

export type ActivityEntry = { id: number; kind: string; actor: { kind: 'user' | 'key'; id: string; name: string | null } | null; subjectId: string | null; sendingName: string | null; details: Record<string, unknown>; createdAt: string };

export type Hold = {
  held: boolean;
  label: string | null;
  since: string | null;
  lastActivityAt: string | null;
  optOutsLostSince: string | null;
  waiting: { stagedBefore: Record<Stream, number>; inDoubt: number; acceptedSince: number; webhooks: number; sendings: number } | null;
  suppressionLists: { connectionId: string; name: string; state: 'reading' | 'read' | 'failed'; readAt: string | null; problem: string | null }[];
  /** The first of `waiting.sendings`: somebody says of each whether it had left, after the release. */
  sendings: { id: string; kind: 'issue' | 'campaign'; name: string; scheduledAt: string | null; timezone: string | null; startedAt: string | null; people: number | null; hadLeft: boolean | null }[];
  canRelease: boolean;
  notice: string | null;
};

export type NamedSending = { id: string; kind: 'issue' | 'campaign'; name: string };
/** EM-153: what a key made wait for a person. `recipients`: of `people`, those who would receive one now. */
export type Held = {
  messages: { id: string; kind: string; contactId: string | null; to: string | null; listId: string | null; listName: string | null; createdAt: string; heldAt: string }[];
  people: number;
  recipients: number;
  sendings: NamedSending[];
  wouldHold: { sendings: NamedSending[]; messages: number } | null;
  nextCursor: string | null;
};
type HeldChoice = ({ messageIds: string[] } | { all: true }) & { confirmRecipientCount?: number };
/** EM-106. */
export type AnalyticsLink = { analyticsDatabaseId: string; name: string | null; since: string; waiting: { events: number; since: string | null }; refused: { code: string; events: number; lastAt: string }[]; openGoals: NamedSending[] };

const at = (databaseId: string, path: string) => `/v1/email-databases/${databaseId}${path}`;
type At = (databaseId: string, path: string) => string;
const sender = (at: At) => <T>(id: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => request<T>(at(id, path), { method, ...(body === undefined ? {} : { body }) });
const send = sender(at);

/** The routes of webhooks are the same for both types that have them (Email EM-130, Customer Support SU-133), under another root. */
function webhookApiOf(at: At) {
  const send = sender(at);
  return {
  webhooks: (id: string) => request<{ webhooks: Webhook[]; allowedOrigins: string[]; canStoreSecrets: boolean }>(at(id, '/webhooks')),
  createWebhook: (id: string, body: WebhookInput) => send<Webhook & { secret: string }>(id, 'POST', '/webhooks', body),
  changeWebhook: (id: string, webhookId: string, body: Partial<WebhookInput>) => send<Webhook>(id, 'PATCH', `/webhooks/${webhookId}`, body),
  deleteWebhook: (id: string, webhookId: string) => send<{ deleted: true }>(id, 'DELETE', `/webhooks/${webhookId}`),
  rotateWebhook: (id: string, webhookId: string) => send<Webhook & { secret: string }>(id, 'POST', `/webhooks/${webhookId}/rotate`),
  webhookAct: (id: string, webhookId: string, act: 'pause' | 'resume') => send<Webhook>(id, 'POST', `/webhooks/${webhookId}/${act}`),
  testWebhook: (id: string, webhookId: string) => send<WebhookDelivery>(id, 'POST', `/webhooks/${webhookId}/test`),
  deliveries: (id: string, webhookId: string, page: { failed: boolean; cursor?: string | undefined; limit: number }) =>
    request<{ deliveries: WebhookDelivery[]; nextCursor: string | null }>(at(id, `/webhooks/${webhookId}/deliveries?${new URLSearchParams({ failed: String(page.failed), limit: String(page.limit), ...(page.cursor ? { cursor: page.cursor } : {}) })}`)),
  redeliver: (id: string, webhookId: string, deliveryId: string) => send<WebhookDelivery>(id, 'POST', `/webhooks/${webhookId}/deliveries/${deliveryId}/redeliver`),
  };
}
export const supportWebhookApi = webhookApiOf((databaseId, path) => `/v1/support-databases/${databaseId}${path}`);

export const deliveryApi = {
  providers: (id: string) => request<{ providers: ProviderForm[]; canStoreCredentials: boolean }>(at(id, '/providers')),
  connections: (id: string) => request<{ connections: Connection[] }>(at(id, '/connections')).then((answer) => answer.connections),
  connection: (id: string, connectionId: string) => request<Connection>(at(id, `/connections/${connectionId}`)),
  addConnection: (id: string, body: { name: string; provider: string; settings: Record<string, SettingValue> }) => send<Connection>(id, 'POST', '/connections', body),
  changeConnection: (id: string, connectionId: string, body: { name?: string; settings?: Record<string, SettingValue> }) => send<Connection>(id, 'PATCH', `/connections/${connectionId}`, body),
  deleteConnection: (id: string, connectionId: string, acceptLosingEvents: boolean) => send<{ deleted: true; remainsAtProvider: Resource[] }>(id, 'DELETE', `/connections/${connectionId}?acceptLosingEvents=${acceptLosingEvents}`),
  connectionAct: (id: string, connectionId: string, act: 'check' | 'pause' | 'resume') => send<Connection>(id, 'POST', `/connections/${connectionId}/${act}`),
  setUpEvents: (id: string, connectionId: string, create: boolean) => send<EventSetUp>(id, 'POST', `/connections/${connectionId}/setup-events`, { create }),
  diagnose: (id: string, connectionId: string, userId: string) => send<{ messageId: string }>(id, 'POST', `/connections/${connectionId}/diagnostic`, { userId }),
  readSuppressions: (id: string, connectionId: string) => send<{ started: true }>(id, 'POST', `/connections/${connectionId}/import-suppressions`),
  message: (id: string, messageId: string) => request<FollowedMessage>(at(id, `/messages/${messageId}`)),

  streams: (id: string) => request<{ streams: StreamAssignment[] }>(at(id, '/streams')).then((answer) => answer.streams),
  assignStream: (id: string, stream: Stream, body: { connectionId?: string; defaultSenderId?: string }) => send<StreamAssignment>(id, 'PUT', `/streams/${stream}`, body),
  senders: (id: string) => request<{ senders: Sender[] }>(at(id, '/senders')).then((answer) => answer.senders),
  createSender: (id: string, body: SenderInput) => send<Sender>(id, 'POST', '/senders', body),
  changeSender: (id: string, senderId: string, body: SenderInput) => send<Sender>(id, 'PATCH', `/senders/${senderId}`, body),
  deleteSender: (id: string, senderId: string) => send<{ deleted: true }>(id, 'DELETE', `/senders/${senderId}`),
  brands: (id: string) => request<{ brands: { id: string; name: string }[] }>(at(id, '/brands')).then((answer) => answer.brands),

  domains: (id: string) => request<{ domains: Domain[] }>(at(id, '/domains')).then((answer) => answer.domains),
  domain: (id: string, domainId: string) => request<Domain>(at(id, `/domains/${domainId}`)),
  accountDomains: (id: string, connectionId: string) => request<{ domains: { name: string; state: DomainState; added: boolean }[]; howToVerify: string | null }>(at(id, `/connections/${connectionId}/domains`)),
  addDomain: (id: string, body: { connectionId: string; domain: string }) => send<Domain>(id, 'POST', '/domains', body),
  domainAct: (id: string, domainId: string, act: 'check' | 'resume') => send<Domain>(id, 'POST', `/domains/${domainId}/${act}`),
  setReturnPath: (id: string, domainId: string, host: string | null) => send<Domain>(id, 'PUT', `/domains/${domainId}/return-path`, { host }),
  deleteDomain: (id: string, domainId: string) => send<{ deleted: true; remainsAtProvider: Resource[] }>(id, 'DELETE', `/domains/${domainId}`),
  inspect: (id: string, body: { domain: string; selectors?: string[] }) => send<Inspection>(id, 'POST', '/inspect-domain', body),
  receivingDomains: (id: string) => request<{ domains: ReceivingDomain[] }>(at(id, '/receiving-domains')).then((answer) => answer.domains),
  receivingDomain: (id: string, domainId: string) => request<ReceivingDomain>(at(id, `/receiving-domains/${domainId}`)),
  addReceivingDomain: (id: string, body: { connectionId: string; domain: string }) => send<ReceivingDomain>(id, 'POST', '/receiving-domains', body),
  checkReceivingDomain: (id: string, domainId: string) => send<ReceivingDomain & { looked: boolean }>(id, 'POST', `/receiving-domains/${domainId}/check`),
  setUpReceiving: (id: string, domainId: string, create: boolean) => send<ReceivingSetUp>(id, 'POST', `/receiving-domains/${domainId}/setup`, { create }),
  deleteReceivingDomain: (id: string, domainId: string) => send<ReceivingEnd>(id, 'DELETE', `/receiving-domains/${domainId}`),
  linkDomain: (id: string) => request<LinkDomain>(at(id, '/link-domain')),
  chooseLinkDomain: (id: string, domain: string | null) => send<LinkDomain>(id, 'PUT', '/link-domain', { domain }),
  checkLinkDomain: (id: string) => send<LinkDomain>(id, 'POST', '/link-domain/check'),

  deliverability: (id: string) => request<Deliverability>(at(id, '/deliverability')),
  limits: (id: string) => request<Limits>(at(id, '/limits')),
  changeLimits: (id: string, change: { guard?: Partial<Percents>; frequencyCap?: FrequencyCap | null; quietHours?: QuietHours | null }) => send<Limits>(id, 'PATCH', '/limits', change),
  warmups: (id: string) => request<{ warmups: Warmup[] }>(at(id, '/warmups')).then((answer) => answer.warmups),
  startWarmup: (id: string, body: WarmupInput) => send<Warmup>(id, 'POST', '/warmups', body),
  changeWarmup: (id: string, warmupId: string, body: { state?: Warmup['state']; day?: number; advisory?: boolean }) => send<Warmup>(id, 'PATCH', `/warmups/${warmupId}`, body),

  ...webhookApiOf(at),

  activity: (id: string, page: { cursor?: string | undefined; limit: number }) => request<{ activity: ActivityEntry[]; nextCursor: string | null }>(at(id, `/activity?${new URLSearchParams({ limit: String(page.limit), ...(page.cursor ? { cursor: page.cursor } : {}) })}`)),

  held: (id: string, ask: { cursor?: string | undefined; listId?: string; wouldHold?: boolean; limit?: number } = {}) =>
    request<Held>(at(id, `/held?${new URLSearchParams(Object.entries(ask).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])))}`)),
  releaseHeld: (id: string, choice: HeldChoice) => send<{ released: number; skipped: number }>(id, 'POST', '/held/release', choice),
  dropHeld: (id: string, choice: HeldChoice) => send<{ dropped: number }>(id, 'POST', '/held/drop', choice),
  analyticsLink: (id: string) => request<{ linked: AnalyticsLink | null }>(at(id, '/analytics-link')).then((answer) => answer.linked),
  linkAnalytics: (id: string, analyticsDatabaseId: string | null) => send<{ linked: AnalyticsLink | null }>(id, 'PUT', '/analytics-link', { analyticsDatabaseId }).then((answer) => answer.linked),

  hold: (id: string) => request<Hold>(at(id, '/hold')),
  release: (id: string, label: string) => send<Hold>(id, 'POST', '/hold/release', { label }),
};
