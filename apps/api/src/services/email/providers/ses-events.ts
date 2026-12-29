import { DeleteMessageBatchCommand, ReceiveMessageCommand, type Message } from '@aws-sdk/client-sqs';
import { GetSuppressedDestinationCommand } from '@aws-sdk/client-sesv2';
import { sha256 } from '../../../lib/crypto.js';
import { timeLimit } from '../../../lib/time-limit.js';
import type { ProviderEvent, PulledEvents, Reason, ReceivedEvent } from './contract.js';
import { awsError, deniedAction, isDenied, isMissing, readQueueUrl, type SesClients } from './ses-clients.js';
import { REFERENCE_TAG } from './ses-send.js';

/**
 * Events through SQS (EM-283 to EM-285): SES publishes them to an SNS topic, which feeds the queue read
 * here. The proof is the credential that reads the queue, and that an event names the account of the queue and
 * the configuration set of this connection (EM-231).
 */

type SesEvent = {
  eventType?: string;
  mail?: { timestamp?: string; messageId?: string; sendingAccountId?: string; destination?: string[]; tags?: Record<string, string[] | undefined> };
  bounce?: { timestamp?: string; bounceType?: string; bounceSubType?: string; bouncedRecipients?: { emailAddress?: string; status?: string; diagnosticCode?: string }[] };
  complaint?: { timestamp?: string; complaintSubType?: string | null; complaintFeedbackType?: string; userAgent?: string };
  delivery?: { timestamp?: string; smtpResponse?: string };
  deliveryDelay?: { timestamp?: string; delayType?: string; delayedRecipients?: { status?: string; diagnosticCode?: string }[] };
  reject?: { reason?: string };
  failure?: { errorMessage?: string };
  /** Added here: why the account's own list holds the address. */
  accountList?: 'BOUNCE' | 'COMPLAINT';
};

// --- Reading one -------------------------------------------------------------------

type Read = { event: SesEvent; eventId: string } | 'noise' | 'refused';

/** The text of SNS's message, whether SNS wrapped it or was told to deliver it raw. */
function readBody(body: string, own: { accountId: string; configurationSet: string }): Read {
  let text = body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
    const { Type, Message: inner } = (parsed ?? {}) as { Type?: unknown; Message?: unknown };
    if (Type === 'Notification' && typeof inner === 'string') {
      text = inner;
      // SES tries the topic each time an event destination is written.
      if (inner.startsWith('Successfully validated SNS topic')) return 'noise';
      parsed = JSON.parse(inner);
    }
  } catch {
    return text.startsWith('Successfully validated SNS topic') ? 'noise' : 'refused';
  }
  const event = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as SesEvent;
  const { mail } = event;
  if (!event.eventType || mail?.sendingAccountId !== own.accountId || mail.tags?.['ses:configuration-set']?.[0] !== own.configurationSet) return 'refused';
  // The same text each time SQS, or SNS, delivers it again; the IDs they give it are not always.
  return { event, eventId: sha256(text) };
}

/** What is stored: not the headers, one of which unsubscribes whoever opens it, nor the addresses of our servers in the tags. */
function trimmed(event: SesEvent): SesEvent {
  const { timestamp, messageId, sendingAccountId, destination, tags } = event.mail!;
  const kept = Object.fromEntries([REFERENCE_TAG, 'ses:configuration-set'].flatMap((name) => (tags?.[name] ? [[name, tags[name]]] : [])));
  return { ...event, mail: { ...(timestamp ? { timestamp } : {}), ...(messageId ? { messageId } : {}), ...(sendingAccountId ? { sendingAccountId } : {}), ...(destination ? { destination } : {}), tags: kept } };
}

const ON_LIST = /^On(Account|Tenant)SuppressionList$/;

