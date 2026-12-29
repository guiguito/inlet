import type { Block, Brand, CheckStatus, Content, HeldReason, MessageKind, RateBasis, RateName, SendingState } from '@inlet/shared/email';
import { request } from '@/lib/api';
import type { Reputation, Stream } from '@/lib/email-delivery';

/** Messages of an email database and what they are made of (Email PRD 6.6 to 6.8, Email Content 3.1 to 3.6), as the API answers them. */

export type Purpose = 'campaign' | 'newsletter' | 'flow' | 'transactional';
export type ValueType = 'string' | 'number' | 'boolean' | 'instant';
export type ValueGiven = string | number | boolean;
export type ExpectedValue = { key: string; type: ValueType; required: boolean; example: ValueGiven };
export type Tracking = { clicks: boolean; opens: boolean };
export type Actor = { kind: 'user' | 'key'; id: string } | null;

export type Finding = { status: 'warning' | 'failure'; variant?: 'b'; language?: string; path?: string; line?: number; column?: number; message: string };
export type Check = { check: string; status: CheckStatus; findings: Finding[] };

export type TemplateSummary = {
  id: string;
  key: string;
  name: string;
  description: string;
  purpose: Purpose;
  languages: string[];
  revision: number;
  publishedVersion: number | null;
  hasUnpublishedChanges: boolean;
  lastUsedAt: string | null;
  updatedBy: Actor;
  createdAt: string;
  updatedAt: string;
};
export type TemplateContent = { content: Content; values: ExpectedValue[]; tracking: Tracking };
export type Template = TemplateSummary & TemplateContent & { checks: Check[]; sendable: boolean; updateAvailable: boolean };
export type TemplateChange = Partial<TemplateContent & { name: string; key: string; description: string }>;
export type Starter = { id: string; name: string; description: string; purpose: Purpose; writtenIn: string };
export type TemplateVersion = { number: number; published: boolean; restoredFrom: number | null; author: Actor; createdAt: string };
export type Difference = { path: string; before: string | null; after: string | null };

export type ListMessage = 'confirmation' | 'welcome';
export type Confirmation = { listId: string; ownWords: boolean; content: Content; revision: number; checks: Check[]; sendable: boolean; publishedAt: string | null; hasUnpublishedChanges: boolean; updateAvailable: boolean };

export type BrandView = Brand & { id: string; logoMediaId: string | null; iconMediaId: string | null; usedBySenders: { id: string; label: string }[]; createdAt: string; updatedAt: string };
export type BrandDraft = Omit<Brand, 'logo' | 'icon'> & { logoMediaId: string | null; iconMediaId: string | null };

export type Media = { id: string; url: string; filename: string; mediaType: string; bytes: number; width: number; height: number; alternativeText: string; createdAt: string };
export type MediaDetail = Media & { usedIn: { kind: 'template' | 'brand' | 'list' | 'issue' | 'campaign'; id: string; name: string; where: string }[]; sent: boolean; warning: string | null };

export type RenderAsk = {
  content?: Content;
  templateId?: string;
  version?: number;
  kind?: MessageKind;
  senderId?: string;
  brandId?: string;
  brand?: BrandDraft;
  listId?: string;
  language?: string;
  contactId?: string;
  /** Somebody who is no contact: what is left out is empty. */
  contact?: { email: string };
  values?: Record<string, ValueGiven>;
};
export type Rendered = {
  language: string;
  direction: 'ltr' | 'rtl';
  from: { name: string; address: string; replyTo: string | null };
  subject: string;
  preheader: string;
  html: string | null;
  text: string;
  emptyValues: string[];
};

export type Reference = {
  blocks: { type: string; markdown: string; block: Block }[];
  tags: { tag: string; description: string; kinds: MessageKind[] }[];
  fallback: string;
  conditions: { example: string; operators: string[]; reads: string };
  lists: { key: string; name: string }[];
};

export type MessageState = 'pending' | 'queued' | 'sending' | 'accepted' | 'delivered' | 'bounced' | 'failed' | 'unknown' | 'canceled' | 'skipped';
/** Why a message shows no subject. One to many is written for each person as it leaves: before that, and when it never left, there was nothing to delete. `unknown`: a backup brought it back, and it may have left with words that are not here. */
export const noSubject = ({ state, storeContent, contentRemovedAt }: { state: string; storeContent: boolean; contentRemovedAt: string | null }): string =>
  !storeContent ? 'Content not kept' : contentRemovedAt ? 'Content deleted' : ['pending', 'queued', 'sending'].includes(state) ? 'Written when it leaves' : state === 'unknown' ? 'Not known here' : 'Never written';
