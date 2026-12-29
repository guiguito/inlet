import { useSyncExternalStore } from 'react';
import type { ClientAttachment, SupportState, SupportView, TagColor } from '@inlet/shared/support-core';
import { ApiError, query, request as fetchApi, type CrashDatabase, type CrashGroup, type CrashGroupState } from '@/lib/api';
import type { MessageState } from '@/lib/email-messages';

/** The inbox of a support database (Customer Support 7.2): what the API answers, and what a member does there. */

export type SupportImage = { id: string; name: string; width: number; height: number };
/** SU-060. `type`: what its bytes are, null when nobody knows. */
export type SupportFile = Omit<ClientAttachment, 'width' | 'height'> & (Pick<SupportImage, 'width' | 'height'> | { width: null; height: null });
export const isImage = (file: SupportFile): file is SupportFile & SupportImage => file.width !== null;
export type SupportRequester = { id: string; name: string | null; email: string | null; emailCertainty: 'claimed' | 'vouched' | 'verified' | null; userId: string | null; userIdVerified: boolean };
export type SupportConversationRow = {
  id: string;
  number: number;
  subject: string;
  state: SupportState;
  stateSince: string;
  priority: 'normal' | 'urgent';
  source: 'app' | 'team' | 'backend' | 'email' | 'submission';
  /** SU-074: where a backend says it comes from. */
  sourceLabel: string | null;
  language: string | null;
  appVersion: string | null;
  snoozedUntil: string | null;
  snoozedUntilReply: boolean;
  /** SU-015: the crash group it waits for. Its words are among the conversation's links, for who can read it. */
  snoozedGroup: string | null;
  /** SU-124: since when the person waits for an answer. */
  awaitingSince: string | null;
  /** SU-124: they have waited for longer than the reply target. */
  isLate: boolean;
  filteredReason: string | null;
  filteredAt: string | null;
  createdAt: string;
  lastEntryAt: string;
  assignee: { id: string; name: string } | null;
  requester: SupportRequester;
  tags: { id: string; name: string; color: TagColor }[];
  lastMessage: { kind: 'message' | 'reply'; line: string; leaving: boolean; /** Of one that came by email. */ email: MailSender | null } | null;
  proposal: { stale: boolean } | null;
  unread: boolean | null;
  presence: { userId: string; writing: boolean }[];
};
/** Who sent a message that came by email: `verified` by their provider, and part of the conversation or not (SU-055, SU-057). */
export type MailSender = { verified: boolean; sender: string | null; partOfConversation: boolean };
export type MailEntry = MailSender & {
  shownToPerson: boolean;
  automatic: boolean;
  /** `text` is then Inlet's, and not the sender's. */
  fault: 'unreadable' | 'lost' | null;
  /** All of it is folded: `blocked` or `spam` (SU-063). */
  folded: string | null;
  subject: string | null;
  foldedText: string | null;
  cc: string[];
  leftOut: { name: string; reason: string }[];
  hasHtml: boolean;
  hasOriginal: boolean;
};
export type SupportDelivery = { participantId: string; state: 'waiting' | 'sent' | 'delivered' | 'bounced' | 'failed' | 'unknown' | 'canceled'; reason: string | null; /** Where it went. Null: in no message, or no longer known. */ address: string | null; /** It went through the test connection. */ test: boolean; stateAt: string; readAt: string | null };
/** SU-058: the person first, then whom a member added, those who were removed included. */
export type SupportParticipant = {
  id: string;
  isRequester: boolean;
  name: string | null;
  email: string | null;
  emailCertainty: SupportRequester['emailCertainty'];
  givenByMember: boolean;
  addedByUserId: string | null;
  addedAt: string | null;
  removedAt: string | null;
  /** SU-017: a second row of somebody who goes on by the other. */
  merged: boolean;
};
/** SU-065, SU-068: whom a reply would reach now, the person first. */
export type SupportReach = {
  /** Of the last entry it takes into account. */
  position: number;
  problem: { code: string; message: string } | null;
  /** Restored from a backup, here or in the email database, and not released. */
  held: boolean;
  participants: { participantId: string; app: boolean; email: { address: string; certainty: NonNullable<SupportRequester['emailCertainty']>; suppressed: string | null; when: 'now' | 'if_unread' } | null }[];
};
export type SupportEntry = {
  id: string;
  position: number;
  kind: 'message' | 'reply' | 'note' | 'activity';
  createdAt: string;
  author: { kind: 'person' | 'user' | 'key' | 'inlet'; id: string | null; name: string | null };
  /** Of a reply: the name the person sees. */
  shownName: string | null;
  /** Of a message that came by email. */
  email: MailEntry | null;
  /** SU-068. Of a reply: how it stands by email with each it is sent to. */
  deliveries: SupportDelivery[];
  preparedByLabel: string | null;
  text: string | null;
  markdown: string | null;
  /** Of a reply. `leaving`: its author can still take it back. */
  status: 'leaving' | 'sent' | 'read' | null;
  leavesAt: string | null;
  activity: { kind: string; details: Record<string, unknown> } | null;
  attachments: SupportFile[];
};
export type SupportProposal = { markdown: string; reason: string | null; author: { kind: 'user' | 'key'; id: string; name: string | null }; createdAt: string; stale: boolean };
/** Section 9.2. */
export type SupportContext = Partial<{ platform: string | null; os: { name?: string | null; version?: string | null } | null; app: { version?: string | null; build?: string | null; id?: string | null } | null }>;
/** SU-125: what was answered to “Did this solve your problem?”, one for each solution. `email`: by the link of an email. */
export type SupportRating = { solution: string; answer: 'yes' | 'no'; comment: string | null; by: 'app' | 'email'; createdAt: string; changedAt: string };
export type SupportConversation = Omit<SupportConversationRow, 'proposal'> & {
  ratings: SupportRating[];
  mergedFrom: { id: string; number: number } | null;
  /** SU-013: the earlier conversation it follows. */
  continues: string | null;
  firstContext: SupportContext | null;
  latestContext: SupportContext | null;
  attributes: Record<string, unknown>;
  requester: SupportRequester & { deviceId: string | null; installationId: string | null; sessionId: string | null };
  participants: SupportParticipant[];
  entries: SupportEntry[];
  /** Where to read the entries before these. Null when there are none. */
  before: number | null;
  /** SU-112: the last position the reader marked as read. */
  readTo: number | null;
  proposal: SupportProposal | null;
  draft: { kind: 'reply' | 'note'; markdown: string; updatedAt: string } | null;
};
export type SupportConversationPage = { conversations: SupportConversationRow[]; nextCursor: string | null };
export type SupportConversationList = SupportConversationPage & { counts: Record<SupportView, number> };
/** SU-110. */
export type SupportFilter = { channel?: string; tag?: string; assigneeId?: string; priority?: string; state?: string; language?: string; appVersion?: string; from?: string; to?: string; /** CR-122: linked to this crash group, and with `waits` those that wait for it alone. */ crashGroupId?: string; waits?: 'true' };
export type SupportBulkChange = {
  state?: 'open' | 'waiting' | 'solved';
  assigneeId?: string | null;
  tags?: { add?: string[]; remove?: string[] };
  snooze?: { until: string } | { untilReply: true } | { crashGroupId: string } | null;
};
export type SupportChange = SupportBulkChange & { priority?: 'normal' | 'urgent'; subject?: string };
export type SupportThen = 'wait' | 'solve';
type Sent = { then: SupportThen; lastSeen: number; assign: boolean };
export type SupportReplyBody = Sent & { markdown: string; attachmentIds: string[] };
/** `createdAt` is of the proposal that was read. Without a text, it goes as it is. */
export type SupportProposalBody = Sent & { markdown?: string; createdAt: string };

