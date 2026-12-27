import type { ImportStatus, SegmentDefinition, SegmentProblem } from '@inlet/shared/email';
import { request } from '@/lib/api';

/** The people of an email database (Email PRD 6.2 to 6.5), as the API answers them. */

export type SubscriptionState = 'pending' | 'subscribed' | 'unsubscribed';
export type SuppressionReason = 'hard_bounce' | 'complaint' | 'manual' | 'unsubscribed_all';
export type EmailSource = 'user' | 'key' | 'import' | 'bulk' | 'public_page' | 'mail_client' | 'complaint' | 'bounce' | 'provider';
export type TrackingChoice = 'unknown' | 'granted' | 'refused';
export type AttributeValue = string | number | boolean;

export type Contact = {
  id: string;
  address: string;
  userId: string | null;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  language: string | null;
  timezone: string | null;
  attributes: Record<string, AttributeValue>;
  tags: string[];
  trackingChoice: TrackingChoice;
  marketingPausedUntil: string | null;
  suppression: SuppressionReason | null;
  source: EmailSource;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ConsentRecord = {
  id: number;
  listId: string | null;
  viaListId: string | null;
  state: SubscriptionState | 'removed' | 'granted' | 'refused';
  source: EmailSource;
  placement: string | null;
  wording: string | null;
  wordingVersion: string | null;
  language: string | null;
  pageAddress: string | null;
  requestedAt: string | null;
  reason: string | null;
  importId: string | null;
  actorUserId: string | null;
  actorCredentialId: string | null;
  createdAt: string;
};

export type ContactDetail = Contact & {
  subscriptions: { listId: string; listKey: string; listName: string; public: boolean; state: SubscriptionState; since: string; source: EmailSource }[];
  consent: ConsentRecord[];
  suppressions: { reason: SuppressionReason; note: string | null; source: EmailSource; createdAt: string }[];
};

export type ContactFilter = {
  search?: string;
  list?: string;
  subscription?: SubscriptionState;
  tag?: string;
  language?: string;
  suppression?: SuppressionReason | 'any' | 'none';
  source?: EmailSource;
  segment?: string;
};

type SubscriptionChange = { state?: 'subscribed' | 'unsubscribed' | 'removed'; consent?: string; askAgain?: boolean };

export type ContactChange = {
  address?: string;
  userId?: string | null;
  moveUserId?: boolean;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  language?: string | null;
  timezone?: string | null;
  attributes?: Record<string, AttributeValue | null>;
  tags?: { set: string[] } | { add: string[]; remove: string[] };
  subscriptions?: (SubscriptionChange & { list: string })[];
  tracking?: { choice: 'granted' | 'refused'; consent?: string };
};
export type WrittenContact = { outcome: 'created' | 'updated' | 'unchanged'; contact: ContactDetail };

type TimelineDetails = Record<string, string | number | boolean | null>;
export type TimelineEntry =
  | { at: string; kind: 'message' | 'event' | 'subscription' | 'tracking'; details: TimelineDetails }
  | { at: string; kind: 'custom_event'; details: { eventId: string; name: string; params: TimelineDetails } };

export type ContactLinks = {
  userId: string | null;
  crashGroups: { crashDatabaseId: string; crashDatabaseName: string; groupId: string; title: string; reports: number; lastReceivedAt: string }[];
  submissions: { feedbackDatabaseId: string; feedbackDatabaseName: string; submissionId: string; receivedAt: string; firstTextAnswer: string | null }[];
  truncated: { crashGroups: boolean; submissions: boolean };
  profiles: { analyticsDatabaseId: string; analyticsDatabaseName: string; lastSeen: string }[];
};

export type ContactMessage = { id: string; subject: string | null; storeContent: boolean; contentRemovedAt: string | null; sendingName: string | null; sendingKind: string; stream: string; state: string; reason: string | null; test: boolean; stateAt: string; createdAt: string };

export type EmailList = {
  id: string;
  key: string;
  name: string;
  description: string;
  translations: Record<string, { name: string; description: string }>;
  senderId: string | null;
  public: boolean;
  doubleOptIn: boolean;
  /** EM-465: whoever joins receives its welcome message. */
  welcomeOn: boolean;
  alsoSubscribeTo: string[];
  /** EM-030: the newsletter that gives it its name, its description and its sender, and with which alone it is deleted. */
  newsletterId: string | null;
  counts: Record<SubscriptionState, number>;
  createdAt: string;
};
export type EmailListChange = Partial<Pick<EmailList, 'name' | 'description' | 'translations' | 'senderId' | 'public' | 'doubleOptIn' | 'welcomeOn' | 'alsoSubscribeTo' | 'key'>>;

export type EmailSender = { id: string; label: string; fromName: string; fromAddress: string; sample: boolean };

export type Segment = { id: string; name: string; description: string; definition: SegmentDefinition; problems: SegmentProblem[]; /** Those that wait for their time (EM-068). */ usedBy: { id: string; kind: 'issue' | 'campaign'; name: string }[]; createdAt: string; updatedAt: string };
export type SegmentPreview = { total: number; contacts: Contact[]; tracking: { contacts: number; acceptTracking: number; rules: { path: string; contacts: number }[] } | null };

export type Suppression = { address: string; reason: SuppressionReason; inForce: boolean; note: string | null; source: EmailSource; contactId: string | null; createdAt: string };

export type BulkAction =
  | { do: 'add_tags' | 'remove_tags'; tags: string[] }
  | { do: 'subscribe'; list: string; consent?: string }
  | { do: 'unsubscribe' | 'take_off'; list: string }
  | { do: 'delete' };
export type BulkTarget = { contactIds: string[] } | { filter: ContactFilter };
export type BulkAnswer = {
  contacts: number;
  /** With `sendConfirmations` or `sendWelcome`: how many would receive a message now (EM-151). */
  recipients: number | null;
  started: boolean;
  changed: number;
  unchanged: number;
  refused: number;
  refusals: { contactId: string; code: string; message: string }[];
  nextCursor: string | null;
};

export type ImportKind = 'contacts' | 'suppressions';
export type AttributeColumnType = 'text' | 'number' | 'boolean' | 'instant' | 'typed';
export type ImportColumn = { column: number; to: string; key?: string; type?: AttributeColumnType; list?: string };
export type EmailImport = {
  id: string;
  kind: ImportKind;
  state: 'uploaded' | 'running' | 'finished' | 'failed';
  filename: string | null;
  bytes: number;
  separator: ',' | ';' | '\t';
  records: number;
  processed: number;
  counts: { created: number; updated: number; unchanged: number; refused: number; leftAlone: number };
  listId: string | null;
  consent: string | null;
  tags: string[];
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  filesDeletedAt: string | null;
};
export type ImportPreview = { columns: { column: number; name: string; samples: string[]; proposed: ImportColumn | null }[]; rows: string[][] };
export type ImportDetail = EmailImport & { preview: ImportPreview | null };
export type ImportStart = {
  header: boolean;
  columns: ImportColumn[];
  list?: string;
  consent?: string;
  /** EM-024: ask each person instead of stating where they agreed, with the exact number of them. */
  sendConfirmations?: true;
  /** Beside a consent: those it subscribes receive the welcome message of their lists, where it is on. */
  sendWelcome?: true;
  confirmRecipientCount?: number;
  statuses?: Record<string, ImportStatus>;
  reason?: SuppressionReason;
  tags?: string[];
  trackingConsent?: string;
};
export type ImportProblem = { line: number; refused: boolean; column: string; code: string; message: string };

const at = (databaseId: string, path: string) => `/v1/email-databases/${databaseId}${path}`;
const query = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();
  return search ? `?${search}` : '';
};