export type LoggedMessage = {
  id: string;
  to: string | null;
  recipientDeleted: boolean;
  recipientName: string | null;
  contactId: string | null;
  sendingKind: string;
  sendingId: string | null;
  sendingName: string | null;
  /** EM-095. Of a message of Customer Support, where its words are. Null once that is deleted, and for every other. */
  conversation: { supportDatabaseId: string; conversationId: string } | null;
  stream: Stream;
  labels: string[];
  critical: boolean;
  test: boolean;
  language: string | null;
  templateId: string | null;
  templateVersion: number | null;
  subject: string | null;
  storeContent: boolean;
  contentRemovedAt: string | null;
  resendOf: string | null;
  connectionId: string | null;
  state: MessageState;
  reason: string | null;
  stateAt: string;
  waitingFor: { reason: string; until: string | null } | null;
  scheduledAt: string | null;
  diagnostic: string | null;
  attempts: number;
  providerMessageId: string | null;
  createdAt: string;
  causedBy: Actor;
};
export type MessageEvent = { type: string; occurredAt: string; bounceClass: string | null; machine: boolean; count: number; linkId: string | null; diagnostic: string | null };
export type MessageDetail = LoggedMessage & { attachments: { filename: string; contentType: string; bytes: number }[]; events: MessageEvent[] };
export type MessageContent = { removedAt: string | null; notStored: boolean; content: Omit<Rendered, 'emptyValues'> | null };
export type MessageFilter = { address?: string; userId?: string; messageId?: string; providerMessageId?: string; sendingId?: string; stream?: string; state?: string; label?: string; from?: string; to?: string };

export type Rate = { value: number | null; count: number; of: number; basis: RateBasis; says: string };
export type Rates = Record<RateName, Rate | null>;
export type RateValues = Record<RateName, number | null>;
export type Figures = Record<string, number | null>;
export type RangeAsk = { preset: string } | { from: string; to: string };
export type DayRange = { from: string; to: string };
export type Overview = {
  range: DayRange & { timezone: string };
  rangeBefore: DayRange;
  messages: { accepted: number; acceptedBefore: number; days: ({ day: string } & Record<Stream, { accepted: number; delivered: number }>)[] };
  rates: Rates;
  ratesBefore: Rates;
  contacts: { total: number; added: number; lists: { id: string; name: string; subscribed: number; gained: number; lost: number; before: { gained: number; lost: number } }[] };
  reputation: Reputation;
  attention: { about: string; subjectId: string; name: string | null; message: string; since: string | null }[];
  onTestConnection: Stream[];
  sendings: Record<'inProgress' | 'scheduled' | 'last', OverviewSending[]>;
};
/** `audience`: how many it is for. Without the test connection, as every figure of the Overview. */
export type OverviewSending = { id: string; kind: 'issue' | 'campaign'; name: string; state: SendingState; heldReason: HeldReason | null; scheduledAt: string | null; scheduledTimezone: string | null; startedAt: string | null; finishedAt: string | null; audience: number | null; accepted: number; delivered: number };

export type ReportKind = 'transactional' | 'confirmation' | 'label' | 'campaign' | 'issue';
export type ReportRow = { value: string; name: string | null; figures: Figures; rates: RateValues };
export type ReportList = { range: DayRange & { timezone: string }; total: number; reports: { id: string; name: string | null; figures: Figures; rates: RateValues }[] };
export type Report = {
  kind: ReportKind;
  id: string;
  name: string | null;
  range: DayRange & { timezone: string };
  testConnection: boolean;
  messagesOnTheOtherSide: number;
  figures: Figures;
  rates: Rates;
  notes: string[];
  days: { day: string; figures: Figures }[];
  languages: ReportRow[] | null;
  recipientDomains: ReportRow[] | null;
  labels: ReportRow[] | null;
  links: { url: string; tracked: boolean; clicks: number | null; machineClicks: number | null }[] | null;
  templates: ReportRow[] | null;
};
type History = { since: string | null; behindSince: string | null };
export type Hours = { hours: { hour: string; accepted: number; delivered: number; bouncedHard: number; bouncedSoft: number; complained: number; clicks: number }[]; history: History };
type DomainPoint = { day: string; accepted: number; delivered: number; bouncedHard: number; complained: number };
export type DomainTrend = { range: DayRange & { timezone: string }; domains: { domain: string; points: DomainPoint[] }[]; history: History };
export type TimeToClick = { messagesClicked: number; medianSeconds: number | null; ninetiethSeconds: number | null; within: { name: string; seconds: number; messages: number }[]; note: string; history: History };

