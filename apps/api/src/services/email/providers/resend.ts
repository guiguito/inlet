import type { IncomingHttpHeaders } from 'node:http';
import type { Capabilities, CheckResult, OutgoingMessage, Outcome, ProviderAccount, ProviderAdapter, ProviderForm, Reason, SendResult } from './contract.js';
import { mailbox } from './headers.js';
import { dateOf, NoAnswer, RESEND_ORIGIN, ResendApi, ResendError, type Answer } from './resend-api.js';
import { nameOf, providerDomain, RESEND_REGIONS, resendDomains, resendSuppressions, tracks } from './resend-domains.js';
import { findWebhook, interpretResendEvent, missedResendEvents, missingEvents, readPost, REFERENCE_TAG, RESEND_EVENTS, webhookSetUp, type Webhook } from './resend-events.js';

/**
 * Resend (EM-290 to EM-296), through its HTTP API. Batches of a hundred, taken or refused whole, under a
 * key remembered for a day; signed webhooks; tracking by domain. Its documentation was read on December 24, 2026.
 */

const assumed: Capabilities = {
  // Its largest size is not documented for a batch, so Inlet's own.
  batch: { messages: 100, bytes: 5_000_000, attachments: false, refusedWhole: true },
  idempotency: { hours: 24, repeat: 'first_answer' },
  events: { arrive: 'webhook', proof: null },
  // Of the whole team, other applications included.
  rate: { messages: null, calls: 10 },
  daily: { messages: null, window: 'utc_day' },
  tracking: { control: 'domain', state: 'unverified' },
  keepsUnsubscribeHeaders: true,
  receives: false,
  messageBytes: 40_000_000,
  // No limit is documented. Inlet writes two.
  customHeaders: 50,
};

const form: ProviderForm = {
  name: 'Resend',
  notes: [
    // EM-296.
    'Resend keeps account data in the United States whatever region sends the mail.',
    'An API key that may only send is enough to send. With it, Inlet cannot read domains, suppressions or missed events, and cannot create the webhook.',
    'The rate and the quotas belong to the whole Resend team: other applications that use it share them.',
  ],
  fields: [
    { name: 'apiKey', label: 'API key', help: 'Full access, or sending access for sending alone.', kind: 'text', store: 'credential', required: true, pattern: 're_[A-Za-z0-9_-]{3,200}', placeholder: 're_…' },
    { name: 'signingSecret', label: 'Signing secret of the webhook', help: 'From the page of the webhook in Resend. Leave it empty when Inlet creates the webhook.', kind: 'text', store: 'signingSecret', bySetUp: true, pattern: 'whsec_[A-Za-z0-9+/]{16,200}={0,2}', placeholder: 'whsec_…' },
    { name: 'dailyLimit', label: 'Messages a day in your plan', help: 'The Free plan has 100. Leave it empty when your plan has no daily limit.', kind: 'number', store: 'settings', min: 1, max: 100_000_000 },
    { name: 'monthlyLimit', label: 'Messages a month in your plan', help: 'Resend does not say it. Inlet stops there, also when your plan would go on and bill the excess.', kind: 'number', store: 'settings', min: 1, max: 1_000_000_000 },
    { name: 'region', label: 'Region of the domains Inlet adds', help: 'Where their mail leaves from. It cannot be changed afterwards. North Virginia when left empty.', kind: 'select', store: 'settings', options: RESEND_REGIONS },
    { name: 'trackingOff', label: 'Open and click tracking is off on my domains in Resend', help: 'Needed for marketing and service messages when the key may only send, since Inlet cannot read it then.', kind: 'checkbox', store: 'settings' },
  ],
  credentialSteps: ['In Resend, open API Keys and press Create API Key.', 'Give it a name, such as Inlet, and the permission Full access, or Sending access if Inlet may only send.', 'Copy the key, which begins with re_. Resend shows it once.'],
  permissions: [
    { feature: 'Sending', permissions: ['Sending access'] },
    { feature: 'Domains, tracking, suppressions, missed events and creating the webhook', permissions: ['Full access'] },
  ],
  policy: null,
  domainHelp: 'In Resend, open Domains and add yours. Create the records it shows at your DNS provider, press Verify, and turn open and click tracking off.',
  eventAddressHelp: `In Resend, add a webhook with this address and select ${RESEND_EVENTS.join(', ')}. Then copy its signing secret into the settings. With a full-access key, Inlet does it for you.`,
};