// --- What else Inlet knows of the person (SU-072, SU-100 to SU-103) --------------------------------

/** SU-072. Who cannot read the crash database learns that there is a link, and of what no word. */
export type CrashLink = { groupId: string; linkedAt: string } & (
  | { readable: true; crashDatabaseId: string; crashDatabaseName: string; title: string; state: CrashGroupState; resolvedIn: string | null }
  | { readable: false; deleted: boolean }
);
export type FoundBy = { kind: 'user' | 'installation' | 'session' | 'address' | 'device'; proof: 'verified' | 'vouched' | 'claimed' };
type Part<Item> = { /** What the head of the part warns of (SU-103). */ claimed: FoundBy['kind'][]; items: Item[] };
type DatabasesPart<Database> = Omit<Part<never>, 'items'> & { databases: (Database & { id: string; name: string })[] };
export type ContextParts = {
  conversations: Part<{ id: string; number: number; subject: string; state: SupportState; lastEntryAt: string; foundBy: FoundBy[] }>;
  crashes: Part<{ crashDatabaseId: string; crashDatabaseName: string; groupId: string; title: string; state: CrashGroupState; resolvedIn: string | null; reports: number; lastReceivedAt: string; by: FoundBy[]; linked: boolean }>;
  submissions: Part<{ feedbackDatabaseId: string; feedbackDatabaseName: string; submissionId: string; receivedAt: string; firstTextAnswer: string | null; by: FoundBy[] }> & {
    /** SU-070. The database is named to who can read it. */
    openedFrom: { submissionId: string; readable: boolean; deleted: boolean; feedbackDatabaseId: string | null; feedbackDatabaseName: string | null }[];
  };
  usage: DatabasesPart<{
    /** `partial`: all but the older events. `unavailable`: no answer, which is not nobody: that is `ok` without a profile. */
    answer: 'ok' | 'partial' | 'unavailable';
    profile: { installationId: string; userId: string | null; installations: number; platform: string | null; platformVersion: string | null; appVersion: string | null; country: string | null; firstSeen: string | null; lastSeen: string | null } | null;
    /** `screen`: of `screen_viewed`, as the application named it. */
    events: { name: string; at: string; screen: string | null }[];
    by: FoundBy[];
  }>;
  email: DatabasesPart<{ contact: { id: string; address: string } | null; messages: { id: string; sendingKind: string; subject: string | null; state: MessageState; storeContent: boolean; contentRemovedAt: string | null; at: string }[]; suppressed: boolean; by: FoundBy[] }>;
  config: DatabasesPart<{ version: number; parameters: { key: string; value: unknown; defaultValue: unknown; condition: string | null }[] }> & { country: string | null; computedAt: string };
};
export type PartName = keyof ContextParts;
/** Past this a request is given up: the browser has six connections to a server, and the inbox needs some of them. */
const PART_MS = 10_000;
const within = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(PART_MS)]);

