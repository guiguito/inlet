import { addAbortSignal, type Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutBucketLifecycleConfigurationCommand, PutBucketPolicyCommand, PutPublicAccessBlockCommand, type BucketLocationConstraint } from '@aws-sdk/client-s3';
import { CreateReceiptRuleCommand, CreateReceiptRuleSetCommand, DescribeActiveReceiptRuleSetCommand, SetActiveReceiptRuleSetCommand, UpdateReceiptRuleCommand, type ReceiptRule } from '@aws-sdk/client-ses';
import { DeleteMessageBatchCommand, GetQueueAttributesCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { sanitizeText } from '@inlet/shared';
import { sha256 } from '../../../lib/crypto.js';
import { MAIL_BYTES_MAX } from '../inbound/read.js';
import { ProviderRefusal, ReceivingFailure, type Capabilities, type ReceivedNotice, type ReceivingOperations, type ReceivingSetUp, type Reason, type Verdict } from './contract.js';
import { awsError, BAD_CREDENTIAL, deniedAction, isBadCredential, isDenied, isMissing, readQueueUrl, refusal, type SesClients } from './ses-clients.js';
import { created, makeQueue, ref, resourceName, templateQueue } from './ses-setup.js';

/**
 * Receiving through SES (EM-289): a receipt rule for each domain writes the message to a bucket, and tells of it through
 * a topic that feeds a queue. The queue is not that of the events, whose reader deletes what it does not know: an
 * image from before this one would delete the mail.
 */

/** Those that receive, from the "Email Receiving endpoints" of AWS's page of SES endpoints, read on December 27, 2026. */
const RECEIVING_REGIONS = new Set([
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'af-south-1', 'ap-southeast-3', 'ap-south-1', 'ap-northeast-3', 'ap-northeast-2', 'ap-southeast-1', 'ap-southeast-2',
  'ap-northeast-1', 'ca-central-1', 'eu-central-1', 'eu-west-1', 'eu-west-2', 'eu-south-1', 'eu-west-3', 'eu-north-1', 'il-central-1', 'me-south-1', 'sa-east-1',
]);
export const receivesIn = (region: string): Capabilities['receives'] => RECEIVING_REGIONS.has(region) && { spam: true, virus: true, dkimComparesFrom: true, largest: MAIL_BYTES_MAX };

const mailName = (connectionId: string): string => `${resourceName(connectionId)}-mail`;
/** The name of a bucket is unique among all accounts, and takes no `_`. */
const bucketName = (connectionId: string, accountId: string): string => `${resourceName(connectionId).replaceAll('_', '-')}-${accountId}`;
const ruleName = (connectionId: string, domain: string): string => `${resourceName(connectionId)}-${sha256(domain).slice(0, 12)}`;
/** Only for an account that has no active set. */
const RULE_SET = 'inlet-receiving';
/** In case Inlet never comes back for them. */
const EXPIRE_DAYS = 30;
export const MAIL_BUCKET = 'inlet-[a-z0-9-]{1,43}-[0-9]{12}';

// --- What a connection receives through ----------------------------------------------------------

type Own = { queueUrl: string; bucket: string; accountId: string; topicArn: string };

/** From the settings, or null while receiving is not set up. The names are those `setUp` gives, so nothing of another connection is ever read. */
export function receivingOf(connectionId: string, region: string, { mailQueueUrl, mailBucket }: Record<string, unknown>): Own | null {
  const queue = readQueueUrl(mailQueueUrl);
  if (!queue || queue.region !== region || queue.name !== mailName(connectionId) || mailBucket !== bucketName(connectionId, queue.accountId)) return null;
  // No region that receives is outside the partition `aws`.
  return { queueUrl: queue.url, bucket: mailBucket, accountId: queue.accountId, topicArn: `arn:aws:sns:${region}:${queue.accountId}:${queue.name}` };
}

// --- Reading a notice ----------------------------------------------------------------------------

type Receipt = {
  notificationType?: unknown;
  mail?: { timestamp?: unknown; source?: unknown; messageId?: unknown; commonHeaders?: { from?: unknown; subject?: unknown } | null } | null;
  receipt?: { recipients?: unknown; action?: { type?: unknown; topicArn?: unknown; bucketName?: unknown; objectKey?: unknown } | null } & Record<string, unknown> | null;
};

const VERDICTS = ['spam', 'virus', 'spf', 'dkim', 'dmarc'] as const;
const STATUS = new Map<unknown, Verdict>([['PASS', 'pass'], ['FAIL', 'fail'], ['GRAY', 'gray']]);
const KEY = /^[A-Za-z0-9_-]{1,200}$/;
const text = (value: unknown): string | null => (typeof value === 'string' ? sanitizeText(value) : null);

/** A receipt of this account, this topic and this bucket. Null for anything else: nothing in it is followed. */
function readNotice(body: string, own: Own): ReceivedNotice | 'noise' | null {
  let read: Receipt | null;
  try {
    let parsed = JSON.parse(body) as { Type?: unknown; TopicArn?: unknown; Message?: unknown } | null;
    if (parsed?.Type === 'Notification' && typeof parsed.Message === 'string') {
      if (parsed.TopicArn !== own.topicArn) return null;
      // SES tries the topic when a rule is written.
      if (parsed.Message.startsWith('Successfully validated SNS topic')) return 'noise';
      parsed = JSON.parse(parsed.Message);
    }
    read = parsed as Receipt | null;
  } catch {
    return null;
  }
  const { mail, receipt } = read ?? {};
  const { type, topicArn, bucketName: bucket, objectKey: key } = receipt?.action ?? {};
  if (read?.notificationType !== 'Received' || !mail || type !== 'S3' || topicArn !== own.topicArn || bucket !== own.bucket || typeof key !== 'string' || !KEY.test(key) || mail.messageId !== key) return null;
  const recipients = (Array.isArray(receipt!.recipients) ? receipt!.recipients : []).flatMap((one) => text(one) || []);
  if (recipients.length === 0) return null;
  const { from, subject } = mail.commonHeaders ?? {};
  const receivedAt = new Date(typeof mail.timestamp === 'string' ? mail.timestamp : NaN);
  return {
    providerMessageId: key,
    recipients,
    returnPath: text(mail.source)?.trim().replace(/^<(.*)>$/, '$1') ?? null,
    from: Array.isArray(from) && from.length === 1 ? text(from[0]) : null,
    subject: text(subject),
    receivedAt: Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt,
    // The verdicts are told here and nowhere else that is not the sender's to write.
    locator: { bucket, key, ...Object.fromEntries(VERDICTS.map((name) => [name, STATUS.get((receipt![`${name}Verdict`] as { status?: unknown } | null | undefined)?.status) ?? 'unknown'])) },
  };
}

// --- The operations ----------------------------------------------------------------------------------

/** As for events: the wait ends before the ten seconds of a call, and what is not stored in a minute comes again. */
const WAIT_SECONDS = 8;
const HIDDEN_SECONDS = 60;
const DELETE_LIMIT_MS = 10_000;

/** What was missing the last time the queue was read, for the check to say. */
export type MailMemory = { problem: Reason | null };

const missingPermission = (error: unknown, action: string): Reason => ({ code: 'receiving_permission', message: `The credential may not use ${deniedAction(awsError(error)) ?? action}, which receiving mail needs. Sending goes on.` });

export function sesReceiving(clients: SesClients, connectionId: string, own: Own | null, memory: MailMemory, account: string | null): ReceivingOperations {
  const { sqs, s3, region } = clients;

  /** The object of a notice, looked at again: what was stored may be of settings that have changed. */
  const objectOf = ({ locator: { bucket, key } }: ReceivedNotice) => {
    if (!own || bucket !== own.bucket || !key || !KEY.test(key)) throw new ReceivingFailure('denied', 'This message is not in the bucket of this connection. Set up receiving again.');
    return { Bucket: bucket, Key: key, ExpectedBucketOwner: own.accountId };
  };
  const failed = (error: unknown): never => {
    const aws = awsError(error);
    if (aws.name === 'NoSuchKey') throw new ReceivingFailure('gone', 'Amazon S3 does not have this message any more.');
    if (isBadCredential(aws)) throw new ReceivingFailure('denied', BAD_CREDENTIAL);
    if (isDenied(aws)) throw new ReceivingFailure('denied', missingPermission(error, 's3:GetObject and s3:DeleteObject').message);
    throw error;
  };
  const refuseRegion = () => {
    if (!receivesIn(region)) throw new ProviderRefusal(`Amazon SES does not receive mail in the region ${region}. Use a connection in one that does, such as eu-west-1 or us-east-1.`);
  };

  return {
    ...(own
      ? {
          pull: async (signal) => {
            const { Messages: messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl: own.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: WAIT_SECONDS, VisibilityTimeout: HIDDEN_SECONDS }), { abortSignal: signal }).catch((error: unknown) => {
              if (isDenied(awsError(error))) memory.problem = missingPermission(error, 'sqs:ReceiveMessage');
              throw error;
            });
            memory.problem = null;
            const read = messages.map(({ Body = '', ReceiptHandle }) => ({ ReceiptHandle, notice: readNotice(Body, own) }));
            // What is not ours stays, hidden for a minute at a time: it may be mail, and nobody else would have it. The queue lets it go after 14 days.
            const Entries = read.flatMap(({ ReceiptHandle, notice }, index) => (notice ? [{ Id: String(index), ReceiptHandle }] : []));
            return {
              notices: read.flatMap(({ notice }) => (notice && notice !== 'noise' ? [notice] : [])),
              done: async () => {
                if (Entries.length === 0) return;
                await sqs.send(new DeleteMessageBatchCommand({ QueueUrl: own.queueUrl, Entries }), { abortSignal: AbortSignal.timeout(DELETE_LIMIT_MS) }).catch((error: unknown) => {
                  if (isDenied(awsError(error))) memory.problem = missingPermission(error, 'sqs:DeleteMessage');
                  throw error;
                });
              },
            };
          },
        } satisfies Partial<ReceivingOperations>
      : {}),

    fetch: async (notice, signal) => {
      const object = objectOf(notice);
      const { Body, ContentLength } = await s3.send(new GetObjectCommand(object), { abortSignal: signal }).catch(failed);
      const body = Body as Readable;
      // The SDK stops listening to the signal once the answer has begun.
      addAbortSignal(signal, body);
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        if ((ContentLength ?? 0) > MAIL_BYTES_MAX) throw new ReceivingFailure('too_large', 'The message is larger than 40 MB.');
        for await (const chunk of body as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > MAIL_BYTES_MAX) throw new ReceivingFailure('too_large', 'The message is larger than 40 MB.');
          chunks.push(chunk);
        }
      } finally {
        body.destroy();
      }
      if (ContentLength !== undefined && size !== ContentLength) throw new Error('The answer of Amazon S3 was cut short.');
      const verdict = (name: string): Verdict => [...STATUS.values()].find((one) => one === notice.locator[name]) ?? 'unknown';
      return { original: Buffer.concat(chunks, size), verdicts: { spam: verdict('spam'), virus: verdict('virus'), spf: verdict('spf'), dkim: verdict('dkim'), dmarc: verdict('dmarc') } };
    },

    // S3 answers the same for one that is not there.
    forget: async (notice, signal) => void (await s3.send(new DeleteObjectCommand(objectOf(notice)), { abortSignal: signal }).catch(failed)),

    setUp: (domain, others) => {
      refuseRegion();
      return receivingSetUp(clients, connectionId, domain, others, own?.accountId ?? account);
    },
    mx: async () => {
      refuseRegion();
      return { host: `inbound-smtp.${region}.amazonaws.com`, priority: 10 };
    },
  };
}

