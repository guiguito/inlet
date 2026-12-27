import { GetAccountCommand, GetConfigurationSetCommand, GetConfigurationSetEventDestinationsCommand, SendEmailCommand, type EventDestination, type GetAccountResponse, type GetConfigurationSetResponse } from '@aws-sdk/client-sesv2';
import { ListSubscriptionsByTopicCommand } from '@aws-sdk/client-sns';
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import type { Capabilities, CheckResult, Reason } from './contract.js';
import { awsError, BAD_CREDENTIAL, deniedAction, isBadCredential, isDenied, isMissing, readQueueUrl, type SesClients } from './ses-clients.js';
import type { SesQueue } from './ses-events.js';
import { OVERRIDE_ACTION, requestOf } from './ses-send.js';
import { receivesIn } from './ses-receive.js';
import { isMailQueue, PUBLISHED } from './ses-setup.js';

/** What a connection to SES can do now, and what stands in its way (EM-203, EM-215, EM-284, EM-286). */

export const assumed: Capabilities = {
  batch: { messages: 1, bytes: 5_000_000, attachments: true, refusedWhole: false },
  // EM-282: SES has no key, and may have taken a message its answer says nothing of.
  idempotency: null,
  events: { arrive: 'none', proof: null },
  // The least AWS gives, for a credential that may not read what the account has.
  rate: { messages: 1, calls: null },
  daily: { messages: null, window: 'rolling' },
  tracking: { control: 'message', state: 'unverified' },
  keepsUnsubscribeHeaders: true,
  // Only in some regions, which a check looks at.
  receives: false,
  // 40 MB once encoded, through this version of the API.
  messageBytes: 40_000_000,
  customHeaders: 15,
};

/** Stops a check with what it found. */
class Found extends Error {
  constructor(readonly result: CheckResult) {
    super('found');
  }
}

/**
 * The account an access key belongs to is written in the key itself. AWS does not document how, so it serves
 * only to notice that two connections share one (section 7), until a queue's address says it.
 */
export function accountOfKey(accessKeyId: string | undefined): string | null {
  const digits = [...(accessKeyId ?? '').slice(4)].map((char) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char));
  if (digits.length !== 16 || digits.includes(-1)) return null;
  const bits = digits.reduce((sum, digit) => sum * 32n + BigInt(digit), 0n);
  return String((bits >> 39n) & 0xffffffffffn).padStart(12, '0');
}

/** What the client learnt since it was opened, and a check cannot ask. */
export type SesMemory = {
  queue: SesQueue | null;
  /** What `tryOut` last answered. Until it has, sending goes on as `assumed` says, and is refused where it may not. */
  tried: 'both' | 'no_override' | 'no_sending';
  /** When a message was refused for its tracking override. */
  overrideRefusedAt: number | null;
  /** A message was refused for want of a permission, and none was taken since. */
  sendRefused: { message: string; at: number } | null;
};
/** Then a message tries again: a policy for a few identities cannot be asked about, only used. */
const REFUSED_MS = 60 * 60_000;
const refusedLately = (at: number | null | undefined): boolean => typeof at === 'number' && Date.now() - at < REFUSED_MS;

export type CheckedAccount = { configurationSet: string | null; queueUrl: string | null; accessKeyId?: string };

