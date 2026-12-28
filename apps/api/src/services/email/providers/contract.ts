import type { Env } from '../../../env.js';
import type { ReadMail } from '../inbound/read.js';

/**
 * What an adapter is (EM-210 to EM-216): the code for one mail provider. It sends, reads the
 * provider's events, checks an account and says what the account can do. It decides nothing, holds
 * no rule about consent, retries, tracking, limits or content, and touches no table. Everything it
 * learns it answers as data; the code above reads that data and never the provider's name.
 *
 * A new one is a module here that passes `adapterContract` (test/setup/adapter-contract.ts) and a
 * line in `registry.ts`.
 */

// --- What an account can do (EM-212) ----------------------------------------

/** The capability record. It belongs to a connection: plans and the permissions of a key change it. */
export type Capabilities = {
  batch: {
    /** The most messages one call takes. 1: no batches. */
    messages: number;
    /** Its largest size. Inlet builds none above 5 MB whatever this says. */
    bytes: number;
    attachments: boolean;
    /** One bad message refuses all of them: the call then answers `rejected` for each (EM-223). */
    refusedWhole: boolean;
  };
  /**
   * How long a key is remembered, and what a repeat of an accepted call answers: the first answer, or
   * an error, which the adapter reports as `unknown` with `keyUsed`. Null: a call cannot be repeated.
   */
  idempotency: { hours: number; repeat: 'first_answer' | 'error' } | null;
  events: {
    /** `webhook`: posted to Inlet. `pull`: read by the worker with `pullEvents`. `none`: transactional messages only (EM-203). */
    arrive: 'webhook' | 'pull' | 'none';
    /** EM-231. Null while it is not configured: such a connection accepts no event. */
    proof: 'signature' | 'credential' | 'address_secret' | null;
  };
  /** A second. A provider limits messages, calls, or both. Null: no limit. */
  rate: { messages: number | null; calls: number | null };
  /** `window`: a calendar day in UTC, or any 24 hours, whose figure only the provider knows and a check reads again. */
  daily: { messages: number | null; window: 'utc_day' | 'rolling' };
  /** Its own open and click tracking and unsubscribe links: where they can be turned off, and whether they are (EM-215). */
  tracking: {
    control: 'message' | 'domain' | 'account' | 'none';
    state: 'off' | 'on' | 'unverified';
    /** For control by `domain`, once read: the domains of Inlet found without it. Marketing and service messages leave from no other, such as one added since. */
    offFor?: string[];
  };
  /** Whether `List-Unsubscribe` reaches the recipient as we wrote it. */
  keepsUnsubscribeHeaders: boolean;
  /** Whether it receives mail (EM-247), as a check found it, and what it then says of a message. */
  receives:
    | false
    | {
        /** Whether it looks for spam and for viruses. Where it does not, its verdict is `unknown`. */
        spam: boolean;
        virus: boolean;
        /** Whether a DKIM verdict of `pass` says that the signing domain is that of the `From` address (SU-055). */
        dkimComparesFrom: boolean;
        /** The largest message, in bytes. `fetch` gives none above it. */
        largest: number;
      };
  /** The largest message, attachments encoded. */
  messageBytes: number;
  customHeaders: number;
  /** What identifies the account whose quota and reputation this is, when known: two connections with the same one share them (section 7). */
  account?: string;
};

// --- Sending (EM-211, EM-213) -----------------------------------------------

/** One message, rendered. One recipient, no copy, no blind copy. */
export type OutgoingMessage = {
  /** The message's ID, of letters, digits, `_` and `-`: what an event names it by. */
  reference: string;
  /** Decoded. `mailbox()` of `headers.ts` writes the header. */
  from: { name: string; address: string };
  to: { name: string | null; address: string };
  replyTo: string | null;
  subject: string;
  html: string | null;
  text: string;
  headers: { name: string; value: string }[];
  attachments: { filename: string; contentType: string; content: Buffer }[];
};

