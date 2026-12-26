import type { Content, HeldDetails, HeldReason, SendingDraft, SendingState, SendingTest } from '@inlet/shared/email';
import { ApiError, request } from '@/lib/api';
import type { Connection } from '@/lib/email-delivery';
import type { Actor, Check, Figures, RateValues, Report } from '@/lib/email-messages';

/** Issues and campaigns (Email Campaigns 4, Email Content and Newsletters 4), as the API answers them, and what the pages compute of one. */

export type FollowUp = 'capped' | 'joined_since' | 'not_released' | 'not_received';
type Measured = { crossed: boolean; count: number; of: number; limitPercent: number };
export type Judged = Measured & { minimum: number };
export type GuardFound = { bounces: Measured; complaints: Measured; domains: { domain: string; count: number; of: number }[]; imports: { importId: string; count: number; of: number }[]; waveHeld?: boolean };
type Share = { count: number; of: number };
export type Interval = { difference: number | null; low: number | null; high: number | null; /** False: not enough people to tell. Null: too few to compute anything. */ clear: boolean | null };

/** The page of an issue (EM-466). `onWeb`: public, if its newsletter has its archive and its reader on. */
export type IssuePage = { newsletterId: string; timezone: string; slug: string | null; address: string | null; /** Readers may hold it, though it may be private by now. */ addressFixed: boolean; public: boolean; onWeb: boolean; publishedAt: string | null; correctedAt: string | null; removedAt: string | null };

export type SendingSummary = {
  id: string;
  kind: 'issue' | 'campaign';
  state: SendingState;
  name: string;
  key: string | null;
  revision: number;
  changesNotInVersion: boolean;
  schedule: { at: string; local: string; timezone: string; resolved: 'exact' | 'skipped' | 'repeated' } | null;
  held: { reason: HeldReason | null; at: string | null; details: HeldDetails } | null;
  paused: { by: 'person' | 'guard' | null; until: string | null; figures: GuardFound | null } | null;
  confirmedCount: number | null;
  startedBy: Actor;
  audience: { size: number; heldOut: number; testSize: number; leftOut: Record<string, number>; released: number } | null;
  followsId: string | null;
  followsWhat: FollowUp | null;
  /** Of an issue: its newsletter and its page. Null for a campaign. */
  issue: IssuePage | null;
  startedAt: string | null;
  finishedAt: string | null;
  archivedAt: string | null;
  updatedBy: Actor;
  createdAt: string;
  updatedAt: string;
};
export type SendingListed = SendingSummary & { figures: { recipients: number; accepted: number; delivered: number; bouncedHard: number; complained: number; clicks: number | null; unsubscribed: number; goalReached: number } | null };

export type Wave = {
  number: number;
  people: number;
  releasedBy: Actor;
  releasedAt: string;
  handedOverAt: string | null;
  figures: Record<'accepted' | 'delivered' | 'bouncedHard' | 'bouncedSoft' | 'complained' | 'failed' | 'unknown' | 'skippedFrequencyCap' | 'trackedClicked' | 'goalReached', number>;
};
type InTotal = { clicks: number | null; opens: number | null };
type VariantFigures = Wave['figures'] & Record<'unsubscribed' | 'trackedDelivered' | 'trackedOpened', number>;
export type TestResults = {
  size: number;
  waiting: boolean;
  winner: 'a' | 'b' | null;
  winnerBy: 'person' | 'rule' | 'unclear' | null;
  winnerAt: string | null;
  decidesAt: string | null;
  note: string | null;
  /** Null once the rest received the winner: they cannot be told apart from theirs. */
  counted: { a: InTotal; b: InTotal } | null;
  figures: { a: VariantFigures; b: VariantFigures };
  clicks: { a: Share; b: Share } & Interval;
  goal: ({ a: Share; b: Share } & Interval) | null;
};
export type GoalResults = {
  reached: number;
  delivered: number;
  share: number | null;
  medianMinutes: number | null;
  withoutUserId: number;
  comparison: ({ treated: Share; heldOut: Share } & Interval) | null;
  until: string | null;
  final: boolean;
  refreshedAt: string | null;
  note: string | null;
};
export type Wait = { for: 'quiet_hours' | 'warmup' | 'quota'; connection: string | null; domain: string | null; people: number; until: string | null; expectedEnd: string | null };
export type Sending = SendingSummary & {
  draft: SendingDraft;
  updateAvailable: boolean;
  /** None of its messages left, or may have: whoever writes it deletes it, whole. */
  nothingLeft: boolean;
  followUps: number;
  waves: Wave[];
  nextWave: { number: number; people: number; release: 'by_hand' | 'by_itself'; at: string | null } | null;
  guard: { bounces: Judged; complaints: Judged } | null;
  /** What a follow-up may leave out, of one that the guard paused. */
  guardCause: { imports: string[]; domains: string[] } | null;
  /** EM-227, EM-266, EM-621: what its released messages wait for. Empty while they leave. */
  waits: Wait[];
  /** Where what was written beside the version that left is now. */
  changes: { id: string; name: string } | null;
  goal: GoalResults | null;
  test: TestResults | null;
  news: { accepted: number; silent: number } | null;
};
export type SendingChange = Partial<Omit<SendingDraft, 'public'>>;