/** EM-230, EM-285. */
export function interpretSesEvent(payload: unknown): ProviderEvent {
  const { eventType, mail = {}, bounce, complaint, delivery, deliveryDelay, reject, failure, accountList } = (payload ?? {}) as SesEvent;
  const about = (type: ProviderEvent['type'], at: string | undefined, diagnostic: string | null | undefined, more: Partial<ProviderEvent> = {}): ProviderEvent => {
    const time = new Date(at ?? mail.timestamp ?? Date.now());
    return {
      type,
      occurredAt: Number.isNaN(time.getTime()) ? new Date() : time,
      reference: mail.tags?.[REFERENCE_TAG]?.[0] ?? null,
      providerMessageId: mail.messageId ?? null,
      // Our one recipient. A bounce may name the address the message was forwarded to.
      recipient: mail.destination?.[0] ?? null,
      diagnostic: diagnostic || null,
      ...more,
    };
  };
  const fromList = accountList === 'COMPLAINT' ? 'complaint' : accountList === 'BOUNCE' ? 'hard_bounce' : undefined;
  switch (eventType) {
    case 'Send':
      return about('accepted', undefined, null);
    case 'Delivery':
      return about('delivered', delivery?.timestamp, delivery?.smtpResponse);
    case 'DeliveryDelay': {
      const [delayed] = deliveryDelay?.delayedRecipients ?? [];
      return about('delayed', deliveryDelay?.timestamp, [deliveryDelay?.delayType, delayed?.diagnosticCode ?? delayed?.status].filter(Boolean).join(': '));
    }
    case 'Bounce': {
      const { bounceType = '', bounceSubType = '', timestamp, bouncedRecipients = [] } = bounce ?? {};
      const { status = '', diagnosticCode } = bouncedRecipients[0] ?? {};
      // The status with them: what Inlet makes of a bounce is read there (EM-230, EM-264).
      const words = [diagnosticCode?.includes(status) ? '' : status, diagnosticCode ?? `${bounceType} ${bounceSubType}`].filter(Boolean).join(' ');
      // Out of the office: the message arrived.
      if (bounceSubType === 'AutoReply') return about('informational', timestamp, words);
      // The global list, which AWS counts in the bounce rate of the account; its other lists it does not.
      if (bounceSubType === 'Suppressed') return about('suppressed', timestamp, words, { suppressedFor: 'hard_bounce', countsAsBounce: true });
      if (bounceSubType === 'EmailValidationSuppressed') return about('suppressed', timestamp, words, { suppressedFor: 'hard_bounce' });
      if (ON_LIST.test(bounceSubType)) return about('suppressed', timestamp, words, fromList ? { suppressedFor: fromList } : {});
      // Only where a configuration set manages subscriptions, which the check says to undo. The address is good.
      if (bounceSubType === 'UnsubscribedRecipient') return about('failed', timestamp, 'Amazon SES did not send it: the recipient left the contact list of the configuration set.');
      return about('bounced', timestamp, words, { bounceClass: bounceType === 'Permanent' ? 'hard' : bounceType === 'Transient' ? 'soft' : 'undetermined' });
    }
    case 'Complaint': {
      const words = [complaint?.complaintFeedbackType, complaint?.userAgent].filter(Boolean).join(', ');
      // SES took the message and did not send it: nobody complained of this one.
      if (ON_LIST.test(complaint?.complaintSubType ?? '')) return about('suppressed', complaint?.timestamp, 'On the suppression list of the AWS account', { suppressedFor: 'complaint' });
      return about(complaint?.complaintFeedbackType === 'not-spam' ? 'informational' : 'complained', complaint?.timestamp, words);
    }
    case 'Reject':
      return about('failed', undefined, `Amazon SES refused it after taking it: ${reject?.reason ?? 'bad content'}`);
    case 'Rendering Failure':
      return about('failed', undefined, failure?.errorMessage);
    default:
      return about('informational', undefined, null);
  }
}

// --- Reading the queue -------------------------------------------------------------

/** Less than the ten seconds of a call (EM-207), so that an empty queue ends it, and not the clock. */
const WAIT_SECONDS = 8;
/** Calls at once while the queue is busy: each takes ten messages at most. */
const BUSY_CALLS = 10;
/** Long enough to store them. What is not deleted by then comes again, and is known by its ID. */
const HIDDEN_SECONDS = 60;
const DELETE_LIMIT_MS = 10_000;
/** For reading why the account's list holds an address, all together: events never wait for it longer. */
const LIST_LIMIT_MS = 2_000;

export class SesQueue {
  private busy = false;
  /** What was wrong the last time it was read, and the last time something was deleted from it. */
  private wrong: { read: Reason | null; forget: Reason | null } = { read: null, forget: null };