export type Outcome =
  | { outcome: 'accepted'; providerMessageId: string | null }
  /** It will never take this message. */
  | { outcome: 'rejected'; diagnostic: string }
  /** Not now. `unreachable`: the request was never written, as when a name does not resolve (EM-211). */
  | { outcome: 'retry'; diagnostic: string; afterMs?: number; unreachable?: true }
  /**
   * Nothing can be sent: through this connection, or from the domain of this message's sender. `until` null: not known.
   * `tryOne`: it may not be over by then, so one message goes first, and the others once it is accepted.
   */
  | { outcome: 'pause'; scope: 'connection' | 'domain'; code: string; diagnostic: string; until: Date | null; tryOne?: true }
  /** The request may have arrived. `keyUsed`: the provider says the key was used already, with another body or this one. */
  | { outcome: 'unknown'; diagnostic: string; keyUsed?: true };

export type SendResult = {
  /** One for each message, in order. */
  outcomes: Outcome[];
  /** What the answer said of the day's quota, when it says (EM-295). */
  usage?: { messages: number };
  /** The answer said that the account may send nothing more, though it took these: the connection pauses until then, and one message goes first (EM-295). */
  exhausted?: { code: string; message: string; until: Date };
};

export type SendOptions = {
  /** Set exactly when the record has `idempotency`. */
  idempotencyKey: string | null;
  /** Ends after ten seconds (EM-207). Pass it to every request. */
  signal: AbortSignal;
  /** What the last check found, for an adapter that sends otherwise on one account than on another (EM-215). */
  record?: Capabilities;
};

// --- Events (EM-230 to EM-235) ----------------------------------------------

/** One event as it is stored: proven, not yet understood. A post that holds several gives several. */
export type ReceivedEvent = {
  /** The one that repeats when the provider sends the event again. */
  eventId: string;
  /** JSON. Kept seven days, and read by `interpretEvent`. */
  payload: unknown;
  /** Set when it tells of a message that arrived for a receiving domain of this connection: it is then for the ledger of what arrives, and is not stored as an event. Null when it tells of one for none of them: to be counted (EM-247), and no more is known of it. */
  notice?: ReceivedNotice | null;
};

export const PROVIDER_EVENTS = ['accepted', 'delayed', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'informational'] as const;

/** EM-230: one event in Inlet's words. */
export type ProviderEvent = {
  /** What an adapter does not know is `informational`, and changes nothing. */
  type: (typeof PROVIDER_EVENTS)[number];
  occurredAt: Date;
  /** `OutgoingMessage.reference`, when the event carries it. */
  reference: string | null;
  providerMessageId: string | null;
  /** The `Message-ID` that the message left with, between its brackets, where the provider tells it and it is not made of `providerMessageId`. */
  messageIdHeader?: string;
  /** The address it is about, when the event names it. */
  recipient: string | null;
  /** For `bounced`. Undetermined counts as soft; without an SMTP status in `diagnostic`, a delivery outranks it. */
  bounceClass?: 'hard' | 'soft' | 'undetermined';
  /** For `suppressed`: why the provider's own list holds the address, when it says. */
  suppressedFor?: 'hard_bounce' | 'complaint' | 'manual';
  /** For `suppressed`: the provider counts it as a bounce of the account (EM-285). */
  countsAsBounce?: boolean;
  /** The provider's words. */
  diagnostic: string | null;
};

/** A post to `/v1/email-provider-events/{connectionId}`, before anything is believed. */
export type EventRequest = { headers: Record<string, string | string[] | undefined>; body: Buffer; query: Record<string, unknown>; now: Date };

/** Events read from a queue. `done` is called once they are stored, and forgets them there. */
export type PulledEvents = {
  events: ReceivedEvent[];
  /** How many proved to be no event of this connection: counted, never stored, and forgotten with the others (EM-231). */
  refused?: number;
  done: () => Promise<void>;
};

// --- Receiving (EM-210, EM-247, SU-051 to SU-055) ------------------------------------