// --- Sending -------------------------------------------------------------------------

/** The same message gives the same bytes: a repeat under a key depends on it (EM-222, EM-292). */
const emailOf = (message: OutgoingMessage) => ({
  from: mailbox(message.from.name, message.from.address),
  to: [mailbox(message.to.name, message.to.address)],
  ...(message.replyTo === null ? {} : { reply_to: [message.replyTo] }),
  subject: message.subject,
  ...(message.html === null ? {} : { html: message.html }),
  text: message.text,
  headers: Object.fromEntries(message.headers.map(({ name, value }) => [name, value])),
  tags: [{ name: REFERENCE_TAG, value: message.reference }],
  ...(message.attachments.length === 0 ? {} : { attachments: message.attachments.map(({ filename, contentType, content }) => ({ filename, content_type: contentType, content: content.toString('base64') })) }),
});

/** The next midnight in UTC by the clock of whoever answered: by ours, a second ahead, the quota just used up would be tomorrow's. */
const tomorrow = ({ date }: IncomingHttpHeaders): Date => {
  const now = new Date(date ?? Number.NaN);
  if (Number.isNaN(now.getTime())) now.setTime(Date.now());
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
};
/**
 * A month ends with the billing cycle, whose day the API does not say. So one more message is tried each
 * day, and the month's quota is used again a day after it renews at the latest.
 */
const MONTH_USED = 'monthly_quota_used';

const secondsAfter = (headers: IncomingHttpHeaders): number => {
  const seconds = Number(headers['retry-after'] ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3_600) * 1_000 : 1_000;
};

/** What a refusal says of every message of the call (EM-291, EM-292, EM-295). */
function refusal(answer: Answer, senderDomain: string): Outcome {
  const { status, headers } = answer;
  const { code, message: diagnostic } = new ResendError(answer);
  const pause = (named: string, until: Date | null = null, scope: 'connection' | 'domain' = 'connection'): Outcome => ({ outcome: 'pause', scope, code: named, diagnostic, until });
  if (status === 429) {
    if (code === 'daily_quota_exceeded') return pause('daily_quota_used', tomorrow(headers));
    if (code === 'monthly_quota_exceeded') return { outcome: 'pause', scope: 'connection', code: MONTH_USED, diagnostic, until: tomorrow(headers), tryOne: true };
    return { outcome: 'retry', diagnostic, afterMs: secondsAfter(headers) };
  }
  // Every error of Resend's API has a name. The page of a proxy has none, and says nothing of the messages: a call before this one may have been taken.
  if (code === '') return { outcome: 'unknown', diagnostic };
  if (status === 409) {
    // A first call under the key is still running, so the messages may be leaving: they are asked for again under the same key, never a new one.
    return { outcome: 'unknown', diagnostic, ...(code === 'invalid_idempotent_request' ? { keyUsed: true as const } : {}) };
  }
  if (status === 401 || (status === 400 && /\bapi key\b/i.test(diagnostic))) return pause('credential_refused');
  // The second is of `resend.dev`, which writes to the account's owner alone.
  if (status === 403 && (diagnostic.toLowerCase().includes(senderDomain) || /testing emails|domain is not verified/i.test(diagnostic))) return pause('domain_refused', null, 'domain');
  if (status === 403) return pause('account_refused');
  // An address that does not exist, or a method: the API changed, and the message is not at fault.
  if (status === 404 || status === 405) return { outcome: 'retry', diagnostic };
  if (status >= 400 && status < 500 && status !== 408) return { outcome: 'rejected', diagnostic };
  // A redirect, which was not followed, or an error of the server: it may have taken them before.
  return { outcome: 'unknown', diagnostic };
}

