import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderRefusal, type EventRequest, type EventSetUp, type ProviderAccount, type ProviderEvent, type ReceivedEvent } from './contract.js';
import { dateOf, fieldsOf, NoAnswer, ResendError, textOf, type ResendApi } from './resend-api.js';

/** What Resend reports (EM-230, EM-231, EM-235, EM-293): posts it signs, and what it still knows of those Inlet missed. */

/** Those Inlet needs, and no opening or click: the provider's tracking is off (EM-215). */
export const RESEND_EVENTS = ['email.sent', 'email.delivered', 'email.delivery_delayed', 'email.bounced', 'email.complained', 'email.failed', 'email.suppressed'];

/** The tag that carries `OutgoingMessage.reference`. Every event of a message has its tags. */
export const REFERENCE_TAG = 'inlet_message';
/** Tags are an object in events, and a list of names and values when a message is read. */
const referenceOf = (tags: unknown): string | null => textOf(Array.isArray(tags) ? tags.map(fieldsOf).find(({ name }) => name === REFERENCE_TAG)?.value : fieldsOf(tags)[REFERENCE_TAG]);

// --- The proof --------------------------------------------------------------------

const WINDOW_MS = 5 * 60_000;

/** The Svix scheme: HMAC-SHA256 of `id.timestamp.body`. Several signatures while a secret is being replaced. */
export function readPost(signingSecret: string | null, { headers, body, now }: EventRequest): ReceivedEvent[] | null {
  const header = (name: string) => (typeof headers[name] === 'string' ? headers[name] : '');
  const id = header('svix-id');
  const timestamp = header('svix-timestamp');
  const key = Buffer.from(signingSecret?.replace(/^whsec_/, '') ?? '', 'base64');
  if (key.length === 0 || id === '' || !/^\d{1,12}$/.test(timestamp)) return null;
  if (Math.abs(now.getTime() - Number(timestamp) * 1000) > WINDOW_MS) return null;
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest();
  const proven = header('svix-signature').split(' ').some((one) => {
    if (!one.startsWith('v1,')) return false;
    const given = Buffer.from(one.slice(3), 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!proven) return null;
  try {
    return [{ eventId: id, payload: kept(JSON.parse(body.toString('utf8'))) }];
  } catch {
    return null;
  }
}

/**
 * What is stored of an event. Not its subject, and not its `headers`, which the documentation leaves out:
 * they repeat ours, and the unsubscribe link in them acts for the reader (EM-092).
 *
 * A webhook hears of every message of the account. One without our reference was sent by another application, and
 * nothing kept of it says to whom: its ID alone could still find a message of ours (EM-233). The words of a bounce
 * go too, since servers repeat the address in them.
 */
function kept(payload: unknown): Record<string, unknown> {
  const { type, created_at, data } = fieldsOf(payload);
  const { email_id, to, tags, bounce, failed, suppressed } = fieldsOf(data);
  const reference = referenceOf(tags);
  if (reference === null) return { type, created_at, data: { email_id, bounce: { type: fieldsOf(bounce).type, subType: fieldsOf(bounce).subType } } };
  return { type, created_at, data: { email_id, to, tags: { [REFERENCE_TAG]: reference }, bounce, failed, suppressed } };
}

// --- Its meaning -------------------------------------------------------------------

/** An address of `Name <address>`. */
const bare = (value: unknown): string | null => textOf(value)?.replace(/^.*<([^<>]+)>\s*$/, '$1') ?? null;
const words = (...parts: unknown[]): string | null => parts.flat().filter((part) => typeof part === 'string' && part !== '').join(' ') || null;

export function interpretResendEvent(payload: unknown): ProviderEvent {
  const { type, created_at, data } = fieldsOf(payload);
  const { email_id, to, tags, bounce, failed, suppressed } = fieldsOf(data);
  const event = {
    occurredAt: dateOf(created_at) ?? new Date(),
    reference: referenceOf(tags),
    providerMessageId: textOf(email_id),
    recipient: bare(Array.isArray(to) ? to[0] : to),
    diagnostic: null,
  };
  switch (type) {
    case 'email.sent':
      return { ...event, type: 'accepted' };
    case 'email.delivered':
      return { ...event, type: 'delivered' };
    case 'email.delivery_delayed':
      return { ...event, type: 'delayed' };
    case 'email.complained':
      return { ...event, type: 'complained' };
    case 'email.failed':
      return { ...event, type: 'failed', diagnostic: words(fieldsOf(failed).reason) };
    case 'email.suppressed': {
      const { message, type: list } = fieldsOf(suppressed);
      return { ...event, type: 'suppressed', diagnostic: words(message, list) };
    }
    case 'email.bounced': {
      const { type: kind, subType, message, diagnosticCode } = fieldsOf(bounce);
      const diagnostic = words(diagnosticCode, message);
      // Refused by a list, no server was asked. Resend reports it as a bounce, so it counts as one there.
      if (kind === 'Permanent' && subType === 'Suppressed') return { ...event, type: 'suppressed', suppressedFor: 'hard_bounce', countsAsBounce: true, diagnostic };
      const bounceClass = kind === 'Permanent' ? 'hard' : kind === 'Transient' || kind === 'Temporary' ? 'soft' : 'undetermined';
      return { ...event, type: 'bounced', bounceClass, diagnostic };
    }
    default:
      return { ...event, type: 'informational' };
  }
}

// --- The webhook ---------------------------------------------------------------------

export type Webhook = { id: string; endpoint: unknown; status: unknown; events: string[] };

/** The webhook Inlet created, else one somebody made for this connection's address. */
export async function findWebhook(api: ResendApi, account: ProviderAccount, signal: AbortSignal): Promise<Webhook | null> {
  const all = await api.all('/webhooks', signal);
  const found = all.find(({ id }) => id === account.settings.webhookId) ?? all.find(({ endpoint }) => endpoint === account.eventAddress);
  return found ? { id: String(found.id), endpoint: found.endpoint, status: found.status, events: Array.isArray(found.events) ? found.events.map(String) : [] } : null;
}

export const missingEvents = (webhook: Webhook): string[] => RESEND_EVENTS.filter((event) => !webhook.events.includes(event));

/**
 * EM-293. The account may serve other applications: the one webhook ever changed is the one whose ID
 * Inlet stored when it created it, and none is removed.
 */
export function webhookSetUp(api: ResendApi, account: ProviderAccount): EventSetUp {
  const address = account.eventAddress ?? '';
  const resource = { kind: 'webhook', name: address };
  return {
    preview: () => ({ resources: [resource], template: null }),
    run: async (signal) => {
      if (!address.startsWith('https://')) throw new ProviderRefusal('Resend posts events to a public HTTPS address only, and INLET_PUBLIC_URL is not one.');
      return refusals(async () => {
        const wanted = { endpoint: address, events: RESEND_EVENTS };
        const found = await findWebhook(api, account, signal);
        if (!found) {
          const made = await api.call('POST', '/webhooks', { signal, body: wanted });
          return answer(textOf(made.id), textOf(made.signing_secret), true);
        }
        const ours = found.id === account.settings.webhookId;
        if (ours) await api.call('PATCH', `/webhooks/${encodeURIComponent(found.id)}`, { signal, body: { ...wanted, status: 'enabled' } });
        else if (found.status !== 'enabled' || missingEvents(found).length > 0) {
          throw new ProviderRefusal(`A webhook that Inlet did not create already posts to this address, and it is off or lacks an event. In Resend, turn it on and select ${RESEND_EVENTS.join(', ')}, or delete it and try again.`);
        }
        const read = await api.call('GET', `/webhooks/${encodeURIComponent(found.id)}`, { signal });
        return answer(found.id, textOf(read.signing_secret), ours);
      });
    },
  };

  function answer(id: string | null, signingSecret: string | null, ours: boolean) {
    if (id === null || signingSecret === null) throw new ProviderRefusal('Resend did not answer with the signing secret of the webhook. Copy it from the webhook’s page into the settings of this connection.');
    return { settings: ours ? { webhookId: id } : {}, signingSecret, resources: ours ? [resource] : [] };
  }
}

/** The words of a refusal, or of no answer, for a person. */
export async function refusals<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof NoAnswer) throw new ProviderRefusal(error.message);
    if (!(error instanceof ResendError)) throw error;
    throw new ProviderRefusal(error.code === 'restricted_api_key' ? 'This API key may only send. Give the connection a key with full access, or do it in Resend.' : error.message, error.code === 'restricted_api_key');
  }
}

