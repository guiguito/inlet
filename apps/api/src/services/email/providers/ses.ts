import type { ProviderAdapter, ProviderForm, SettingsField } from './contract.js';
import { openClients, QUEUE_URL, readQueueUrl, REGION, type SesOptions } from './ses-clients.js';
import { accountOfKey, assumed, checkSes, type SesMemory } from './ses-check.js';
import { sesDomains, sesSuppressions } from './ses-domains.js';
import { interpretSesEvent, SesQueue } from './ses-events.js';
import { MAIL_BUCKET, receivingOf, mailMemory, receivingReasons, sesReceiving } from './ses-receive.js';
import { OVERRIDE_ACTION, OVERRIDE_REFUSED, sendOne } from './ses-send.js';
import { eventSetUp, isMailQueue } from './ses-setup.js';

/**
 * Amazon SES (EM-280 to EM-289), through its API v2, and v1 for receiving. No idempotency key, no batch for content we render, a quota of
 * any 24 hours, and events through a queue. Its documentation was read, and its answers looked at, on December 24, 2026.
 */

// --- Permissions (EM-200) --------------------------------------------------------------

type Statement = { Effect: 'Allow'; Action: string[]; Resource: string | string[]; Condition?: unknown };
const allow = (Action: string[], Resource: string | string[] = '*', Condition?: unknown): Statement => ({ Effect: 'Allow', Action, Resource, ...(Condition ? { Condition } : {}) });
const IDENTITIES = 'arn:aws:ses:*:*:identity/*';
const SETS = 'arn:aws:ses:*:*:configuration-set/inlet-*';
const TOPICS = 'arn:aws:sns:*:*:inlet-*';
const QUEUES = 'arn:aws:sqs:*:*:inlet-*';
const BUCKETS = 'arn:aws:s3:::inlet-*';
const OBJECTS = 'arn:aws:s3:::inlet-*/*';

const FEATURES: { feature: string; statements: Statement[] }[] = [
  {
    feature: 'Sending',
    statements: [
      allow(['ses:SendEmail'], [IDENTITIES, SETS]),
      // Only to switch it off.
      allow([OVERRIDE_ACTION], '*', { StringEquals: { 'ses:OpenTrackingEnabled': 'DISABLED', 'ses:ClickTrackingEnabled': 'DISABLED' } }),
    ],
  },
  { feature: 'Quota, rate and restrictions of the account', statements: [allow(['ses:GetAccount'])] },
  {
    feature: 'Events: deliveries, bounces and complaints',
    statements: [allow(['ses:GetConfigurationSet', 'ses:GetConfigurationSetEventDestinations'], SETS), allow(['sns:ListSubscriptionsByTopic'], TOPICS), allow(['sqs:GetQueueAttributes', 'sqs:ReceiveMessage', 'sqs:DeleteMessage'], QUEUES)],
  },
  {
    feature: 'Set up events, once: a CloudFormation template does it too',
    statements: [
      allow(['ses:CreateConfigurationSet', 'ses:CreateConfigurationSetEventDestination', 'ses:UpdateConfigurationSetEventDestination'], SETS),
      allow(['sns:CreateTopic', 'sns:SetTopicAttributes', 'sns:Subscribe'], TOPICS),
      allow(['sqs:CreateQueue', 'sqs:GetQueueUrl', 'sqs:SetQueueAttributes'], QUEUES),
    ],
  },
  {
    feature: 'Receiving mail',
    statements: [allow(['ses:DescribeActiveReceiptRuleSet']), allow(['ses:GetEmailIdentity'], IDENTITIES), allow(['sqs:GetQueueAttributes', 'sqs:ReceiveMessage', 'sqs:DeleteMessage'], QUEUES), allow(['s3:ListBucket'], BUCKETS), allow(['s3:GetObject', 's3:DeleteObject'], OBJECTS)],
  },
  {
    feature: 'Set up receiving for a domain, and end it: a CloudFormation template sets it up too',
    statements: [
      // Rules have no resource a policy could name.
      allow(['ses:DescribeActiveReceiptRuleSet', 'ses:DescribeReceiptRuleSet', 'ses:CreateReceiptRuleSet', 'ses:SetActiveReceiptRuleSet', 'ses:CreateReceiptRule', 'ses:UpdateReceiptRule', 'ses:DeleteReceiptRule']),
      allow(['sns:CreateTopic', 'sns:SetTopicAttributes', 'sns:Subscribe'], TOPICS),
      allow(['sqs:CreateQueue', 'sqs:GetQueueUrl', 'sqs:SetQueueAttributes'], QUEUES),
      allow(['s3:CreateBucket', 's3:PutBucketPublicAccessBlock', 's3:PutLifecycleConfiguration', 's3:PutBucketPolicy'], BUCKETS),
    ],
  },
  { feature: 'Domains', statements: [allow(['ses:ListEmailIdentities']), allow(['ses:CreateEmailIdentity', 'ses:GetEmailIdentity', 'ses:PutEmailIdentityMailFromAttributes'], IDENTITIES)] },
  { feature: 'Suppression list of the account', statements: [allow(['ses:ListSuppressedDestinations', 'ses:GetSuppressedDestination', 'ses:DeleteSuppressedDestination'])] },
];
const policyOf = (statements: Statement[]): string => JSON.stringify({ Version: '2012-10-17', Statement: statements }, null, 2);