// --- Whose page this is ----------------------------------------------------------------------------

/** `ended`: nobody is signed in any more. `another`: somebody else is, from another tab of the browser. */
export type SessionState = 'here' | 'ended' | 'another';
let reader: string | null = null;
let session: SessionState = 'here';
const listeners = new Set<() => void>();
function setSession(state: SessionState): void {
  if (session === state) return;
  session = state;
  for (const listener of listeners) listener();
}
/** Every request of the inbox says for whom it is made, and is refused under anybody else's session. */
export function actAs(userId: string): void {
  if (reader === userId) return;
  reader = userId;
  session = 'here';
}
export const useSessionState = (): SessionState => useSyncExternalStore((listener) => (listeners.add(listener), () => void listeners.delete(listener)), () => session);
export const isSessionError = (error: unknown): boolean => error instanceof ApiError && (error.code === 'unauthenticated' || error.code === 'signed_in_as_another');

type Options = NonNullable<Parameters<typeof fetchApi>[1]>;
async function request<T>(path: string, { as = reader, headers, ...options }: Options & { as?: string | null } = {}): Promise<T> {
  try {
    const answer = await fetchApi<T>(path, { ...options, headers: { ...headers, ...(as ? { 'inlet-as': as } : {}) } });
    if (as === reader) setSession('here');
    return answer;
  } catch (error) {
    if (as === reader && isSessionError(error)) setSession((error as ApiError).code === 'unauthenticated' ? 'ended' : 'another');
    throw error;
  }
}

const base = (databaseId: string) => `/v1/support-databases/${databaseId}`;
const at = (databaseId: string, id: string) => `${base(databaseId)}/conversations/${encodeURIComponent(id)}`;