// --- What was missed ------------------------------------------------------------------

/** A message handed over this long before the first missed event may have had it. Resend tries to deliver for 14 hours. */
const EARLIER_MS = 24 * 3_600_000;

/**
 * EM-235. Resend keeps the events of a webhook with whether each was taken, and they are read there with
 * the ID they are posted with. Without a webhook, or when Resend turned it off after days of failures, the
 * last event of each recent message is what is left. A key that may only send reads neither.
 *
 * ponytail: one call an event missed, so 7,000 take an hour. Resend also posts them again by itself for a day.
 */
export async function* missedResendEvents(api: ResendApi, account: ProviderAccount, since: Date, stopping: AbortSignal): AsyncGenerator<ReceivedEvent[]> {
  const read = api.patiently(stopping);
  let webhook: Webhook | null;
  try {
    webhook = await findWebhook(api, account, AbortSignal.any([stopping, AbortSignal.timeout(10_000)]));
  } catch (error) {
    if (error instanceof ResendError && error.code === 'restricted_api_key') return;
    throw error;
  }

  if (webhook) {
    const path = `/webhooks/${encodeURIComponent(webhook.id)}/events`;
    for await (const page of api.pages(path, read)) {
      const recent = page.filter(({ created_at }) => (dateOf(created_at) ?? since) >= since);
      for (const { id, type, status } of recent) {
        if (status === 'success' || typeof id !== 'string' || !RESEND_EVENTS.includes(String(type))) continue;
        yield [{ eventId: id, payload: kept((await read(`${path}/${encodeURIComponent(id)}`)).payload) }];
      }
      if (recent.length < page.length) break;
    }
  }
  if (webhook?.status === 'enabled') return;

  const from = new Date(since.getTime() - EARLIER_MS);
  for await (const page of api.pages('/emails', read)) {
    const recent = page.filter(({ created_at }) => (dateOf(created_at) ?? from) >= from);
    for (const email of recent) {
      const event = await lastEventOf(email, read);
      if (event) yield [event];
    }
    if (recent.length < page.length) break;
  }
}

/** The last event of a message in the form of one that is posted. Its time is not known, so it has the message's. */
async function lastEventOf(email: Record<string, unknown>, read: (path: string) => Promise<Record<string, unknown>>): Promise<ReceivedEvent | null> {
  const { id, last_event: last, created_at } = email;
  if (typeof id !== 'string' || typeof last !== 'string') return null;
  // An opening or a click says that it arrived.
  const type = `email.${last === 'opened' || last === 'clicked' ? 'delivered' : last}`;
  if (!RESEND_EVENTS.includes(type)) return null;
  // Whether it is a hard bounce is in the message alone.
  const { to, tags, bounce } = last === 'bounced' ? await read(`/emails/${encodeURIComponent(id)}`) : email;
  return { eventId: `${id} ${type}`, payload: kept({ type, created_at, data: { email_id: id, to, tags, bounce } }) };
}