/** What a page calls it. By its ID, which is known before it is read. */
export const nounOf = (id: string) => (id.startsWith('iss_') ? ({ one: 'issue', many: 'issues', a: 'an issue', where: 'the issues of its newsletter' } as const) : ({ one: 'campaign', many: 'campaigns', a: 'a campaign', where: 'the list of campaigns' } as const));
export const isIssue = (id: string): boolean => id.startsWith('iss_');

export type AudienceCount = { recipients: number; matched: number; leftOut: Record<string, number>; languages: { language: string; people: number; edition: string }[]; emptyValues: Record<string, number> };
export type Preflight = { sendable: boolean; checks: Check[]; recipients: number | null; audience: AudienceCount | null };
export type AudienceAsk = Pick<SendingDraft, 'stream' | 'listId' | 'audience' | 'holdoutPercent'>;
export type EventName = { name: string; params: Record<string, string[]>; firstUsedAt: string; lastUsedAt: string };
export type SendingReport = Omit<Report, 'kind' | 'waves'> & {
  variants: { value: string; name: string | null; figures: Figures; rates: RateValues }[] | null;
  leftOut: Record<string, number> | null;
  followUps: { id: string; name: string; state: SendingState; followsId: string; what: FollowUp; startedAt: string | null; figures: Figures; rates: RateValues }[] | null;
};

/** What a person confirms with an act that makes messages leave. */
export type Confirmed = { confirmRecipientCount?: number; revision?: number; promotesNothing?: boolean; hadLeft?: boolean };

const at = (databaseId: string, path: string) => `/v1/email-databases/${databaseId}${path}`;
const send = <T>(id: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => request<T>(at(id, path), { method, ...(body === undefined ? {} : { body }) });
const query = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();
  return search ? `?${search}` : '';
};

/** An issue and a campaign are read, saved and copied at addresses of their own, and sent at the same ones. */
const own = (id: string) => `/${isIssue(id) ? 'issues' : 'campaigns'}/${id}`;
/** EM-470: what the newsletter of an issue gives it, which a read shows and a save refuses. */
function written<T extends object>(id: string, body: T): Partial<T> {
  if (!isIssue(id)) return body;
  const { stream: _, listId: __, senderId: ___, senderName: ____, brandId: _____, newsletter: ______, ...rest } = body as Record<string, unknown>;
  return rest as Partial<T>;
}