// --- Settings ----------------------------------------------------------------------------

const AMBIENT: SettingsField = { name: 'ambient', label: 'Use the AWS identity of this server', help: 'The role or key the operator gave this deployment, in place of an access key of your own.', kind: 'checkbox', store: 'settings' };

/** Proposed and not imposed: AWS adds regions. From its page of SES endpoints, read on December 24, 2026. */
const REGIONS: Record<string, string> = {
  'us-east-1': 'US East (N. Virginia)', 'us-east-2': 'US East (Ohio)', 'us-west-1': 'US West (N. California)', 'us-west-2': 'US West (Oregon)', 'ca-central-1': 'Canada (Central)', 'ca-west-1': 'Canada West (Calgary)', 'mx-central-1': 'Mexico (Central)', 'sa-east-1': 'South America (São Paulo)',
  'eu-west-1': 'Europe (Ireland)', 'eu-west-2': 'Europe (London)', 'eu-west-3': 'Europe (Paris)', 'eu-central-1': 'Europe (Frankfurt)', 'eu-central-2': 'Europe (Zurich)', 'eu-north-1': 'Europe (Stockholm)', 'eu-south-1': 'Europe (Milan)', 'eu-south-2': 'Europe (Spain)', 'il-central-1': 'Israel (Tel Aviv)', 'me-south-1': 'Middle East (Bahrain)', 'af-south-1': 'Africa (Cape Town)',
  'ap-south-1': 'Asia Pacific (Mumbai)', 'ap-south-2': 'Asia Pacific (Hyderabad)', 'ap-southeast-1': 'Asia Pacific (Singapore)', 'ap-southeast-2': 'Asia Pacific (Sydney)', 'ap-southeast-3': 'Asia Pacific (Jakarta)', 'ap-southeast-4': 'Asia Pacific (Melbourne)', 'ap-southeast-5': 'Asia Pacific (Malaysia)', 'ap-southeast-6': 'Asia Pacific (New Zealand)', 'ap-southeast-7': 'Asia Pacific (Thailand)',
  'ap-northeast-1': 'Asia Pacific (Tokyo)', 'ap-northeast-2': 'Asia Pacific (Seoul)', 'ap-northeast-3': 'Asia Pacific (Osaka)', 'ap-east-2': 'Asia Pacific (Taipei)', 'us-gov-east-1': 'AWS GovCloud (US-East)', 'us-gov-west-1': 'AWS GovCloud (US-West)',
};

const formOf = (ambientAllowed: boolean): ProviderForm => ({
  name: 'Amazon SES',
  notes: [
    'A new AWS account is in the sandbox: 200 messages a day, to verified addresses only. Ask for production access in the SES console, for the region you choose here.',
    'SES gives no way to repeat a request safely. When it does not answer, a marketing message is not sent again: it stays unknown until an event settles it.',
    'The quota, the reputation and the suppression list belong to the whole account in the region: other applications that use it share them.',
    'The policy covers configuration sets, topics, queues and buckets whose names begin with inlet-, as those Inlet creates. Name yours in it if you use others. In GovCloud, replace arn:aws: with arn:aws-us-gov:.',
  ],
  fields: [
    { name: 'region', label: 'Region', help: 'Where mail leaves from. Each region has its own domains, quota and sandbox. The AWS console shows its code beside its name.', kind: 'text', store: 'settings', required: true, pattern: REGION, placeholder: 'eu-west-1', options: Object.entries(REGIONS).map(([value, label]) => ({ value, label })) },
    ...(ambientAllowed ? [AMBIENT] : []),
    { name: 'accessKeyId', label: 'Access key ID', help: 'Of an IAM user that has the policy.', kind: 'text', store: 'credential', required: true, unless: 'ambient', pattern: 'AKIA[A-Z0-9]{12,124}', placeholder: 'AKIA…' },
    { name: 'secretAccessKey', label: 'Secret access key', help: 'Shown once, when the access key is created. The password for SMTP is another one.', kind: 'text', store: 'credential', required: true, unless: 'ambient', pattern: '[A-Za-z0-9/+=]{16,256}' },
    { name: 'configurationSet', label: 'Configuration set', help: 'Set up events fills it in.', kind: 'text', store: 'settings', bySetUp: true, pattern: '[A-Za-z0-9_-]{1,64}', placeholder: 'inlet-…' },
    { name: 'queueUrl', label: 'Address of the event queue', help: 'Set up events fills it in. It belongs to the AWS account that sends. Inlet empties it, so it must serve this connection alone.', kind: 'text', store: 'settings', bySetUp: true, pattern: QUEUE_URL, placeholder: 'https://sqs.eu-west-1.amazonaws.com/123456789012/inlet-…' },
    { name: 'mailQueueUrl', label: 'Address of the mail queue', help: 'Only to receive mail. Set up receiving fills it in, or it is an output of its template. It is another queue than that of the events.', kind: 'text', store: 'settings', bySetUp: true, pattern: QUEUE_URL, placeholder: 'https://sqs.eu-west-1.amazonaws.com/123456789012/inlet-…-mail' },
    { name: 'mailBucket', label: 'Mail bucket', help: 'Only to receive mail. Set up receiving fills it in, or it is an output of its template. Inlet deletes each message there once it has stored it.', kind: 'text', store: 'settings', bySetUp: true, pattern: MAIL_BUCKET, placeholder: 'inlet-…-123456789012' },
  ],
  credentialSteps: [
    'In the AWS console, open IAM, then Policies. Press Create policy, choose JSON, and paste the policy below in place of what is there. Press Next, name it inlet, and create it.',
    'Still in IAM, open Users and press Create user. It needs no access to the console. Under Set permissions, choose Attach policies directly and select inlet.',
    'Open that user, then Security credentials, and press Create access key. For the use case, choose Other.',
    'Copy the access key and the secret access key. AWS shows the second once.',
  ],
  permissions: FEATURES.map(({ feature, statements }) => ({ feature, permissions: statements.flatMap(({ Action }) => Action), policy: policyOf(statements) })),
  policy: policyOf(FEATURES.flatMap(({ statements }) => statements)),
  eventAddressHelp: null,
  domainHelp: 'In the SES console, in the region of this connection, open Identities and create one of the type Domain with Easy DKIM. Create the CNAME records it shows at your DNS provider, and wait until SES calls the domain verified.',
});