  constructor(
    private readonly clients: SesClients,
    private readonly own: { queueUrl: string; configurationSet: string },
  ) {}

  /** The permission that is missing, or what else is wrong, for the check to say (EM-203). */
  get problem(): Reason | null {
    return this.wrong.read ?? this.wrong.forget;
  }

  async pull(signal: AbortSignal): Promise<PulledEvents> {
    const { sqs } = this.clients;
    const receive = (wait: number) =>
      sqs.send(new ReceiveMessageCommand({ QueueUrl: this.own.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: wait, VisibilityTimeout: HIDDEN_SECONDS }), { abortSignal: signal });
    const answers = await Promise.allSettled(this.busy ? Array.from({ length: BUSY_CALLS }, () => receive(0)) : [receive(WAIT_SECONDS)]);
    const taken = answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value.Messages ?? []] : []));
    const failed = answers.find((answer) => answer.status === 'rejected');
    // One of several that failed loses nothing: what it took comes back.
    if (taken.length === 0 && failed) throw this.explained('read', failed.reason);
    this.wrong.read = null;
    const messages = taken.flat();
    this.busy = messages.length >= 10;

    const events: ReceivedEvent[] = [];
    let refused = 0;
    const accountId = readQueueUrl(this.own.queueUrl)!.accountId;
    for (const { Body = '' } of messages) {
      const read = readBody(Body, { accountId, configurationSet: this.own.configurationSet });
      if (read === 'refused') refused += 1;
      else if (read !== 'noise') events.push({ eventId: read.eventId, payload: trimmed(read.event) });
    }
    await this.sayWhyListed(events, signal);
    // What is no event of this connection is deleted with the others, or it would come back for two weeks.
    return { events, refused, done: () => this.forget(messages) };
  }

  private async forget(messages: Message[]): Promise<void> {
    const batches: Message[][] = [];
    for (let at = 0; at < messages.length; at += 10) batches.push(messages.slice(at, at + 10));
    const signal = AbortSignal.timeout(DELETE_LIMIT_MS);
    await Promise.all(
      batches.map(async (batch) => {
        try {
          // Those it could not delete come again in a minute, and are known by their ID.
          await this.clients.sqs.send(new DeleteMessageBatchCommand({ QueueUrl: this.own.queueUrl, Entries: batch.map(({ ReceiptHandle }, index) => ({ Id: String(index), ReceiptHandle })) }), { abortSignal: signal });
        } catch (error) {
          throw this.explained('forget', error);
        }
      }),
    );
    if (batches.length > 0) this.wrong.forget = null;
  }

  /** EM-285: the account's list says whether it holds an address for a bounce or a complaint. Without an answer it counts as a bounce, and the daily reading of the list corrects it. */
  private async sayWhyListed(events: ReceivedEvent[], signal: AbortSignal): Promise<void> {
    const until = Date.now() + LIST_LIMIT_MS;
    for (const event of events) {
      const payload = event.payload as SesEvent;
      const address: unknown = payload.mail?.destination?.[0];
      if (payload.bounce?.bounceSubType !== 'OnAccountSuppressionList' || typeof address !== 'string') continue;
      if (Date.now() > until) return;
      try {
        const { SuppressedDestination: entry } = await this.clients.ses.send(new GetSuppressedDestinationCommand({ EmailAddress: address }), { abortSignal: timeLimit(LIST_LIMIT_MS, signal) });
        if (entry?.Reason === 'BOUNCE' || entry?.Reason === 'COMPLAINT') payload.accountList = entry.Reason;
      } catch (error) {
        if (!isMissing(awsError(error))) return;
      }
    }
  }

  private explained(doing: 'read' | 'forget', error: unknown): unknown {
    const aws = awsError(error);
    if (isDenied(aws)) this.wrong[doing] = { code: 'missing_permission', message: `The credential may not use ${deniedAction(aws) ?? 'sqs:ReceiveMessage and sqs:DeleteMessage'} on the queue, so no event can be read.` };
    else if (isMissing(aws)) this.wrong[doing] = { code: 'queue_missing', message: 'The queue of this connection does not exist any more, so no event can be read. Set up events again.' };
    return error;
  }
}