async function send(api: ResendApi, settings: Record<string, unknown>, messages: OutgoingMessage[], options: { idempotencyKey: string | null; signal: AbortSignal }): Promise<SendResult> {
  const each = (outcome: Outcome): SendResult => ({ outcomes: messages.map(() => outcome) });
  const alone = messages.length === 1;
  let answer: Answer;
  try {
    answer = await api.ask('POST', alone ? '/emails' : '/emails/batch', { ...options, body: alone ? emailOf(messages[0]!) : messages.map(emailOf) });
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    return each(error.unsent ? { outcome: 'retry', diagnostic: error.message, unreachable: true } : { outcome: 'unknown', diagnostic: error.message });
  }
  if (answer.status < 200 || answer.status > 299) return each(refusal(answer, messages[0]!.from.address.split('@').at(-1)!.toLowerCase()));

  const taken = alone ? [answer.body] : Array.isArray(answer.body.data) ? (answer.body.data as { id?: unknown }[]) : [];
  if (taken.length !== messages.length || taken.some((one) => typeof one?.id !== 'string')) return each({ outcome: 'unknown', diagnostic: 'Resend answered without the ID of each message.' });

  // EM-295: what the plan has used, which the answers alone say.
  const used = (period: string) => Number(answer.headers[`x-resend-${period}-quota`] ?? Number.NaN);
  const [day, month] = [used('daily'), used('monthly')];
  const most = settings.monthlyLimit;
  return {
    outcomes: taken.map((one) => ({ outcome: 'accepted', providerMessageId: one.id as string })),
    ...(Number.isFinite(day) ? { usage: { messages: day } } : {}),
    ...(typeof most === 'number' && month >= most ? { exhausted: { code: MONTH_USED, message: `The ${most.toLocaleString('en-US')} messages a month of this account are used up. Messages wait, and one is tried each day until the quota renews.`, until: tomorrow(answer.headers) } } : {}),
  };
}

// --- Checking ---------------------------------------------------------------------------

function notChecked(error: unknown): CheckResult {
  if (error instanceof ResendError && error.code !== '' && error.status < 500 && error.status !== 429 && error.status >= 400) {
    const reasons = [{ code: 'credential_refused', message: `Resend refused this API key: ${error.message}` }];
    return error.code === 'suspended_api_key' ? { state: 'paused', reasons, until: null } : { state: 'failing', reasons };
  }
  if (error instanceof ResendError || error instanceof NoAnswer) return { state: 'unanswered', reasons: [{ code: 'unanswered', message: error.message }] };
  throw error;
}

/** EM-203: why no event of this account would arrive, or be believed. */
function webhookProblem(webhook: Webhook | null, { eventAddress, signingSecret }: ProviderAccount): Reason | null {
  if (!webhook) return { code: 'webhook_missing', message: `No webhook of this account posts to ${eventAddress ?? 'this connection'}. Set up the events.` };
  if (webhook.endpoint !== eventAddress) return { code: 'webhook_address', message: 'The webhook posts to an earlier address of this deployment. Set up the events again.' };
  if (webhook.status !== 'enabled') return { code: 'webhook_disabled', message: 'The webhook is off: Resend turns off one that fails for days. Set up the events again, or turn it on in Resend.' };
  const missing = missingEvents(webhook);
  if (missing.length > 0) return { code: 'webhook_events_missing', message: `The webhook does not post ${missing.join(', ')}. Set up the events again, or select them in Resend.` };
  if (signingSecret === null) return { code: 'signing_secret_missing', message: 'Events cannot be proven without the signing secret of the webhook. Set up the events, or copy it from Resend.' };
  return null;
}

const named = (names: string[]) => names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');

// --- The adapter ------------------------------------------------------------------------

