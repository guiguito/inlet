import type { SupportState, SupportView, TagColor } from '@inlet/shared/support-core';
import { query, request } from '@/lib/api';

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
  start: (databaseId: string, body: { userId: string; subject: string; markdown: string }) => request<{ conversationId: string }>(`${base(databaseId)}/conversations`, { method: 'POST', body: { from: 'team', ...body } }),
  reply: (databaseId: string, id: string, body: { markdown: string; attachmentIds: string[]; then: SupportThen; lastSeen: number; assign: boolean }) => request<SupportEntry>(`${at(databaseId, id)}/replies`, { method: 'POST', body }),
  takeBack: (databaseId: string, id: string, entryId: string) => request<{ markdown: string; attachments: SupportImage[] }>(`${at(databaseId, id)}/replies/${entryId}/undo`, { method: 'POST' }),
  note: (databaseId: string, id: string, body: { markdown: string; attachmentIds: string[]; mentions: string[] }) => request<SupportEntry>(`${at(databaseId, id)}/notes`, { method: 'POST', body }),
  /** An empty text removes it. */
  saveDraft: (databaseId: string, id: string, body: { kind: 'reply' | 'note'; markdown: string }) => request<void>(`${at(databaseId, id)}/draft`, { method: 'PUT', body, keepalive: body.markdown.length < 15_000 }),
  sendProposal: (databaseId: string, id: string, body: { markdown?: string; then: SupportThen; lastSeen: number; assign: boolean; createdAt: string }) => request<SupportEntry>(`${at(databaseId, id)}/proposal/send`, { method: 'POST', body }),
  discardProposal: (databaseId: string, id: string) => request<void>(`${at(databaseId, id)}/proposal`, { method: 'DELETE' }),
  upload: (databaseId: string, file: File) => {
    const body = new FormData();
    body.append('file', file);
    return request<SupportImage>(`${base(databaseId)}/uploads`, { method: 'POST', body });
  },
  change: (databaseId: string, id: string, body: SupportChange) => request<void>(at(databaseId, id), { method: 'PATCH', body }),
  changeMany: (databaseId: string, ids: string[], change: SupportBulkChange & { spam?: true }) => request<{ changed: number; refused: { id: string; code: string }[] }>(`${base(databaseId)}/conversations/bulk`, { method: 'POST', body: { ids, change } }),
  merge: (databaseId: string, id: string, into: string) => request<void>(`${at(databaseId, id)}/merge`, { method: 'POST', body: { into } }),
  remove: (databaseId: string, id: string, confirm: string) => request<void>(at(databaseId, id), { method: 'DELETE', body: { confirm } }),
  spam: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/spam`, { method: 'POST' }),
  restore: (databaseId: string, id: string) => request<unknown>(`${at(databaseId, id)}/restore`, { method: 'POST' }),
  block: (databaseId: string, body: { kind: 'device' | 'user'; value: string; note: string | null }) => request<unknown>(`${base(databaseId)}/blocks`, { method: 'POST', body }),
};