// --- The adapter ---------------------------------------------------------------------------

export const createSesAdapter = (options: SesOptions = {}): ProviderAdapter => ({
  assumed,
  // The credential may not look at the domain, or a rule of somebody else may stop its mail.
  receivingDoubts: ['receiving_permission', 'receipt_rule_stopped'],
  form: (env) => formOf(env.INLET_EMAIL_AWS_AMBIENT),
  connect: (account, env) => {
    const clients = openClients(account, env?.INLET_EMAIL_AWS_AMBIENT === true, options);
    const text = (name: string): string | null => (typeof account.settings[name] === 'string' ? account.settings[name] : null);
    const configurationSet = text('configurationSet');
    const queueUrl = text('queueUrl');
    const eventQueue = readQueueUrl(queueUrl);
    // The reader of the events deletes what is none: it is never opened on the mail, which a person may name here by mistake.
    const queue = configurationSet !== null && eventQueue && !isMailQueue(eventQueue.name) ? new SesQueue(clients, { queueUrl: queueUrl!, configurationSet }) : null;
    const memory: SesMemory = { queue, tried: 'both', overrideRefusedAt: null, sendRefused: null };
    const { accessKeyId } = account.credential;
    const receiving = receivingOf(account.connectionId, clients.region, account.settings);
    const mail = mailMemory();
    return {
      send: async (messages, { signal, record = assumed }) => {
        const outcomes = await Promise.all(messages.map((message) => sendOne(clients, message, { configurationSet, trackingOff: record.tracking.control === 'message', signal })));
        // For the next check, which may find again that nothing is wrong.
        for (const one of outcomes) {
          if (one.outcome === 'accepted') memory.sendRefused = null;
          else if (one.outcome === 'pause' && one.code === OVERRIDE_REFUSED) memory.overrideRefusedAt = Date.now();
          else if (one.outcome === 'pause' && one.code === 'access_denied') memory.sendRefused = { message: one.diagnostic, at: Date.now() };
        }
        return { outcomes };
      },
      checkConnection: async (signal) => {
        const checked = await checkSes(clients, { configurationSet, queueUrl, ...(accessKeyId ? { accessKeyId } : {}) }, memory, signal);
        if (checked.state !== 'ready' && checked.state !== 'limited') return checked;
        // Said, and no more: the state is that of sending, which a fault of receiving does not touch. Asked after it, since SES counts the calls of both.
        return { ...checked, reasons: [...checked.reasons, ...(await receivingReasons(clients, receiving, account.settings, mail, signal))] };
      },
      // Nothing is posted: everything comes through the queue (EM-283).
      readEvents: () => null,
      interpretEvent: interpretSesEvent,
      ...(queue ? { pullEvents: (signal: AbortSignal) => queue.pull(signal) } : {}),
      domains: sesDomains(clients),
      suppressions: sesSuppressions(clients),
      setUpEvents: eventSetUp(clients, account.connectionId),
      receive: sesReceiving(clients, account.connectionId, receiving, mail, eventQueue?.accountId ?? accountOfKey(accessKeyId)),
      close: clients.close,
    };
  },
});

export const sesAdapter = createSesAdapter();
