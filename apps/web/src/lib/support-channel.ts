import { request } from '@/lib/api';

/** The email channel of a support database, the rules for submissions, and the hold after a restore (Customer Support 7.2). */

export type ChannelProblem = 'connection_not_ready' | 'domain_not_verified' | 'receiving_domain' | 'mail_unreadable';
type MailDomain = { id: string; name: string; /** Of its MX record alone. */ state: 'pending' | 'found' | 'lost'; /** Null: not known. */ providerTakes: boolean | null; /** It receives nothing from people, whatever replies leave through. */ testConnection: boolean; /** Open now, of this domain or of its connection. */ problems: ('receiving_domain' | 'mail_unreadable')[] };
export type LinkedChannel = {
  emailDatabaseId: string;
  /** Null for who cannot open that email database. */
  name: string | null;
  sender: { id: string; fromName: string; fromAddress: string };
  receivingDomain: MailDomain & { unknownMail: number };
  testConnection: boolean;
  problems: { code: ChannelProblem; message: string }[];
};
export type SupportChannel = { linked: LinkedChannel | null; repliesWaiting: number };
export type SupportAddress = {
  id: string;
  address: string;
  name: string;
  tagIds: string[];
  receivingDomain: MailDomain;
  /** SU-062: until then the confirmation of a mailbox opens a conversation. */
  automaticMailUntil: string;
  /** A test apart. */
  lastMailAt: string | null;
  lastTestBackAt: string | null;
  /** `bouncedAt`: a mail server refused it. `reason`: why, or that it did not leave, which has no date. */
  test: { sentAt: string; receivedAt: string | null; bouncedAt: string | null; reason: string | null } | null;
  createdAt: string;
};
export type SupportRule = {
  id: string;
  /** Names and labels are null for who cannot read that feedback database, and labels of what the form has no more. */
  feedbackDatabase: { id: string; name: string | null };
  question: { id: string; label: string | null } | null;
  options: { id: string; label: string | null }[] | null;
  problem: 'question_gone' | 'options_gone' | 'some_options_gone' | null;
  createdAt: string;
};
export type SupportHold = {
  held: boolean;
  label: string | null;
  since: string | null;
  lastActivityAt: string | null;
  mailMissing: { from: string; until: string } | null;
  waiting: { fromBackup: number; acceptedSince: number; /** Deliveries of webhooks, which leave after the release. */ webhooks: number } | null;
  /** The first 50 conversations. */
  toDecide: { replies: number; conversations: { id: string; number: number; subject: string; entryIds: string[] }[] };
  emailDatabaseHeld: boolean;
};

const at = (databaseId: string, path: string) => `/v1/support-databases/${databaseId}${path}`;

export const channelApi = {
  read: (id: string) => request<SupportChannel>(at(id, '/channel')),
  link: (id: string, body: { emailDatabaseId: string; senderId: string; receivingDomainId: string }) => request<SupportChannel>(at(id, '/channel'), { method: 'PUT', body }),
  unlink: (id: string, acceptLosingReplies: boolean) => request<SupportChannel>(`${at(id, '/channel')}${acceptLosingReplies ? '?acceptLosingReplies=true' : ''}`, { method: 'DELETE' }),
  addresses: async (id: string) => (await request<{ addresses: SupportAddress[] }>(at(id, '/addresses'))).addresses,
  addAddress: (id: string, body: { address: string; name: string; tagIds: string[] }) => request<SupportAddress>(at(id, '/addresses'), { method: 'POST', body }),
  changeAddress: (id: string, addressId: string, body: { name?: string; tagIds?: string[]; forwarding?: true }) => request<SupportAddress>(at(id, `/addresses/${addressId}`), { method: 'PATCH', body }),
  deleteAddress: (id: string, addressId: string) => request<void>(at(id, `/addresses/${addressId}`), { method: 'DELETE' }),
  testAddress: (id: string, addressId: string) => request<SupportAddress>(at(id, `/addresses/${addressId}/test`), { method: 'POST' }),
  rules: async (id: string) => (await request<{ rules: SupportRule[] }>(at(id, '/rules'))).rules,
  addRule: (id: string, body: { feedbackDatabaseId: string; questionId?: string; optionIds?: string[] }) => request<SupportRule>(at(id, '/rules'), { method: 'POST', body }),
  deleteRule: (id: string, ruleId: string) => request<void>(at(id, `/rules/${ruleId}`), { method: 'DELETE' }),
  hold: (id: string) => request<SupportHold>(at(id, '/hold')),
  release: (id: string, label: string) => request<SupportHold>(at(id, '/hold/release'), { method: 'POST', body: { label } }),
};