export async function checkSes(clients: SesClients, account: CheckedAccount, memory: SesMemory, abortSignal: AbortSignal): Promise<CheckResult> {
  const { ses, sns, sqs, region } = clients;
  const options = { abortSignal };
  const reasons: Reason[] = [];
  const say = (code: string, message: string) => void reasons.push({ code, message });

  /** The answer; null when the credential may not ask, which is said, or when there is no such thing. */
  const ask = async <T>(work: Promise<T>, unknown: string | null): Promise<T | 'missing' | null> => {
    try {
      return await work;
    } catch (error) {
      const aws = awsError(error);
      if (aws.name === 'CredentialsProviderError') throw new Found({ state: 'failing', reasons: [{ code: 'no_identity', message: 'This server has no AWS identity to use. Give it a role, or enter an access key here.' }] });
      if (isBadCredential(aws)) throw new Found({ state: 'failing', reasons: [{ code: 'credential_refused', message: BAD_CREDENTIAL }] });
      if (isDenied(aws)) {
        if (unknown) say('missing_permission', `The credential may not use ${deniedAction(aws) ?? 'an operation Inlet needs'}, so Inlet cannot tell ${unknown}.`);
        return null;
      }
      if (isMissing(aws)) return 'missing';
      throw error;
    }
  };

  try {
    const { configurationSet, queueUrl } = account;
    const [read, set, destinations, tried] = await Promise.all([
      ask(ses.send(new GetAccountCommand({}), options), 'the quota and the rate of the account, whether it may write to anyone, and whether AWS has restricted it. It sends one message a second until then'),
      configurationSet === null ? null : ask(ses.send(new GetConfigurationSetCommand({ ConfigurationSetName: configurationSet }), options), 'how the configuration set treats messages'),
      configurationSet === null ? null : ask(ses.send(new GetConfigurationSetEventDestinationsCommand({ ConfigurationSetName: configurationSet }), options), 'whether events will arrive'),
      tryOut(clients, configurationSet, abortSignal),
    ]);
    const known: GetAccountResponse | null = read === 'missing' ? null : read;

    // EM-286: AWS sends no event when it stops an account.
    if (known?.EnforcementStatus === 'SHUTDOWN') return stopped('account_shutdown', 'AWS has stopped the sending of this account because of the mail it sent. Its Sending review page, in the SES console, says why and how to ask for it back.');
    if (known?.SendingEnabled === false) return stopped('sending_paused', 'Sending is paused for this account in this region, by AWS or by somebody with access to it. Resume it in the SES console.');
    if (set === 'missing' || destinations === 'missing') return { state: 'failing', reasons: [{ code: 'configuration_set_missing', message: `The configuration set ${configurationSet} does not exist in ${region}, and SES refuses messages that name it. Set up events again, or correct its name.` }] };
    if (set?.SendingOptions?.SendingEnabled === false) return stopped('configuration_set_paused', `Sending is switched off for the configuration set ${configurationSet}. Switch it on in the SES console.`);

    if (tried !== 'both' && memory.sendRefused && refusedLately(memory.sendRefused.at)) return stopped('access_denied', memory.sendRefused.message);
    if (tried === 'no_sending') say('missing_permission', 'The credential may not use ses:SendEmail for every sender, so Inlet cannot tell whether it may send from yours. Send a diagnostic message to know.');

    const quota = known?.SendQuota;
    if (known && known.ProductionAccessEnabled !== true) {
      say('sandbox', `The account is in the sandbox: ${(quota?.Max24HourSend ?? 200).toLocaleString('en-US')} messages a day, to verified addresses only. Ask for production access on the Account dashboard of the SES console, in the region ${region}.`);
    }
    if (known?.EnforcementStatus === 'PROBATION') say('under_review', 'AWS is reviewing this account because of the mail it sends, and may stop it. The SES console says what to correct.');

    const events = await eventsArrive();
    if (tried !== 'unknown') memory.tried = tried;
    const tracking = trackingOf(known, set, destinations, memory.tried === 'both' && !refusedLately(memory.overrideRefusedAt));
    // The question is now refused as the message was, so its next answer can be believed.
    if (tried === 'no_override') memory.overrideRefusedAt = null;
    // -1 means that there is no limit.
    const limit = (figure: number | undefined) => (figure !== undefined && figure > 0 ? figure : null);
    const accountId = readQueueUrl(queueUrl)?.accountId ?? accountOfKey(account.accessKeyId);
    return {
      state: reasons.length > 0 ? 'limited' : 'ready',
      reasons,
      capabilities: {
        ...assumed,
        events,
        rate: { messages: known ? limit(quota?.MaxSendRate) : assumed.rate.messages, calls: null },
        daily: { messages: limit(quota?.Max24HourSend), window: 'rolling' },
        tracking,
        receives: receivesIn(region),
        ...(accountId ? { account: `${accountId}/${region}` } : {}),
      },
      ...(quota?.SentLast24Hours === undefined ? {} : { usage: { messages: Math.ceil(quota.SentLast24Hours) } }),
    };

    /**
     * The whole way of an event: the set publishes it to a topic, which feeds the queue, which can be read. Where a link is
     * missing the queue is read all the same, for what it holds, but proves nothing: `proof` is null.
     */
    async function eventsArrive(): Promise<Capabilities['events']> {
      const broken = (code: string, message: string): Capabilities['events'] => {
        say(code, message);
        return { arrive: queueUrl === null ? 'none' : 'pull', proof: null };
      };
      if (configurationSet === null || queueUrl === null) return broken('no_events', 'No event arrives yet, so Inlet hears of no delivery, bounce or complaint, and this connection carries transactional messages only. Set up events.');
      const queue = readQueueUrl(queueUrl);
      if (!queue || queue.region !== region) return broken('queue_region', `The queue is not in the region ${region}. Events of SES go to a queue of the same region.`);
      if (isMailQueue(queue.name)) {
        say('queue_is_for_mail', `The queue ${queue.name} is that of the mail this connection receives, and reading it for events would delete the mail. Inlet does not. Set up events again, or enter the address of the event queue.`);
        return { arrive: 'none', proof: null };
      }
      const attributes = await ask(sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }), options), 'whether the queue is there');
      if (attributes === 'missing') return broken('queue_missing', `The queue ${queue.name} does not exist. Set up events again.`);
      if (memory.queue?.problem) return broken(memory.queue.problem.code, memory.queue.problem.message);
      if (destinations !== null) {
        const topics = (destinations as { EventDestinations?: EventDestination[] }).EventDestinations?.filter((one) => one.Enabled && one.SnsDestination?.TopicArn) ?? [];
        if (topics.length === 0) return broken('no_event_destination', `The configuration set ${configurationSet} publishes its events to no SNS topic. Set up events again.`);
        // The topic that feeds our queue, whatever else the set publishes to.
        let feeds: EventDestination | undefined;
        let unread = false;
        for (const one of topics) {
          const found = await subscribed(one.SnsDestination!.TopicArn!, `:${queue.accountId}:${queue.name}`);
          if (found === null) unread = true;
          if (found) feeds = one;
        }
        if (!feeds && !unread) return broken('queue_not_subscribed', `No topic of the configuration set ${configurationSet} feeds the queue ${queue.name}. Set up events again.`);
        const missing = feeds ? PUBLISHED.filter((type) => !feeds.MatchingEventTypes?.includes(type)) : [];
        if (missing.length > 0) return broken('events_incomplete', `The configuration set ${configurationSet} does not publish ${missing.join(', ')}. Set up events again.`);
      }
      return { arrive: 'pull', proof: 'credential' };
    }

    /** Null when the credential may not ask. */
    async function subscribed(topicArn: string, queue: string): Promise<boolean | null> {
      for (let NextToken: string | undefined; ; ) {
        const page = await ask(sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn, NextToken }), options), 'whether the topic feeds the queue');
        if (page === null) return null;
        if (page === 'missing') return false;
        if (page.Subscriptions?.some(({ Protocol, Endpoint, SubscriptionArn }) => Protocol === 'sqs' && Endpoint?.endsWith(queue) && SubscriptionArn?.startsWith('arn:'))) return true;
        NextToken = page.NextToken;
        if (!NextToken) return false;
      }
    }

    /** EM-284: off with each message where the credential may, else by the settings that would turn it on. */
    function trackingOf(owner: GetAccountResponse | null, own: GetConfigurationSetResponse | null, published: unknown, perMessage: boolean): Capabilities['tracking'] {
      const control = perMessage ? 'message' : 'account';
      // SES's own subscription management replaces our unsubscribe headers and links, and no message can switch it off.
      if (own?.ContactListOptions && 'ListManagementOptions' in own.ContactListOptions && own.ContactListOptions.ListManagementOptions) {
        say('list_management', `The configuration set ${configurationSet} adds the unsubscribe links of SES in place of ours. Remove its contact list, or set up events to have a set of Inlet's own.`);
        return { control, state: 'on' };
      }
      if (configurationSet === null) return { control, state: perMessage ? 'off' : 'unverified' };
      if (own === null) return { control, state: 'unverified' };
      if (perMessage) return { control, state: 'off' };
      if (published === null) return { control, state: 'unverified' };
      const engagement = own.VdmOptions?.DashboardOptions?.EngagementMetrics ?? (owner === null ? null : owner.VdmAttributes?.VdmEnabled === 'ENABLED' ? owner.VdmAttributes.DashboardAttributes?.EngagementMetrics : 'DISABLED');
      const types = (published as { EventDestinations?: EventDestination[] }).EventDestinations?.filter(({ Enabled }) => Enabled).flatMap((one) => one.MatchingEventTypes ?? []) ?? [];
      if (engagement === 'ENABLED' || types.includes('OPEN') || types.includes('CLICK')) {
        say('provider_tracking', `SES tracks opens or clicks of messages sent with the configuration set ${configurationSet}. Grant ${OVERRIDE_ACTION}, with which Inlet switches it off for each message, or turn it off in the set and in Virtual Deliverability Manager.`);
        return { control, state: 'on' };
      }
      return { control, state: engagement === null ? 'unverified' : 'off' };
    }
  } catch (error) {
    if (error instanceof Found) return error.result;
    throw error;
  }
}