export type SendAsk = {
  to: string;
  name?: string;
  template: string;
  values: Record<string, ValueGiven>;
  language?: string;
  labels?: string[];
  sendAt?: string;
  critical?: boolean;
};
export type TestAsk = { to: string[]; content: Content; kind: MessageKind; language: string; contactId?: string; values?: Record<string, ValueGiven> };

const at = (databaseId: string, path: string) => `/v1/email-databases/${databaseId}${path}`;
const send = <T>(id: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => request<T>(at(id, path), { method, ...(body === undefined ? {} : { body }) });
const query = (params: Record<string, string | boolean | undefined>) => {
  const search = new URLSearchParams(Object.entries(params).flatMap(([key, value]) => (value === undefined || value === '' ? [] : [[key, String(value)]]))).toString();
  return search ? `?${search}` : '';
};
const report = (kind: ReportKind, sending: string) => `/reports/${kind}/${encodeURIComponent(sending)}`;

export const messagesApi = {
  overview: (id: string, range: RangeAsk) => request<Overview>(at(id, `/overview${query({ ...range })}`)),
  reports: (id: string, kind: ReportKind, range: RangeAsk, test: boolean) => request<ReportList>(at(id, `/reports/${kind}${query({ ...range, test })}`)),
  report: (id: string, kind: ReportKind, sending: string, range: RangeAsk, test: boolean) => request<Report>(at(id, `${report(kind, sending)}${query({ ...range, test })}`)),
  hours: (id: string, kind: ReportKind, sending: string, range: DayRange, test: boolean) => request<Hours>(at(id, `${report(kind, sending)}/hours${query({ ...range, test })}`)),
  /** EM-105: by week, of the ten domains with the most mail in the last 90 days. */
  domainTrend: (id: string) => request<DomainTrend>(at(id, `/history/recipient-domains${query({ interval: 'week', preset: 'last90Days' })}`)),
  timeToClick: (id: string, kind: ReportKind, sending: string, range: RangeAsk, test: boolean) => request<TimeToClick>(at(id, `${report(kind, sending)}/time-to-click${query({ ...range, test })}`)),
  reportHref: (id: string, kind: ReportKind, sending: string, format: 'csv' | 'json', range: RangeAsk, test: boolean) => at(id, `/export/report${query({ format, kind, sending, ...range, test })}`),
  labels: (id: string) => request<{ labels: { label: string; messages: number }[] }>(at(id, '/labels')).then((answer) => answer.labels),

  search: (id: string, body: MessageFilter & { limit: number; cursor?: string }) => send<{ messages: LoggedMessage[]; nextCursor: string | null }>(id, 'POST', '/messages/search', body),
  message: (id: string, messageId: string) => request<MessageDetail>(at(id, `/messages/${messageId}`)),
  messageContent: (id: string, messageId: string) => request<MessageContent>(at(id, `/messages/${messageId}/content`)),
  cancel: (id: string, messageId: string) => send<{ id: string }>(id, 'POST', `/messages/${messageId}/cancel`),
  /** `key`: the same press sent twice, its answer lost, is one message. */
  resend: (id: string, messageId: string, key: string, mayReceiveTwice: boolean) => request<{ id: string }>(at(id, `/messages/${messageId}/resend`), { method: 'POST', body: { mayReceiveTwice }, headers: { 'idempotency-key': key } }),
  send: (id: string, body: SendAsk, key: string) => request<{ id: string; unusedValues: string[] }>(at(id, '/messages'), { method: 'POST', body, headers: { 'idempotency-key': key } }),
  test: (id: string, body: TestAsk) => send<{ messages: { id: string; to: string; state: 'queued' | 'skipped' }[] }>(id, 'POST', '/tests', body),
  preflight: (id: string, body: { content: Content; kind: MessageKind; values?: string[] }) => send<{ sendable: boolean; checks: Check[] }>(id, 'POST', '/preflight', body),
  render: (id: string, body: RenderAsk, signal?: AbortSignal) => request<Rendered>(at(id, '/content/render'), { method: 'POST', body, ...(signal ? { signal } : {}) }),
  reference: (id: string) => request<Reference>(at(id, '/content/reference')),

  templates: (id: string) => request<{ templates: TemplateSummary[]; starters: Starter[] }>(at(id, '/templates')),
  template: (id: string, templateId: string) => request<Template>(at(id, `/templates/${templateId}`)),
  createTemplate: (id: string, body: TemplateChange & { purpose?: Purpose; starter?: string; fromMessageId?: string; fromSendingId?: string }) => send<Template>(id, 'POST', '/templates', body),
  saveTemplate: (id: string, templateId: string, body: TemplateChange & { revision: number }) => send<Template>(id, 'PATCH', `/templates/${templateId}`, body),
  deleteTemplate: (id: string, templateId: string, confirm?: string) => send<{ deleted: true }>(id, 'DELETE', `/templates/${templateId}${query({ confirm })}`),
  publishTemplate: (id: string, templateId: string, revision: number) => send<{ version: number; created: boolean; template: Template }>(id, 'POST', `/templates/${templateId}/publish`, { revision }),
  versions: (id: string, templateId: string) => request<{ versions: TemplateVersion[] }>(at(id, `/templates/${templateId}/versions`)).then((answer) => answer.versions),
  version: (id: string, templateId: string, number: number) => request<TemplateVersion & TemplateContent>(at(id, `/templates/${templateId}/versions/${number}`)),
  compare: (id: string, templateId: string, from: number | 'draft', to: number | 'draft') => request<{ changes: Difference[] }>(at(id, `/templates/${templateId}/compare${query({ from: String(from), to: String(to) })}`)).then((answer) => answer.changes),
  restore: (id: string, templateId: string, number: number) => send<{ version: number; created: boolean; template: Template }>(id, 'POST', `/templates/${templateId}/versions/${number}/restore`),

  /** The message that asks to confirm (EM-464) and the one that welcomes (EM-465), each a draft and what was published of it. */
  listMessage: (id: string, listId: string, which: ListMessage) => request<Confirmation>(at(id, `/lists/${listId}/${which}`)),
  saveListMessage: (id: string, listId: string, which: ListMessage, body: { revision: number; content: Content | null }) => send<Confirmation>(id, 'PUT', `/lists/${listId}/${which}`, body),
  publishListMessage: (id: string, listId: string, which: ListMessage, revision: number) => send<Confirmation>(id, 'POST', `/lists/${listId}/${which}/publish`, { revision }),

  brands: (id: string) => request<{ brands: BrandView[] }>(at(id, '/brands')).then((answer) => answer.brands),
  createBrand: (id: string, body: BrandDraft) => send<BrandView>(id, 'POST', '/brands', body),
  changeBrand: (id: string, brandId: string, body: Partial<BrandDraft>) => send<BrandView>(id, 'PATCH', `/brands/${brandId}`, body),
  deleteBrand: (id: string, brandId: string) => send<{ deleted: true }>(id, 'DELETE', `/brands/${brandId}`),

  media: (id: string, ask: { q?: string; cursor?: string | undefined; limit: number }) => request<{ media: Media[]; nextCursor: string | null }>(at(id, `/media${query({ q: ask.q, cursor: ask.cursor, limit: String(ask.limit) })}`)),
  file: (id: string, mediaId: string) => request<MediaDetail>(at(id, `/media/${mediaId}`)),
  upload: (id: string, file: File, alternativeText = '') => {
    const body = new FormData();
    body.append('alternativeText', alternativeText);
    body.append('file', file);
    return request<Media>(at(id, '/media'), { method: 'POST', body });
  },
  changeFile: (id: string, mediaId: string, body: { filename?: string; alternativeText?: string }) => send<Media>(id, 'PATCH', `/media/${mediaId}`, body),
  deleteFile: (id: string, mediaId: string, confirm?: string) => send<{ deleted: true }>(id, 'DELETE', `/media/${mediaId}${query({ confirm })}`),
};

/** Hub 8.1: who a user ID is, in the email databases of the project that the reader may open. */
export const contactsOfUser = (projectId: string, userId: string) =>
  request<{ contacts: { emailDatabaseId: string; emailDatabaseName: string; contactId: string }[] }>(`/v1/projects/${projectId}/email-contacts${query({ userId })}`).then((answer) => answer.contacts);