// --- Setting it up -------------------------------------------------------------------------------------

const ruleOf = (connectionId: string, domain: string, bucket: unknown, topicArn: unknown) => ({
  Name: ruleName(connectionId, domain),
  Enabled: true,
  // Without it there is no verdict on spam and viruses.
  ScanEnabled: true,
  TlsPolicy: 'Optional' as const,
  Recipients: [domain],
  Actions: [{ S3Action: { BucketName: bucket, TopicArn: topicArn } }],
});
const CLOSED = { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true };
/** Only these rules, of this account, write to the bucket. */
const bucketPolicy = (objects: unknown, accountId: unknown, ruleArns: unknown) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 's3:PutObject', Resource: objects, Condition: { StringEquals: { 'AWS:SourceAccount': accountId, 'AWS:SourceArn': ruleArns } } }],
});

/** The same, but for what a template cannot know or do: which set of rules is active, and which rule is its last. */
function receivingTemplate(connectionId: string, domains: string[]): string {
  const name = mailName(connectionId);
  const bucket = { 'Fn::Sub': bucketName(connectionId, '${AWS::AccountId}') };
  const rules = domains.map((domain) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:ses:\${AWS::Region}:\${AWS::AccountId}:receipt-rule-set/\${RuleSet}:receipt-rule/${ruleName(connectionId, domain)}` }));
  const logical = (domain: string) => `Rule${sha256(domain).slice(0, 12)}`;
  return JSON.stringify(
    {
      AWSTemplateFormatVersion: '2010-09-09',
      Description: 'Inlet: receives the mail of these domains through Amazon SES, in a bucket and a queue that Inlet reads.',
      Parameters: {
        RuleSet: { Type: 'String', Description: 'The name of the receipt rule set that is active in this region.', AllowedPattern: '[A-Za-z0-9_.-]{1,64}' },
        LastRule: { Type: 'String', Default: '', Description: 'The name of the last rule of that set, after which those of Inlet go. Empty when it has none.' },
      },
      Conditions: { HasRules: { 'Fn::Not': [{ 'Fn::Equals': [ref('LastRule'), ''] }] } },
      Resources: {
        ...templateQueue(name, rules),
        Bucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {
            BucketName: bucket,
            PublicAccessBlockConfiguration: CLOSED,
            BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
            LifecycleConfiguration: { Rules: [{ Id: 'inlet-expire', Status: 'Enabled', ExpirationInDays: EXPIRE_DAYS }] },
          },
        },
        BucketPolicy: { Type: 'AWS::S3::BucketPolicy', Properties: { Bucket: ref('Bucket'), PolicyDocument: bucketPolicy({ 'Fn::Sub': '${Bucket.Arn}/*' }, ref('AWS::AccountId'), rules) } },
        ...Object.fromEntries(
          domains.map((domain, at) => [
            logical(domain),
            {
              Type: 'AWS::SES::ReceiptRule',
              // SES tries both when it takes the rule.
              DependsOn: ['TopicPolicy', 'BucketPolicy', 'Subscription'],
              Properties: { RuleSetName: ref('RuleSet'), After: at > 0 ? ref(logical(domains[at - 1]!)) : { 'Fn::If': ['HasRules', ref('LastRule'), ref('AWS::NoValue')] }, Rule: ruleOf(connectionId, domain, ref('Bucket'), ref('Topic')) },
            },
          ]),
        ),
      },
      Outputs: {
        MailQueueAddress: { Description: 'Enter it in Inlet as the address of the mail queue.', Value: ref('Queue') },
        MailBucket: { Description: 'Enter it in Inlet as the mail bucket.', Value: ref('Bucket') },
      },
    },
    null,
    2,
  );
}

const TEMPLATE_STEPS = [
  'In the SES console, in the region of this connection, open Email receiving and find the rule set that is active. The template cannot find it: note its name, and that of its last rule. Leave it active: only one is, and other mail may depend on it.',
  `Only if none is active, create a rule set there, such as ${RULE_SET}, and press Set as active. The template cannot do that either.`,
  'Open CloudFormation. Press Create stack, choose to upload a template file, and give it a file with what is below. If a stack for this connection is there already, update it instead. Enter the two names as RuleSet and LastRule.',
  'When the stack is complete, open its Outputs. There are two: MailQueueAddress and MailBucket.',
];

/** A policy that was just written is not seen at once by SES, which tries the bucket and the topic before it takes a rule. */
const POLICY_TRIES = 4;

function receivingSetUp(clients: SesClients, connectionId: string, domain: string, others: string[], accountId: string | null): ReceivingSetUp {
  const name = mailName(connectionId);
  // In an order that does not depend on which one is being added, so that the template of a stack changes little.
  const domains = [...new Set([domain, ...others])].sort();
  const rule = { kind: 'SES receipt rule', name: ruleName(connectionId, domain) };
  return {
    preview: () => ({
      resources: [{ kind: 'SNS topic', name }, { kind: 'SQS queue', name }, { kind: 'S3 bucket', name: bucketName(connectionId, accountId ?? '(your account number)') }, rule, { kind: 'SES receipt rule set, only if none is active', name: RULE_SET }],
      template: receivingTemplate(connectionId, domains),
      templateSteps: TEMPLATE_STEPS,
    }),
    run: async (abortSignal, made = () => undefined) => {
      const { rules: ses, s3, region } = clients;
      const options = { abortSignal };
      const resources: { kind: string; name: string }[] = [];
      const note = (one: { kind: string; name: string }) => {
        resources.push(one);
        made(one);
      };
      const active = async () => {
        const { Metadata, Rules = [] } = await ses.send(new DescribeActiveReceiptRuleSetCommand({}), options);
        return Metadata?.Name ? { name: Metadata.Name, rules: Rules } : null;
      };
      try {
        const there = await active();
        const set = there?.name ?? RULE_SET;
        const arns = (of: { partition: string; accountId: string }) => domains.map((one) => `arn:${of.partition}:ses:${region}:${of.accountId}:receipt-rule-set/${set}:receipt-rule/${ruleName(connectionId, one)}`);
        const { topicArn, queueUrl, partition, accountId: owner } = await makeQueue(clients, name, arns, options, note);

        const bucket = bucketName(connectionId, owner);
        await s3.send(new CreateBucketCommand({ Bucket: bucket, ...(region === 'us-east-1' ? {} : { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }) }), options).catch((error: unknown) => {
          // Ours already. One that somebody else has under this name is `BucketAlreadyExists`, and is not touched.
          if ((error as Error).name !== 'BucketAlreadyOwnedByYou') throw error;
        });
        note({ kind: 'S3 bucket', name: bucket });
        // S3 encrypts every new bucket with its own keys.
        const ours = { Bucket: bucket, ExpectedBucketOwner: owner };
        await s3.send(new PutPublicAccessBlockCommand({ ...ours, PublicAccessBlockConfiguration: CLOSED }), options);
        await s3.send(new PutBucketLifecycleConfigurationCommand({ ...ours, LifecycleConfiguration: { Rules: [{ ID: 'inlet-expire', Status: 'Enabled', Filter: { Prefix: '' }, Expiration: { Days: EXPIRE_DAYS } }] } }), options);
        await s3.send(new PutBucketPolicyCommand({ ...ours, Policy: JSON.stringify(bucketPolicy(`arn:${partition}:s3:::${bucket}/*`, owner, arns({ partition, accountId: owner }))) }), options);

        if (!there && (await created(ses.send(new CreateReceiptRuleSetCommand({ RuleSetName: set }), options)))) note({ kind: 'SES receipt rule set', name: set });
        const write = async () => {
          const Rule: ReceiptRule = ruleOf(connectionId, domain, bucket, topicArn) as ReceiptRule;
          const known = there?.rules.some((one) => one.Name === rule.name);
          const After = there?.rules.at(-1)?.Name;
          if (known || !(await created(ses.send(new CreateReceiptRuleCommand({ RuleSetName: set, Rule, ...(After ? { After } : {}) }), options)))) await ses.send(new UpdateReceiptRuleCommand({ RuleSetName: set, Rule }), options);
        };
        for (let tries = 1; ; tries += 1) {
          try {
            await write();
            break;
          } catch (error) {
            if (tries >= POLICY_TRIES || !/^Invalid(S3Configuration|SnsTopic)/.test((error as Error).name)) throw error;
            await sleep(500, undefined, { signal: abortSignal });
          }
        }
        note(rule);
        if (!there) {
          // Asked again: activating a set puts out the one that is active, and somebody may have activated one since.
          const since = await active();
          if (since && since.name !== set) throw new ProviderRefusal(`The receipt rule set ${since.name} was activated in the meantime. Set up receiving again, and Inlet adds its rule there.`);
          if (!since) await ses.send(new SetActiveReceiptRuleSetCommand({ RuleSetName: set }), options);
        }
        return { settings: { mailQueueUrl: queueUrl, mailBucket: bucket }, resources };
      } catch (error) {
        if (error instanceof ProviderRefusal) throw error;
        return refusal(error);
      }
    },
  };
}

// --- The check --------------------------------------------------------------------------------------------

/** A name no message of SES has. */
const NOTHING = 'inlet-check';

/** What stands in the way of receiving, for a connection that was set up for it. It never throws, and says nothing where AWS did not answer. */
export async function receivingReasons({ sqs, s3, rules }: SesClients, own: Own | null, settings: Record<string, unknown>, memory: MailMemory, abortSignal: AbortSignal): Promise<Reason[]> {
  if (!own) return settings.mailQueueUrl || settings.mailBucket ? [{ code: 'receiving_settings', message: 'The mail queue and the mail bucket are not both those Inlet set up for this connection in this region, so no mail is read. Set up receiving again.' }] : [];
  const options = { abortSignal };
  const object = { Bucket: own.bucket, Key: NOTHING, ExpectedBucketOwner: own.accountId };
  const ask = (work: Promise<unknown>, action: string, missing: Reason | null): Promise<Reason | null> =>
    work.then(
      () => null,
      (error: unknown) => {
        const aws = awsError(error);
        return isDenied(aws) ? missingPermission(error, action) : aws.name !== 'NoSuchKey' && isMissing(aws) ? missing : null;
      },
    );
  const noBucket = { code: 'mail_bucket_missing', message: `The bucket ${own.bucket} does not exist any more, so no mail arrives. Set up receiving again.` };
  const noRule = { code: 'receipt_rule_missing', message: 'The receipt rule set that is active in SES has no rule that brings mail to Inlet, so none arrives. Set up receiving again.' };
  let found: Reason | null = null;
  const reasons = await Promise.all([
    ask(sqs.send(new GetQueueAttributesCommand({ QueueUrl: own.queueUrl, AttributeNames: ['QueueArn'] }), options), 'sqs:GetQueueAttributes', { code: 'mail_queue_missing', message: 'The mail queue of this connection does not exist any more, so no mail arrives. Set up receiving again.' }),
    ask(s3.send(new ListObjectsV2Command({ Bucket: own.bucket, MaxKeys: 1, ExpectedBucketOwner: own.accountId }), options), 's3:ListBucket', noBucket),
    ask(s3.send(new GetObjectCommand(object), options).then(({ Body }) => (Body as Readable | undefined)?.destroy()), 's3:GetObject', noBucket),
    ask(s3.send(new DeleteObjectCommand(object), options), 's3:DeleteObject', noBucket),
    ask(
      rules.send(new DescribeActiveReceiptRuleSetCommand({}), options).then(({ Rules = [] }) => {
        if (!Rules.some(({ Enabled, Actions }) => Enabled && Actions?.some(({ S3Action }) => S3Action?.BucketName === own.bucket))) found = noRule;
      }),
      'ses:DescribeActiveReceiptRuleSet',
      null,
    ),
  ]);
  const all = [...reasons, found, memory.problem].filter((one): one is Reason => one !== null);
  return all.filter(({ message }, at) => all.findIndex((other) => other.message === message) === at);
}
