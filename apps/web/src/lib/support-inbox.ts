import { useSyncExternalStore } from 'react';
import type { SupportState, SupportView, TagColor } from '@inlet/shared/support-core';
import { ApiError, query, request as fetchApi } from '@/lib/api';

/** The inbox of a support database (Customer Support 7.2): what the API answers, and what a member does there. */

export type SupportImage = { id: string; name: string; width: number; height: number };
export type SupportRequester = { id: string; name: string | null; email: string | null; emailCertainty: 'claimed' | 'vouched' | null; userId: string | null; userIdVerified: boolean };
export type SupportConversationRow = {
  id: string;
  number: number;
  subject: string;
  state: SupportState;
  stateSince: string;
  priority: 'normal' | 'urgent';
  source: 'app' | 'team' | 'backend';
  /** SU-074: where a backend says it comes from. */
  sourceLabel: string | null;
  language: string | null;
  appVersion: string | null;
  snoozedUntil: string | null;
  snoozedUntilReply: boolean;
  /** SU-124: since when the person waits for an answer. */
  awaitingSince: string | null;
  filteredReason: string | null;
  filteredAt: string | null;
  createdAt: string;
  lastEntryAt: string;
  assignee: { id: string; name: string } | null;
  requester: SupportRequester;
  tags: { id: string; name: string; color: TagColor }[];
  lastMessage: { kind: 'message' | 'reply'; line: string; leaving: boolean } | null;
  proposal: { stale: boolean } | null;
  unread: boolean | null;
  presence: { userId: string; writing: boolean }[];
};
export type SupportEntry = {
  id: string;
  position: number;
  kind: 'message' | 'reply' | 'note' | 'activity';
  createdAt: string;
  author: { kind: 'person' | 'user' | 'key' | 'inlet'; id: string | null; name: string | null };
  /** Of a reply: the name the person sees. */
  shownName: string | null;
  preparedByLabel: string | null;
  text: string | null;
  markdown: string | null;
  /** Of a reply. `leaving`: its author can still take it back. */
  status: 'leaving' | 'sent' | 'read' | null;
  leavesAt: string | null;
  activity: { kind: string; details: Record<string, unknown> } | null;
  attachments: SupportImage[];
};
export type SupportProposal = { markdown: string; reason: string | null; author: { kind: 'user' | 'key'; id: string; name: string | null }; createdAt: string; stale: boolean };
/** Section 9.2. */
export type SupportContext = Partial<{ platform: string | null; os: { name?: string | null; version?: string | null } | null; app: { version?: string | null; build?: string | null; id?: string | null } | null }>;
export type SupportConversation = Omit<SupportConversationRow, 'proposal'> & {
  mergedFrom: { id: string; number: number } | null;
  /** SU-013: the earlier conversation it follows. */
  continues: string | null;
  firstContext: SupportContext | null;
  latestContext: SupportContext | null;
  attributes: Record<string, unknown>;
  requester: SupportRequester & { deviceId: string | null; installationId: string | null; sessionId: string | null };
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
/** SU-110. The channel is left out: there is one. */
export type SupportFilter = { tag?: string; assigneeId?: string; priority?: string; state?: string; language?: string; appVersion?: string; from?: string; to?: string };
export type SupportBulkChange = {
  state?: 'open' | 'waiting' | 'solved';
  assigneeId?: string | null;
  tags?: { add?: string[]; remove?: string[] };
  snooze?: { until: string } | { untilReply: true } | null;
};
export type SupportChange = SupportBulkChange & { priority?: 'normal' | 'urgent'; subject?: string };
export type SupportThen = 'wait' | 'solve';
type Sent = { then: SupportThen; lastSeen: number; assign: boolean };
export type SupportReplyBody = Sent & { markdown: string; attachmentIds: string[] };
/** `createdAt` is of the proposal that was read. Without a text, it goes as it is. */
export type SupportProposalBody = Sent & { markdown?: string; createdAt: string };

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
  imageHref: (databaseId: string, id: string) => `${base(databaseId)}/attachments/${id}`,
  markRead: (databaseId: string, id: string, position: number) => request<void>(`${at(databaseId, id)}/read`, { method: 'POST', body: { position } }),
  present: (databaseId: string, id: string, writing: boolean) => request<void>(`${at(databaseId, id)}/presence`, { method: 'POST', body: { writing } }),
  absent: (databaseId: string, id: string) => request<void>(`${at(databaseId, id)}/presence`, { method: 'DELETE', keepalive: true }),
  start: (databaseId: string, body: { userId: string; subject: string; markdown: string }, as: string, key: string) =>
    request<{ conversationId: string; entryId: string }>(`${base(databaseId)}/conversations`, { method: 'POST', body: { from: 'team', ...body }, as, headers: { 'idempotency-key': key } }),
  reply: (databaseId: string, id: string, body: SupportReplyBody, as: string, key: string) => request<SupportEntry>(`${at(databaseId, id)}/replies`, { method: 'POST', body, as, headers: { 'idempotency-key': key } }),
  takeBack: (databaseId: string, id: string, entryId: string) => request<{ markdown: string; attachments: SupportImage[] }>(`${at(databaseId, id)}/replies/${entryId}/undo`, { method: 'POST' }),
  note: (databaseId: string, id: string, body: { markdown: string; attachmentIds: string[]; mentions: string[] }, as: string) => request<SupportEntry>(`${at(databaseId, id)}/notes`, { method: 'POST', body, as }),
  /** An empty text removes it. */
  saveDraft: (databaseId: string, id: string, body: { kind: 'reply' | 'note'; markdown: string }, as: string) => request<void>(`${at(databaseId, id)}/draft`, { method: 'PUT', body, as, keepalive: body.markdown.length < 15_000 }),
  sendProposal: (databaseId: string, id: string, body: SupportProposalBody, as: string, key: string) => request<SupportEntry>(`${at(databaseId, id)}/proposal/send`, { method: 'POST', body, as, headers: { 'idempotency-key': key } }),
  discardProposal: (databaseId: string, id: string) => request<void>(`${at(databaseId, id)}/proposal`, { method: 'DELETE' }),
  upload: (databaseId: string, file: File, as: string) => {
    const body = new FormData();
    body.append('file', file);
    return request<SupportImage>(`${base(databaseId)}/uploads`, { method: 'POST', body, as });
  },
  change: (databaseId: string, id: string, body: SupportChange) => request<void>(at(databaseId, id), { method: 'PATCH', body }),
  changeMany: (databaseId: string, ids: string[], change: SupportBulkChange & { spam?: true }) => request<{ changed: number; refused: { id: string; code: string }[] }>(`${base(databaseId)}/conversations/bulk`, { method: 'POST', body: { ids, change } }),
  merge: (databaseId: string, id: string, into: string) => request<void>(`${at(databaseId, id)}/merge`, { method: 'POST', body: { into } }),
  remove: (databaseId: string, id: string, confirm: string) => request<void>(at(databaseId, id), { method: 'DELETE', body: { confirm } }),
  spam: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/spam`, { method: 'POST' }),
  restore: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/restore`, { method: 'POST' }),
  block: (databaseId: string, body: { kind: 'device' | 'user'; value: string; note: string | null }) => request<unknown>(`${base(databaseId)}/blocks`, { method: 'POST', body }),
};