/** What the provider told of one message it received: proven to be of this connection, its content not read. */
export type ReceivedNotice = {
  /**
   * The provider's, the same each time the message is told of. One message may be told of twice with different
   * `recipients`, when they are of two receiving domains: it is still one message, with one original.
   */
  providerMessageId: string;
  /**
   * Those of the envelope that are of this connection, never those of the headers. At least one, as written. Where a provider
   * does not tell the envelope (Resend), those it gives may come from headers: whoever writes one of this connection's
   * addresses there could have written to it, so it opens nothing, and says no more of the sender than the envelope would.
   */
  recipients: string[];
  /** Of the envelope. `''` for an empty one, which a bounce has, and null when it is not told. */
  returnPath: string | null;
  /** The next two are the sender's words, for a message whose content is never had. */
  from: string | null;
  subject: string | null;
  receivedAt: Date;
  /** What `fetch` and `forget` need, to be stored with the notice and given back as it is. Nobody else reads it. */
  locator: Record<string, string>;
};

/** `gray`: looked at, and nothing certain. `unknown`: not looked at, or it failed. */
export type Verdict = 'pass' | 'fail' | 'gray' | 'unknown';
export type Verdicts = { spam: Verdict; virus: Verdict; spf: Verdict; dkim: Verdict; dmarc: Verdict };

/**
 * Why `fetch` or `forget` failed, when it is known. `gone`: the provider has it no more. `too_large`: above `largest`. Neither
 * changes by trying again. `denied`: the credential may not, which a person can change. Anything else thrown is to be tried again.
 */
export class ReceivingFailure extends Error {
  constructor(readonly reason: 'gone' | 'too_large' | 'denied', message: string) {
    super(message);
    this.name = 'ReceivingFailure';
  }
}

type Resource = { kind: string; name: string };
/** As `EventSetUp`, but for a preview that looks at the account first. It changes nothing, and is given also when the account does not answer. */
export type ReceivingSetUp = {
  /** `warnings`: what will keep mail from arriving, or will come with it. They stop nothing. */
  preview: (signal: AbortSignal) => Promise<{ resources: Resource[]; template: string | null; templateSteps?: string[]; warnings: Reason[] }>;
  run: (signal: AbortSignal, made?: (resource: Resource) => void) => Promise<{ settings: Record<string, unknown>; resources: Resource[]; warnings: Reason[] }>;
};
/** The end of receiving for one domain. What has arrived stays, to be fetched. `left` is of the set of rules that is active and of Inlet's own: a rule in another set of the account is not looked for. */
export type ReceivingTearDown = {
  preview: (signal: AbortSignal) => Promise<{ resources: Resource[] }>;
  /** `resources`: what was deleted, as far as the provider says; nothing when it was gone already. `left`: what the credential may not delete, so that a person does, or may not look for, as its `kind` then says; empty when it is over. */
  /** `settings`: to be merged into those of the connection, as those of `setUp`; absent when none changes. */
  run: (signal: AbortSignal) => Promise<{ settings?: Record<string, unknown>; resources: Resource[]; left: Resource[] }>;
  /** What goes on there all the same, in a sentence for a person, when there is something. */
  note?: string;
};

/** The original is lost if it is forgotten before it is stored: `done` and `forget` are for after that, and each alone. */
export type ReceivingOperations = {
  /** Notices that wait in a queue; waits a little for one. `done`, once they are stored, forgets them there, and not the messages. Absent when they are posted, or before `setUp`. */
  pull?: (signal: AbortSignal) => Promise<{ notices: ReceivedNotice[]; done: () => Promise<void> }>;
  /** The original as it arrived, and what the provider found. Throws `ReceivingFailure`, or anything else to be tried again. */
  fetch: (notice: ReceivedNotice, signal: AbortSignal) => Promise<{ original: Buffer; verdicts: Verdicts }>;
  /** Deletes the provider's copy, where it can. One that is gone already is no error. */
  forget: (notice: ReceivedNotice, signal: AbortSignal) => Promise<void>;
  /** For a provider that posts its notices: those since a moment. Those known already do no harm. */
  missed?: (since: Date, signal: AbortSignal) => Promise<ReceivedNotice[]>;
  /** `others`: the other receiving domains of this connection, which are set up again with it. Throws `ProviderRefusal` where nothing can be received. */
  setUp: (domain: string, others: string[]) => ReceivingSetUp;
  tearDown: (domain: string) => ReceivingTearDown;
  /** What keeps the mail of one domain from arriving, its MX record left aside; empty when nothing does. Throws when nothing was learnt. */
  check: (domain: string, signal: AbortSignal) => Promise<Reason[]>;
  /** The one MX record of the domain. */
  mx: (domain: string, signal: AbortSignal) => Promise<{ host: string; priority: number }>;
};