const stopped = (code: string, message: string): CheckResult => ({ state: 'paused', reasons: [{ code, message }], until: null });

/** A name that can never be verified (RFC 2606), so that nothing can leave from it. */
const NOBODY = { name: '', address: 'check@inlet-check.invalid' };

/**
 * Whether the credential may send, and switch tracking off for one message: nothing says it but trying. The
 * message is refused in any case, for its sender, and SES looks at the permissions as it looks at any.
 */
async function tryOut({ ses }: SesClients, configurationSet: string | null, abortSignal: AbortSignal): Promise<SesMemory['tried'] | 'unknown'> {
  const message = { reference: 'inlet-check', from: NOBODY, to: { name: null, address: 'success@simulator.amazonses.com' }, replyTo: null, subject: 'Inlet checks this connection', html: null, text: 'This message cannot leave.', headers: [], attachments: [] };
  try {
    await ses.send(new SendEmailCommand(requestOf(message, configurationSet, true)), { abortSignal });
    return 'both';
  } catch (error) {
    const aws = awsError(error);
    // Refused for what the message is, and not for who asks.
    if (aws.name === 'MessageRejected') return 'both';
    if (isDenied(aws)) return deniedAction(aws) === OVERRIDE_ACTION ? 'no_override' : 'no_sending';
    // The other questions, asked at the same time, say what is wrong.
    return 'unknown';
  }
}