export const sendingsApi = {
  campaigns: (id: string, ask: { state?: string; listId?: string; search?: string; archived?: string; from?: string; to?: string; cursor?: string | undefined; limit: number }) =>
    request<{ campaigns: SendingListed[]; nextCursor: string | null }>(at(id, `/campaigns${query({ ...ask, limit: String(ask.limit) })}`)),
  create: (id: string, body: SendingChange & { name: string; templateId?: string }) => send<Sending>(id, 'POST', '/campaigns', body),
  read: (id: string, sendingId: string) => request<Sending>(at(id, own(sendingId))),
  save: (id: string, sendingId: string, body: SendingChange & { revision: number; pausedUntil?: string | null; slug?: string; public?: boolean }) => send<Sending>(id, 'PATCH', own(sendingId), written(sendingId, body)),
  /** `report`: of an issue that was sent, whose report stays without it (EM-477). */
  remove: (id: string, sendingId: string, report = false) => send<{ deleted: boolean; followUps: number }>(id, 'DELETE', `${own(sendingId)}${report ? '?report=true' : ''}`),
  duplicate: (id: string, sendingId: string) => send<Sending>(id, 'POST', `${own(sendingId)}/duplicate`),
  archive: (id: string, campaignId: string, archived: boolean) => send<Sending>(id, 'POST', `/campaigns/${campaignId}/archive`, { archived }),
  audience: (id: string, campaignId: string, body: AudienceAsk, signal?: AbortSignal) =>
    request<AudienceCount & { contacts: { id: string; address: string }[] }>(at(id, `/campaigns/${campaignId}/audience`), { method: 'POST', body, ...(signal ? { signal } : {}) }),

  preflight: (id: string, sendingId: string, of: 'draft' | 'version', leaves?: string) => send<Preflight>(id, 'POST', `/sendings/${sendingId}/preflight`, { of, ...(leaves ? { at: leaves } : {}) }),
  test: (id: string, sendingId: string, body: { to: string[]; language?: string; variant?: 'a' | 'b'; contactId?: string }) => send<{ messages: { id: string; to: string; state: 'queued' | 'skipped' }[] }>(id, 'POST', `/sendings/${sendingId}/test`, body),
  send: (id: string, sendingId: string, body: Confirmed) => send<Sending>(id, 'POST', `/sendings/${sendingId}/send`, body),
  schedule: (id: string, sendingId: string, body: Confirmed & { local: string; timezone: string }) => send<Sending>(id, 'PUT', `/sendings/${sendingId}/schedule`, body),
  unschedule: (id: string, sendingId: string, hadLeft?: false) => send<Sending>(id, 'DELETE', `/sendings/${sendingId}/schedule${hadLeft === false ? '?hadLeft=false' : ''}`),
  update: (id: string, sendingId: string, body: Confirmed) => send<Sending>(id, 'POST', `/sendings/${sendingId}/update-scheduled`, body),
  confirm: (id: string, sendingId: string, body: Confirmed) => send<Sending>(id, 'POST', `/sendings/${sendingId}/confirm`, body),
  release: (id: string, sendingId: string, body: Pick<Confirmed, 'confirmRecipientCount' | 'promotesNothing'> & { people?: number; percent?: number; wave: number }) => send<Sending>(id, 'POST', `/sendings/${sendingId}/release`, body),
  hold: (id: string, sendingId: string, wave: number | null) => send<Sending>(id, 'POST', `/sendings/${sendingId}/hold`, { wave }),
  choose: (id: string, sendingId: string, body: { winner: 'a' | 'b'; promotesNothing?: boolean }) => send<Sending>(id, 'POST', `/sendings/${sendingId}/choose-variant`, body),
  retry: (id: string, sendingId: string, body: Pick<Confirmed, 'confirmRecipientCount' | 'promotesNothing'> & { mayReceiveTwice?: boolean }) =>
    send<Sending & { retried: { queued: number; contentRemoved: number; unknown: number; beingRepeated: number } }>(id, 'POST', `/sendings/${sendingId}/retry-failures`, body),
  followUp: (id: string, sendingId: string, body: { what: FollowUp; mayReceiveTwice?: boolean; excludeCause?: boolean }) => send<Sending>(id, 'POST', `/sendings/${sendingId}/follow-up`, body),
  pause: (id: string, sendingId: string) => send<Sending>(id, 'POST', `/sendings/${sendingId}/pause`, {}),
  resume: (id: string, sendingId: string, body: { promotesNothing?: boolean }) => send<Sending>(id, 'POST', `/sendings/${sendingId}/resume`, body),
  stop: (id: string, sendingId: string) => send<Sending>(id, 'POST', `/sendings/${sendingId}/stop`),

  eventNames: (id: string) => request<{ events: EventName[] }>(at(id, '/event-names')).then((answer) => answer.events),
  /** EM-202: the messages of the test connection are a side of their own. A campaign leaves by one or the other: the one that has its messages. */
  report: async (id: string, sendingId: string): Promise<SendingReport> => {
    const real = await request<SendingReport>(at(id, `/reports/${nounOf(sendingId).one}/${sendingId}`));
    return real.messagesOnTheOtherSide > 0 && !real.figures.recipients ? request<SendingReport>(at(id, `/reports/${nounOf(sendingId).one}/${sendingId}?test=true`)) : real;
  },
  exportHref: (id: string, what: 'people' | 'report', sendingId: string, format: 'csv' | 'json', test: boolean) => at(id, `/export/${what}${query({ format, sending: sendingId, ...(what === 'report' ? { kind: nounOf(sendingId).one, ...(test ? { test: 'true' } : {}) } : {}) })}`),
};