/**
 * SU-055: whether the sender is who the message says. By the provider's verdicts alone, and never without exactly one `From`
 * address, since a verdict is of one domain. DMARC is `gray` where the domain publishes no record that can be used.
 */
export const verified = ({ dmarc, dkim }: Verdicts, { receives }: Pick<Capabilities, 'receives'>, read: Pick<ReadMail, 'from'>): boolean =>
  receives !== false && read.from !== null && (dmarc === 'pass' || (dmarc === 'gray' && dkim === 'pass' && receives.dkimComparesFrom));

// --- Checks and configuration -----------------------------------------------

/** Why a connection is limited, paused or failing, in a sentence that says what to do. */
export type Reason = { code: string; message: string };

export type CheckResult =
  | {
      state: 'ready' | 'limited';
      reasons: Reason[];
      capabilities: Capabilities;
      /** What the account sent in its quota day, other applications included. */
      usage?: { messages: number };
    }
  /** The provider stopped the account. */
  | { state: 'paused'; reasons: Reason[]; until: Date | null }
  /** The credential or a setting does not work. */
  | { state: 'failing'; reasons: Reason[] }
  /** The provider did not answer: nothing was learnt. */
  | { state: 'unanswered'; reasons: Reason[] };

/** A refusal of a configuration call. Its message carries the provider's words, never the credential. */
export class ProviderRefusal extends Error {
  /** `permission`: the credential may not do this at all, so a person does it at the provider (EM-244). */
  constructor(message: string, readonly permission = false) {
    super(message);
    this.name = 'ProviderRefusal';
  }
}

export type DnsRecord = {
  type: string;
  /** Whole, such as `abc._domainkey.mail.example.com`. */
  name: string;
  value: string;
  priority?: number;
  /** What it is for, as the provider names it. */
  purpose: string;
  /** `return_path`: of the host bounces go to, whose SPF counts for the messages (EM-242). */
  role?: 'return_path';
  verified: boolean | null;
};
export type ProviderDomain = {
  name: string;
  providerId: string | null;
  state: 'pending' | 'verified' | 'partial' | 'failed';
  reason: string | null;
  records: DnsRecord[];
  /** Its own tracking, for a provider that sets it for a domain (EM-294). */
  tracking?: 'off' | 'on';
};
/** EM-240 to EM-244. Each throws `ProviderRefusal`. */
export type DomainOperations = {
  list: (signal: AbortSignal) => Promise<ProviderDomain[]>;
  create: (name: string, signal: AbortSignal) => Promise<ProviderDomain>;
  read: (domain: { name: string; providerId: string | null }, signal: AbortSignal) => Promise<ProviderDomain | null>;
  /** Asks the provider to look at the DNS now. */
  verify: (domain: { name: string; providerId: string | null }, signal: AbortSignal) => Promise<ProviderDomain | null>;
  /** EM-287: a return path of the team's own, on a host under the domain; `null` goes back to the provider's. Its records come with the answer. */
  setReturnPath?: (domain: { name: string; providerId: string | null }, host: string | null, signal: AbortSignal) => Promise<ProviderDomain | null>;
};

/** EM-236. */
export type SuppressionOperations = {
  /** Every entry, a page at a time, or those entered since a moment and maybe some more. `reason` null: the provider does not say. */
  list: (signal: AbortSignal, since?: Date) => AsyncIterable<{ address: string; reason: 'hard_bounce' | 'complaint' | 'manual' | null; enteredAt: Date | null }[]>;
  remove: (address: string, signal: AbortSignal) => Promise<void>;
};

/** EM-283, EM-293: creates what brings events back. `settings` and `signingSecret` are then stored on the connection. */
export type EventSetUp = {
  /** The names and the policies, shown before anything is created. */
  /** `templateSteps`: how a person uses the template at the provider, a step a line, up to copying its outputs into the settings. */
  preview: () => { resources: { kind: string; name: string }[]; template: string | null; templateSteps?: string[] };
  /** `made` is told of each thing as it is created, so that one refused half-way leaves nothing nobody knows of (EM-206). */
  run: (signal: AbortSignal, made?: (resource: { kind: string; name: string }) => void) => Promise<{ settings: Record<string, unknown>; signingSecret?: string; resources: { kind: string; name: string }[] }>;
};