/** `origin` is for tests, which have a server of their own; no setting reaches it (EM-207). */
export const createResendAdapter = ({ origin = RESEND_ORIGIN }: { origin?: string } = {}): ProviderAdapter => ({
  assumed,
  form: () => form,
  connect: (account) => {
    const { settings, signingSecret } = account;
    const api = new ResendApi(origin, account.credential.apiKey ?? '');

    /** Copied wrong, or replaced in Resend since: every event would be refused. */
    const secretProblem = async ({ id }: Webhook, signal: AbortSignal): Promise<Reason | null> => {
      const secret = (await api.call('GET', `/webhooks/${encodeURIComponent(id)}`, { signal })).signing_secret;
      if (typeof secret !== 'string' || secret === signingSecret) return null;
      return { code: 'signing_secret_wrong', message: 'The signing secret here is not the one of the webhook, so its events are refused. Set up the events again, or copy it from Resend.' };
    };

    /** EM-290, EM-293, EM-294. `own`: the domains Inlet has here. The account may have others, whose tracking is the choice of another application. */
    const checkConnection = async (signal: AbortSignal, own: readonly string[] = []): Promise<CheckResult> => {
      const reasons: Reason[] = [];
      let tracking: Pick<Capabilities['tracking'], 'state' | 'offFor'> = { state: settings.trackingOff === true ? 'off' : 'unverified' };
      let proof: 'signature' | null = signingSecret === null ? null : 'signature';
      let team: string | undefined;
      try {
        const domains = await api.all('/domains', signal);
        // The API names no team, and a domain is of one only: its oldest stands for it.
        team = domains.toSorted((a, b) => (dateOf(a.created_at)?.getTime() ?? 0) - (dateOf(b.created_at)?.getTime() ?? 0)).map(({ id }) => String(id))[0];
        const counted = domains.filter((domain) => own.includes(nameOf(domain)));
        const tracked = counted.filter(tracks).map(nameOf);
        tracking = { state: tracked.length > 0 ? 'on' : 'off', offFor: counted.map(nameOf).filter((name) => !tracked.includes(name)) };
        if (tracked.length > 0) reasons.push({ code: 'provider_tracking', message: `Resend tracks opens or clicks on ${named(tracked)}. Turn both off in the configuration of the domain, or this connection carries transactional messages only.` });
        if (!domains.some((domain) => providerDomain(domain).state === 'verified' || domain.status === 'partially_failed' || domain.status === 'partially_verified')) {
          reasons.push({ code: 'no_verified_domain', message: 'No domain is verified on this account, so Resend lets it write to its owner’s address only. Add a domain.' });
        }
        const webhook = await findWebhook(api, account, signal);
        const problem = webhookProblem(webhook, account) ?? (await secretProblem(webhook!, signal));
        if (problem) {
          proof = null;
          reasons.push(problem);
        }
      } catch (error) {
        // Resend knows the key, and it may only send.
        if (!(error instanceof ResendError && error.status === 401 && error.code === 'restricted_api_key')) return notChecked(error);
        reasons.push({ code: 'sending_only', message: 'This API key may only send. Inlet cannot read the domains, the suppressions, the tracking or missed events, nor whether the webhook is there. A key with full access can.' });
        if (signingSecret === null) reasons.push({ code: 'signing_secret_missing', message: 'No event can arrive: add a webhook in Resend with the address of this connection, and copy its signing secret into the settings.' });
      }
      const daily = typeof settings.dailyLimit === 'number' ? settings.dailyLimit : null;
      return {
        state: reasons.length === 0 ? 'ready' : 'limited',
        reasons,
        capabilities: { ...assumed, events: { arrive: 'webhook', proof }, rate: { messages: null, calls: api.ratePerSecond }, daily: { messages: daily, window: 'utc_day' }, tracking: { control: 'domain', ...tracking }, ...(team ? { account: team } : {}) },
      };
    };

    return {
      send: (messages, options) => send(api, settings, messages, options),
      checkConnection,
      readEvents: (request) => readPost(signingSecret, request),
      interpretEvent: interpretResendEvent,
      missedEvents: (since, signal) => missedResendEvents(api, account, since, signal),
      domains: resendDomains(api, settings),
      suppressions: resendSuppressions(api),
      setUpEvents: webhookSetUp(api, account),
    };
  },
});

export const resendAdapter = createResendAdapter();