/** An address, and a search that may hold one, travels in a body only: a query string is in every log. */
export const emailApi = {
  searchContacts: (id: string, body: ContactFilter & { sort?: 'created' | 'lastMessage'; limit?: number; cursor?: string | undefined }, signal?: AbortSignal) =>
    request<{ contacts: Contact[]; total: number; nextCursor: string | null }>(at(id, '/contacts/search'), { method: 'POST', body, ...(signal ? { signal } : {}) }),
  findContact: (id: string, address: string) => request<ContactDetail>(at(id, '/contacts/find'), { method: 'POST', body: { address } }),
  createContact: (id: string, body: ContactChange) => request<WrittenContact>(at(id, '/contacts'), { method: 'POST', body }),
  contact: (id: string, contactId: string) => request<ContactDetail>(at(id, `/contacts/${contactId}`)),
  changeContact: (id: string, contactId: string, body: ContactChange) => request<WrittenContact>(at(id, `/contacts/${contactId}`), { method: 'PATCH', body }),
  deleteContact: (id: string, contactId: string) => request<{ deleted: true }>(at(id, `/contacts/${contactId}`), { method: 'DELETE' }),
  timeline: (id: string, contactId: string, cursor?: string) => request<{ timeline: TimelineEntry[]; nextCursor: string | null }>(at(id, `/contacts/${contactId}/timeline${query({ cursor, limit: '25' })}`)),
  links: (id: string, contactId: string) => request<ContactLinks>(at(id, `/contacts/${contactId}/links`)),
  contactMessages: (id: string, contactId: string, cursor?: string) =>
    request<{ messages: ContactMessage[]; nextCursor: string | null }>(at(id, '/messages/search'), { method: 'POST', body: { contactId, limit: 10, ...(cursor ? { cursor } : {}) } }),
  contactExportHref: (id: string, contactId: string) => at(id, `/contacts/${contactId}/export`),
  bulk: (id: string, body: BulkTarget & { action: BulkAction; confirmContactCount?: number; sendConfirmations?: true; sendWelcome?: true; confirmRecipientCount?: number; cursor?: string }) => request<BulkAnswer>(at(id, '/contacts/bulk'), { method: 'POST', body }),

  attributes: (id: string) => request<{ attributes: { key: string; types: string[] }[] }>(at(id, '/attributes')).then((answer) => answer.attributes),
  tags: (id: string) => request<{ tags: { tag: string; contacts: number }[] }>(at(id, '/tags?limit=200')).then((answer) => answer.tags),

  lists: (id: string) => request<{ lists: EmailList[] }>(at(id, '/lists')).then((answer) => answer.lists),
  list: (id: string, listId: string) => request<EmailList & { usedBy: number }>(at(id, `/lists/${listId}`)),
  createList: (id: string, body: EmailListChange) => request<EmailList>(at(id, '/lists'), { method: 'POST', body }),
  changeList: (id: string, listId: string, body: EmailListChange) => request<EmailList>(at(id, `/lists/${listId}`), { method: 'PATCH', body }),
  deleteList: (id: string, listId: string, name: string) => request<{ deleted: true }>(at(id, `/lists/${listId}${query({ confirm: name })}`), { method: 'DELETE' }),
  setSubscription: (id: string, listId: string, body: SubscriptionChange & { contactId: string }) => request<{ state: SubscriptionState | null }>(at(id, `/lists/${listId}/subscriptions`), { method: 'POST', body }),
  senders: (id: string) => request<{ senders: EmailSender[] }>(at(id, '/senders')).then((answer) => answer.senders),

  segments: (id: string) => request<{ segments: Segment[] }>(at(id, '/segments')).then((answer) => answer.segments),
  segment: (id: string, segmentId: string) => request<Segment>(at(id, `/segments/${segmentId}`)),
  createSegment: (id: string, body: { name: string; description: string; definition: unknown }) => request<Segment>(at(id, '/segments'), { method: 'POST', body }),
  changeSegment: (id: string, segmentId: string, body: { name?: string; description?: string; definition?: unknown }) => request<Segment>(at(id, `/segments/${segmentId}`), { method: 'PATCH', body }),
  duplicateSegment: (id: string, segmentId: string) => request<Segment>(at(id, `/segments/${segmentId}/duplicate`), { method: 'POST', body: {} }),
  deleteSegment: (id: string, segmentId: string) => request<{ deleted: true }>(at(id, `/segments/${segmentId}`), { method: 'DELETE' }),
  previewSegment: (id: string, definition: unknown, signal: AbortSignal) => request<SegmentPreview>(at(id, '/segments/preview'), { method: 'POST', body: { definition }, signal }),

  searchSuppressions: (id: string, body: { search?: string; reason?: SuppressionReason; cursor?: string | undefined }) =>
    request<{ suppressions: Suppression[]; total: number; byHashOnly: number | null; nextCursor: string | null }>(at(id, '/suppressions/search'), { method: 'POST', body }),
  addSuppression: (id: string, body: { address: string; reason: 'manual' | 'unsubscribed_all'; note?: string }) => request<{ added: boolean; inForce: SuppressionReason }>(at(id, '/suppressions'), { method: 'POST', body }),
  liftSuppression: (id: string, body: { address: string; reason: SuppressionReason; confirm?: string; atProvider?: boolean }) => request<{ inForce: SuppressionReason | null; removedAtProvider: string[] }>(at(id, '/suppressions/remove'), { method: 'POST', body }),

  uploadImport: (id: string, kind: ImportKind, separator: string, file: File) => {
    const body = new FormData();
    body.append('file', file);
    return request<ImportDetail & { problems: { line: number; message: string }[] }>(at(id, `/imports${query({ kind, separator })}`), { method: 'POST', body });
  },
  import: (id: string, importId: string) => request<ImportDetail>(at(id, `/imports/${importId}`)),
  startImport: (id: string, importId: string, body: ImportStart) => request<ImportDetail>(at(id, `/imports/${importId}/start`), { method: 'POST', body }),
  imports: (id: string, cursor?: string, limit = 25) => request<{ imports: EmailImport[]; nextCursor: string | null }>(at(id, `/imports${query({ cursor, limit: String(limit) })}`)),
  importProblems: (id: string, importId: string, cursor?: string) => request<{ problems: ImportProblem[]; nextCursor: string | null }>(at(id, `/imports/${importId}/problems${query({ cursor, limit: '100' })}`)),

  exportHref: (id: string, what: 'contacts' | 'suppressions', format: 'csv' | 'json', filter: Omit<ContactFilter, 'search'> = {}) => at(id, `/export/${what}${query({ format, ...filter })}`),
};