// --- The adapter ------------------------------------------------------------

/** One field of the settings form, which the interface draws and `readSettings` checks (EM-216). */
export type SettingsField = {
  name: string;
  label: string;
  help?: string;
  kind: 'text' | 'number' | 'checkbox' | 'select';
  /** Where its value goes: `credential` and `signingSecret` are encrypted, and never answered. */
  store: 'settings' | 'credential' | 'signingSecret';
  required?: boolean;
  /** Not required while this checkbox is on. */
  unless?: string;
  /** What setting up events fills in: not asked for before (EM-283, EM-293). */
  bySetUp?: true;
  /** Of a `select`, all there are. Of a `text`, those to propose. */
  options?: { value: string; label: string }[];
  /** A fixed pattern the whole value matches, such as that of a region. */
  pattern?: string;
  min?: number;
  max?: number;
  placeholder?: string;
};
export type ProviderForm = {
  name: string;
  /** What a person should know before choosing it. */
  notes: string[];
  fields: SettingsField[];
  /** How somebody who has never done it gets a credential, a step a line, in the words of the provider's own console. */
  credentialSteps: string[];
  /** EM-200: the exact permissions of each feature. */
  permissions: { feature: string; permissions: string[]; /** The smallest policy for this feature alone. */ policy?: string }[];
  /** The smallest policy that covers them all, ready to copy. */
  policy: string | null;
  /** The address events are posted to is shown with these words. Null when nothing is posted. */
  eventAddressHelp: string | null;
  /** EM-244: how a person verifies a domain at the provider, for a credential that may not. */
  domainHelp: string;
};

export type ProviderAccount = {
  connectionId: string;
  settings: Record<string, unknown>;
  /** By field name; empty for a provider that needs none. */
  credential: Record<string, string>;
  signingSecret: string | null;
  /** Where a provider that posts its events posts those of this connection. */
  eventAddress?: string;
};

export interface ProviderAdapter {
  /** Accepts and simulates, and delivers nothing (EM-202). */
  readonly simulated?: true;
  /** Pulled events live in the client that sent, so only one that is open is asked for them. */
  readonly eventsInMemory?: true;
  /** What is assumed until a first check has answered. */
  readonly assumed: Capabilities;
  /** The codes of `ReceivingOperations.check` that only say that Inlet cannot tell, or are of something else: mail may arrive every day all the same. Every other one keeps it away. */
  readonly receivingDoubts?: readonly string[];
  form: (env: Env) => ProviderForm;
  /** One client for one connection, kept while its settings do not change. Opens nothing by itself. */
  connect: (account: ProviderAccount, env?: Env) => ProviderClient;
}

export interface ProviderClient {
  /** Never throws for what a provider can answer: a throw is taken as `unknown`. One attempt, no retry of its own (EM-225). */
  send: (messages: OutgoingMessage[], options: SendOptions) => Promise<SendResult>;
  /** `domains`: those Inlet has on this connection, for a provider that tracks by domain (EM-294). Others of the account do not count. */
  checkConnection: (signal: AbortSignal, domains?: readonly string[]) => Promise<CheckResult>;
  /** EM-231: the events of a post, or null when it does not prove that it comes from this account. */
  readEvents: (request: EventRequest) => ReceivedEvent[] | null;
  interpretEvent: (payload: unknown) => ProviderEvent;
  /** For events that are pulled. Waits a little for one, and answers an empty list when none came. */
  pullEvents?: (signal: AbortSignal) => Promise<PulledEvents>;
  /** EM-235: events of the account since a moment, for what an outage of Inlet lost. Those known already do no harm. */
  missedEvents?: (since: Date, signal: AbortSignal) => AsyncIterable<ReceivedEvent[]>;
  domains?: DomainOperations;
  suppressions?: SuppressionOperations;
  setUpEvents?: EventSetUp;
  /** For a provider that receives mail in some account or region: `Capabilities.receives` says whether this one does. */
  receive?: ReceivingOperations;
  close?: () => void;
}