// --- What a page computes of one -------------------------------------------------------------

/** Everybody drawn who receives something: what a percentage is of. */
export const receiving = ({ audience, confirmedCount }: Pick<SendingSummary, 'audience' | 'confirmedCount'>): number => (audience ? audience.size - audience.heldOut : (confirmedCount ?? 0));
export const releasedPeople = ({ waves }: Pick<Sending, 'waves'>): number => waves.reduce((sum, { people }) => sum + people, 0);
/** One whose people are drawn, or are about to be: what is written of it is fixed (EM-604). */
export const hasStarted = ({ state, audience }: Pick<SendingSummary, 'state' | 'audience'>): boolean => state === 'sending' || state === 'paused' || (state === 'held' && audience !== null);
export const isOver = ({ state }: Pick<SendingSummary, 'state'>): boolean => state === 'sent' || state === 'stopped' || state === 'failed';

/** What version B says, A being the content: what a preview and a test message show of it (EM-617). */
export function contentOfB(content: Content, test: SendingTest | null): Content {
  if (test?.what === 'content') return test.b.content;
  if (test?.what !== 'subject') return content;
  return Object.fromEntries(Object.entries(content).map(([language, edition]) => [language, { ...edition, subject: test.b.subjects[language] || edition.subject }]));
}

/** The number that the server has now, of a refusal that says the one confirmed is another. */
export function countNow(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== 'recipient_count_mismatch') return null;
  const now = Number(error.details.find(({ path }) => path === 'confirmRecipientCount')?.message);
  return Number.isInteger(now) ? now : null;
}
/** No answer came, or none that Inlet wrote: what was asked may be done. */
export const isLost = (error: unknown): boolean => !(error instanceof ApiError) || error.status >= 500;
/** It may be done all the same, or somebody saved before it: what the server holds says which. */
export const isInDoubt = (error: unknown): boolean => isLost(error) || (error instanceof ApiError && error.code === 'stale_revision');

/** EM-227: all connections together, and what each keeps for transactional messages. */
const MOST_A_SECOND = 400;
const KEPT = 0.9;
/** What is left today for marketing and service messages. Infinity: no quota. */
export function quotaLeft({ capabilities, usageToday }: Pick<Connection, 'capabilities' | 'usageToday'>): number {
  const { messages } = capabilities.daily;
  return messages === null ? Infinity : Math.max(0, Math.floor(messages * KEPT) - usageToday);
}
/** How long the provider takes for so many, at the rate of the connection: seconds at least, whole days once the quota is used up. */
export function timeToSend(people: number, connection: Pick<Connection, 'capabilities' | 'usageToday'>): { seconds: number; days: number } {
  const { rate, daily } = connection.capabilities;
  const perSecond = Math.min(MOST_A_SECOND, (rate.messages ?? Infinity) * KEPT);
  const beyond = Math.max(0, people - quotaLeft(connection));
  return { seconds: Math.ceil(people / perSecond), days: daily.messages === null || beyond === 0 ? 0 : Math.ceil(beyond / Math.max(1, Math.floor(daily.messages * KEPT))) };
}
