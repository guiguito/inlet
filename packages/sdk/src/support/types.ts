import type { ConfigAttributeValue } from '@inlet/shared/config-core';
import type { ClientConversation, ClientEntry } from '@inlet/shared/support-core';
import type { EventContext } from '../context.js';
import type { ReactNativeFile } from '../feedback/types.js';
import type { QueueStore } from '../store.js';

/** The public types of `inlet-sdk/support` (Customer Support SU-160 to SU-168). */

export type { ConfigAttributeValue } from '@inlet/shared/config-core';
export type { ClientAttachment, ClientConversation, ClientEntry, ClientState } from '@inlet/shared/support-core';
export type { ReactNativeFile } from '../feedback/types.js';
export type { QueueStore } from '../store.js';

/** SU-168: why something did not happen. */
export type SupportErrorReason = 'network' | 'timeout' | 'rate-limited' | 'refused' | 'not-found' | 'capability-missing' | 'token-unavailable' | 'blocked';

/** What `loadImage` rejects with. */
export type SupportError = Error & { reason: SupportErrorReason; detail?: unknown };

/** What `beforeSend` receives and returns (SU-166). `subject`, `email` and `name` are of an opening only. */
export type OutgoingMessage = {
  text: string;
  subject?: string;
  email?: string;
  name?: string;
  /** Section 9.2. */
  context?: EventContext & { app: { version: string; build?: string; id?: string }; sdk: { name: string; version: string } };
  attributes?: Record<string, ConfigAttributeValue>;
  userId?: string;
  sessionId?: string;
  installationId?: string;
};

export type SupportInitOptions = {
  /** The Inlet deployment, for example https://inlet.example.com */
  baseUrl: string;
  /** A publishable client key (`ipk_…`). A secret key is refused (FD-011). */
  publishableKey: string;
  /** The support database, like sup_9rdayr4rstbv. */
  databaseId: string;
  app: { version: string; build?: string; id?: string };
  /**
   * SU-164: a user token from your backend for whoever is signed in, or null when nobody is. Asked only while
   * a user ID is set: call `setUserId` at every sign-in, and `setUserId(null)` at every sign-out.
   */
  getUserToken?: () => Promise<string | null>;
  /** The shared user ID (FD-016), as `setUserId` sets it. */
  userId?: string;
  /** Sent with a conversation: at most 20, strings of at most 256 characters. */
  attributes?: Record<string, ConfigAttributeValue>;
  /** A BCP 47 locale; the adapter's by default. */
  locale?: string;
  /** False attaches no session, user or installation ID (SU-166). Default true. */
  identity?: boolean;
  /** Where unsent messages and the device's secret live. Adapters supply one; the bare entry keeps memory. */
  store?: QueueStore;
  /** Sees each message before it is queued, and may change it. Null drops it. When it throws, the message fails and does not leave. */
  beforeSend?: (message: OutgoingMessage) => OutgoingMessage | null;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Per request, in milliseconds; an image has six times as long. Default 20,000. */
  timeoutMs?: number;
  /** Receives what happens, never a text, a token or a secret. Silent by default. */
  debug?: (message: string, detail?: unknown) => void;
  /** SU-168: every failure after `init`, with a reason. */
  onError?: (reason: SupportErrorReason, detail?: unknown) => void;
};

/** SU-162. The same object until something changes. */
export type SupportSnapshot = {
  /** The last written to first. One that waits to be opened is there too, with `number` 0 and an ID the server does not know yet. */
  conversations: ClientConversation[];
  unread: number;
  canWrite: boolean;
  status: 'idle' | 'loading' | 'ready' | 'waiting-for-token' | 'unavailable';
};
export type SentEntry = ClientEntry & { status: 'sent' };
export type PendingEntry = {
  messageId: string;
  text: string;
  status: 'sending' | 'failed';
  reason?: SupportErrorReason | 'images-lost';
  images: { name: string; state: 'uploading' | 'uploaded' | 'failed' }[];
};
export type ConversationSnapshot = {
  /** Null until the server knows it. */
  conversation: ClientConversation | null;
  entries: (SentEntry | PendingEntry)[];
  /** Those added for the next message; and, as `failed`, those that a message had to leave without (SU-041), until they are removed or another is sent. */
  images: { id: string; state: 'uploading' | 'uploaded' | 'failed' }[];
  /** SU-125: whether to ask "Did this solve your problem?" now, or to let the answer be changed. False on a server without ratings. */
  canRate: boolean;
  /** What was answered about the last solution. Null: nothing yet. */
  rating: { answer: 'yes' | 'no'; comment: string | null } | null;
  status: SupportSnapshot['status'];
};
/** `comment`: at most 1,000 characters. Left out, what was written with this same answer stays; empty, it goes. */
export type RatingInput = { answer: 'yes' | 'no'; comment?: string };
/** What `rate` resolves with. `refused`: nothing is asked, or not any more. */
export type SupportResult = { ok: true } | { ok: false; reason: SupportErrorReason };
export type SupportImage = Blob | Uint8Array | ReactNativeFile;
export type OpenConversationInput = { text: string; images?: SupportImage[]; subject?: string; email?: string; name?: string };