export const inboxApi = {
  list: (databaseId: string, page: SupportFilter & { view: SupportView; cursor?: string | undefined; limit: number }) => request<SupportConversationList>(`${base(databaseId)}/conversations?${query(page)}`),
  search: (databaseId: string, body: { query: string; in: 'inbox' | 'filtered'; cursor?: string | undefined; limit: number }) => request<SupportConversationPage>(`${base(databaseId)}/conversations/search`, { method: 'POST', body }),
  /** By its ID or its number. */
  read: (databaseId: string, id: string, before?: number) => request<SupportConversation>(`${at(databaseId, id)}?${query({ before })}`),
  exportHref: (databaseId: string, format: 'csv' | 'json', filter: SupportFilter & { view?: SupportView } = {}) => `${base(databaseId)}/export?${query({ view: 'all', ...filter, format })}`,
  /** Of any attachment. One that is not an image is a download, and is never opened here. */
  imageHref: (databaseId: string, id: string) => `${base(databaseId)}/attachments/${id}`,
  markRead: (databaseId: string, id: string, position: number) => request<void>(`${at(databaseId, id)}/read`, { method: 'POST', body: { position } }),
  present: (databaseId: string, id: string, writing: boolean) => request<void>(`${at(databaseId, id)}/presence`, { method: 'POST', body: { writing } }),
  absent: (databaseId: string, id: string) => request<void>(`${at(databaseId, id)}/presence`, { method: 'DELETE', keepalive: true }),
  start: (databaseId: string, body: ({ userId: string } | { email: string }) & { subject: string; markdown: string }, as: string, key: string) =>
    request<{ conversationId: string; entryId: string }>(`${base(databaseId)}/conversations`, { method: 'POST', body: { from: 'team', ...body }, as, headers: { 'idempotency-key': key } }),
  reply: (databaseId: string, id: string, body: SupportReplyBody, as: string, key: string) => request<SupportEntry>(`${at(databaseId, id)}/replies`, { method: 'POST', body, as, headers: { 'idempotency-key': key } }),
  takeBack: (databaseId: string, id: string, entryId: string) => request<{ markdown: string; attachments: SupportFile[] }>(`${at(databaseId, id)}/replies/${entryId}/undo`, { method: 'POST' }),
  note: (databaseId: string, id: string, body: { markdown: string; attachmentIds: string[]; mentions: string[] }, as: string) => request<SupportEntry>(`${at(databaseId, id)}/notes`, { method: 'POST', body, as }),
  /** An empty text removes it. */
  saveDraft: (databaseId: string, id: string, body: { kind: 'reply' | 'note'; markdown: string }, as: string) => request<void>(`${at(databaseId, id)}/draft`, { method: 'PUT', body, as, keepalive: body.markdown.length < 15_000 }),
  sendProposal: (databaseId: string, id: string, body: SupportProposalBody, as: string, key: string) => request<SupportEntry>(`${at(databaseId, id)}/proposal/send`, { method: 'POST', body, as, headers: { 'idempotency-key': key } }),
  discardProposal: (databaseId: string, id: string) => request<void>(`${at(databaseId, id)}/proposal`, { method: 'DELETE' }),
  upload: (databaseId: string, file: File, as: string) => {
    const body = new FormData();
    body.append('file', file);
    return request<SupportFile>(`${base(databaseId)}/uploads`, { method: 'POST', body, as });
  },
  change: (databaseId: string, id: string, body: SupportChange) => request<void>(at(databaseId, id), { method: 'PATCH', body }),
  changeMany: (databaseId: string, ids: string[], change: SupportBulkChange & { spam?: true }) => request<{ changed: number; refused: { id: string; code: string }[] }>(`${base(databaseId)}/conversations/bulk`, { method: 'POST', body: { ids, change } }),
  links: (databaseId: string, id: string, signal?: AbortSignal) => request<{ links: CrashLink[] }>(`${at(databaseId, id)}/links`, signal ? { signal: within(signal) } : {}),
  link: (databaseId: string, id: string, body: { crashDatabaseId: string; groupId: string }) => request<{ links: CrashLink[] }>(`${at(databaseId, id)}/links`, { method: 'POST', body }),
  unlink: (databaseId: string, id: string, groupId: string) => request<void>(`${at(databaseId, id)}/links/${encodeURIComponent(groupId)}`, { method: 'DELETE' }),
  context: <Name extends PartName>(databaseId: string, id: string, part: Name, country: string | undefined, signal: AbortSignal) =>
    request<ContextParts[Name]>(`${at(databaseId, id)}/context/${part}?${query({ country })}`, { signal: within(signal) }),
  /**
   * The crash databases of a project, and the groups of one, for whoever links. Their routes do not read `Inlet-As`: what
   * they answered is given only once a route that does has said, afterwards, that this member is still the one signed in.
   */
  crashDatabases: async (databaseId: string, id: string, projectId: string, signal: AbortSignal) => {
    const databases = await fetchApi<CrashDatabase[]>(`/v1/projects/${projectId}/crash-databases`, { signal });
    await inboxApi.links(databaseId, id, signal);
    return databases;
  },
  crashGroups: async (databaseId: string, id: string, crashDatabaseId: string, page: { q?: string | undefined; limit: number }, signal: AbortSignal) => {
    const found = await fetchApi<{ groups: CrashGroup[]; total: number }>(`/v1/crash-databases/${crashDatabaseId}/groups?${query(page)}`, { signal });
    await inboxApi.links(databaseId, id, signal);
    return found;
  },
  /** `personMayReadAll`: refused with `confirmation_mismatch`, and the warning to show, until it is true (SU-017, SU-032). */
  merge: (databaseId: string, id: string, into: string, personMayReadAll: boolean) => request<void>(`${at(databaseId, id)}/merge`, { method: 'POST', body: { into, personMayReadAll } }),
  attach: (databaseId: string, id: string, userId: string, personMayReadAll: boolean) => request<void>(`${at(databaseId, id)}/attach`, { method: 'POST', body: { userId, personMayReadAll } }),
  reach: (databaseId: string, id: string, signal?: AbortSignal) => request<SupportReach>(`${at(databaseId, id)}/reach`, signal ? { signal: within(signal) } : {}),
  addParticipant: (databaseId: string, id: string, email: string) => request<SupportParticipant>(`${at(databaseId, id)}/participants`, { method: 'POST', body: { email } }),
  changeAddress: (databaseId: string, id: string, participantId: string, email: string) => request<void>(`${at(databaseId, id)}/participants/${participantId}`, { method: 'PATCH', body: { email } }),
  removeParticipant: (databaseId: string, id: string, participantId: string) => request<void>(`${at(databaseId, id)}/participants/${participantId}`, { method: 'DELETE' }),
  sendAgain: (databaseId: string, id: string, entryId: string, body: { participantIds: string[]; mayReceiveTwice: boolean }) => request<SupportEntry>(`${at(databaseId, id)}/replies/${entryId}/resend`, { method: 'POST', body }),
  /** As a stranger wrote it: for `frameDocument` alone (SU-059). */
  html: (databaseId: string, id: string, entryId: string, signal: AbortSignal) => request<{ html: string }>(`${at(databaseId, id)}/entries/${entryId}/html`, { signal }),
  original: (databaseId: string, id: string, entryId: string) => request<Blob>(`${at(databaseId, id)}/entries/${entryId}/original`, { blob: true }),
  /** Of the email channel (SU-050), what a conversation needs. `linked` null: there is none. */
  channel: (databaseId: string) => fetchApi<{ linked: { emailDatabaseId: string; /** Null for who cannot open it. */ name: string | null; /** It delivers nothing (EM-202). */ testConnection: boolean; problems: { code: string; message: string }[] } | null }>(`${base(databaseId)}/channel`),
  remove: (databaseId: string, id: string, confirm: string) => request<void>(at(databaseId, id), { method: 'DELETE', body: { confirm } }),
  spam: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/spam`, { method: 'POST' }),
  restore: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/restore`, { method: 'POST' }),
  block: (databaseId: string, body: { kind: 'device' | 'user' | 'address' | 'domain'; value: string; note: string | null }) => request<unknown>(`${base(databaseId)}/blocks`, { method: 'POST', body }),
};
