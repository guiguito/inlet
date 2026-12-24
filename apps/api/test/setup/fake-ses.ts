import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { cutShort } from './fake-resend.js';

/**
 * A local stand-in for the SES v2, SQS and SNS APIs, in the three protocols they speak, for the real AWS SDK. Its
 * answers and refusals are those AWS gave on December 24, 2026, with addresses and account numbers replaced.
 */

export const ACCOUNT = '123456789012';
export const REGION = 'eu-west-1';
/** Real payloads (test/fixtures), by the simulator address that caused them. */
export const SES_EVENTS = JSON.parse(readFileSync(new URL('../fixtures/ses-events.json', import.meta.url), 'utf8')) as Record<'send' | 'delivery' | 'bounce' | 'suppressionlist' | 'ooto' | 'complaint', any>;

type Answer = { status: number; name?: string; message?: string; body?: unknown };
export type Sent = { FromEmailAddress: string; Destination: { ToAddresses: string[] }; Content: { Simple: any }; EmailTags: { Name: string; Value: string }[]; ConfigurationSetName?: string; ConfigurationOverrides?: unknown; ReplyToAddresses?: string[] };

export const refuses = (status: number, name: string, message: string): Answer => ({ status, name, message });
export const denies = (action: string, resource = '*'): Answer => refuses(403, 'AccessDeniedException', `User: arn:aws:iam::${ACCOUNT}:user/inlet is not authorized to perform: ${action} on resource: ${resource} because no identity-based policy allows the ${action} action`);

export class FakeSes {
  account: Record<string, unknown> = { EnforcementStatus: 'HEALTHY', ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 50_000, MaxSendRate: 14, SentLast24Hours: 120 } };
  sets = new Map<string, Record<string, unknown>>();
  destinations = new Map<string, Record<string, any>>();
  topics = new Map<string, { policy: any; queues: Set<string> }>();
  queues = new Map<string, { attributes: Record<string, string>; messages: { id: string; body: string; hiddenUntil: number; receipts: number }[] }>();
  identities = new Map<string, Record<string, any>>([['mail.example.com', { IdentityType: 'DOMAIN', VerifiedForSendingStatus: true, VerificationStatus: 'SUCCESS', DkimAttributes: { SigningEnabled: true, Status: 'SUCCESS', Tokens: ['aaa', 'bbb', 'ccc'], SigningHostedZone: 'dkim.eu-west-1.amazonses.com', SigningAttributesOrigin: 'AWS_SES' } }]]);
  suppressed: { EmailAddress: string; Reason: string; LastUpdateTime: number }[] = [];
  /** Actions the credential may not use. */
  denied = new Set<string>();
  /** Decides the answer to a send; undefined accepts it. `cut` closes the connection, `silence` never answers. */
  onSend: (sent: Sent) => Answer | 'cut' | 'silence' | undefined = () => undefined;
  /** Writes every answer itself, as something between Inlet and AWS would. */
  instead: ((response: ServerResponse) => void) | null = null;
  /** How long a send takes. */
  slowMs = 0;
  /** Requests read whole. */
  received = 0;
  /** Decides before anything else, for any action. */
  onAny: (action: string) => Answer | undefined = () => undefined;
  sent: Sent[] = [];
  /** Calls to SendEmail that are messages, and not the question a check asks. */
  sends = 0;
  calls: string[] = [];
  /** Entries of a batch that SQS could not delete, once. */
  failDeleting = 0;
  endpoint = '';
  private server!: http.Server;

  async open(port = 0): Promise<this> {
    this.server = http.createServer((request, response) => void this.serve(request, response).catch(cutShort));
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  queueUrl = (name: string) => `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/${name}`;
  arn = (service: string, name: string) => `arn:aws:${service}:${REGION}:${ACCOUNT}:${name}`;
  /** What "Set up events" makes. */
  withEvents(name: string): this {
    this.sets.set(name, { ConfigurationSetName: name, SendingOptions: { SendingEnabled: true } });
    this.destinations.set(name, { Name: 'inlet', Enabled: true, MatchingEventTypes: ['BOUNCE', 'COMPLAINT', 'DELIVERY', 'DELIVERY_DELAY', 'REJECT', 'RENDERING_FAILURE', 'SEND'], SnsDestination: { TopicArn: this.arn('sns', name) } });
    this.topics.set(this.arn('sns', name), { policy: null, queues: new Set([this.arn('sqs', name)]) });
    this.queues.set(name, { attributes: {}, messages: [] });
    return this;
  }
  /** As SNS puts it in the queue: wrapped, or raw when the subscription says so. */
  put(queue: string, event: unknown, { raw = false } = {}): void {
    const text = typeof event === 'string' ? event : JSON.stringify(event);
    const body = raw ? text : JSON.stringify({ Type: 'Notification', MessageId: randomUUID(), TopicArn: this.arn('sns', queue), Subject: 'Amazon SES Email Event Notification', Message: text, Timestamp: new Date().toISOString() });
    this.queues.get(queue)!.messages.push({ id: randomUUID(), body, hiddenUntil: 0, receipts: 0 });
  }
  /** What is in the queue is given again at once. */
  reveal(): void {
    for (const queue of this.queues.values()) for (const message of queue.messages) message.hiddenUntil = 0;
  }
  eventFor(event: any, reference: string, more: object = {}): any {
    const copy = structuredClone(event);
    copy.mail.tags['inlet-message'] = [reference];
    return { ...copy, ...more };
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    this.received += 1;
    if (this.instead) return this.instead(response);
    if (this.slowMs > 0) await new Promise((resolve) => setTimeout(resolve, this.slowMs));
    const target = request.headers['x-amz-target'];
    const reply = (status: number, type: string, body: string, headers: Record<string, string> = {}) => response.writeHead(status, { 'content-type': type, ...headers }).end(body);
    if (typeof target === 'string') {
      const action = target.split('.')[1]!;
      const answer = this.refused(`sqs:${action === 'DeleteMessageBatch' ? 'DeleteMessage' : action}`) ?? this.sqs(action, JSON.parse(text));
      return void reply(answer.status, 'application/x-amz-json-1.0', JSON.stringify(answer.name ? { __type: `com.amazonaws.sqs#${answer.name}`, message: answer.message } : (answer.body ?? {})));
    }
    if (String(request.headers['content-type']).includes('x-www-form-urlencoded')) {
      const form = new URLSearchParams(text);
      const action = form.get('Action')!;
      const answer = this.refused(`SNS:${action}`) ?? this.sns(action, form);
      if (answer.name) return void reply(answer.status, 'text/xml', `<ErrorResponse><Error><Type>Sender</Type><Code>${answer.name}</Code><Message>${answer.message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`);
      return void reply(200, 'text/xml', `<${action}Response><${action}Result>${String(answer.body ?? '')}</${action}Result><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></${action}Response>`);
    }
    const answer = this.ses(request.method!, new URL(request.url!, 'http://x'), text === '' ? {} : JSON.parse(text));
    if (answer === 'silence') return;
    if (answer === 'cut') return void request.socket.destroy();
    reply(answer.status, 'application/json', JSON.stringify(answer.name ? { message: answer.message } : (answer.body ?? {})), answer.name ? { 'x-amzn-errortype': answer.name } : {});
  }

  private refused(action: string): Answer | undefined {
    this.calls.push(action);
    const any = this.onAny(action);
    if (any) return any;
    if (![...this.denied].some((one) => one.toLowerCase() === action.toLowerCase())) return undefined;
    return { ...denies(action), ...(action.startsWith('SNS') ? { name: 'AuthorizationError' } : action.startsWith('sqs') ? { name: 'AccessDenied' } : {}) };
  }

  private ses(method: string, url: URL, body: any): Answer | 'cut' | 'silence' {
    const [, , , kind, first, second] = url.pathname.split('/').map(decodeURIComponent);
    const does = (action: string, work: () => Answer | 'cut' | 'silence') => this.refused(`ses:${action}`) ?? work();
    if (kind === 'account') return does('GetAccount', () => ({ status: 200, body: this.account }));
    if (kind === 'outbound-emails') {
      const sent = body as Sent;
      if (/@inlet-check\.invalid/.test(sent.FromEmailAddress)) {
        const refusal = this.refused('ses:SendEmail') ?? (sent.ConfigurationOverrides ? this.refused('ses:ApplyTrackingConfigurationOverrides') : undefined);
        return refusal ?? refuses(400, 'MessageRejected', `Email address is not verified. The following identities failed the check in region EU-WEST-1: ${sent.FromEmailAddress}`);
      }
      this.sends += 1;
      const refusal = this.refused('ses:SendEmail') ?? (sent.ConfigurationOverrides ? this.refused('ses:ApplyTrackingConfigurationOverrides') : undefined) ?? this.onSend(sent);
      if (refusal) return refusal;
      this.sent.push(sent);
      const MessageId = `0113-${randomUUID()}-000000`;
      const set = sent.ConfigurationSetName;
      if (set && this.queues.has(set)) {
        const event = this.eventFor(SES_EVENTS.delivery, sent.EmailTags[0]!.Value);
        Object.assign(event.mail, { messageId: MessageId, destination: [sent.Destination.ToAddresses[0]!.replace(/^.*<|>$/g, '')] });
        event.mail.tags['ses:configuration-set'] = [set];
        this.put(set, event);
      }
      return { status: 200, body: { MessageId } };
    }
    if (kind === 'configuration-sets') {
      const missing = first !== undefined && !this.sets.has(first) ? refuses(404, 'NotFoundException', `Configuration set <${first}> does not exist.`) : null;
      if (!first) {
        return does('CreateConfigurationSet', () => {
          const name = body.ConfigurationSetName as string;
          if (this.sets.has(name)) return refuses(400, 'AlreadyExistsException', `Configuration set <${name}> already exists.`);
          this.sets.set(name, { ConfigurationSetName: name, SendingOptions: { SendingEnabled: true } });
          return { status: 200 };
        });
      }
      if (second === undefined) return does('GetConfigurationSet', () => missing ?? { status: 200, body: this.sets.get(first) });
      if (method === 'GET') return does('GetConfigurationSetEventDestinations', () => missing ?? { status: 200, body: { EventDestinations: this.destinations.has(first) ? [this.destinations.get(first)] : [] } });
      return does(method === 'POST' ? 'CreateConfigurationSetEventDestination' : 'UpdateConfigurationSetEventDestination', () => {
        if (missing) return missing;
        if (method === 'POST' && this.destinations.has(first)) return refuses(400, 'AlreadyExistsException', 'An event destination with name <inlet> already exists.');
        this.destinations.set(first, { Name: 'inlet', ...body.EventDestination });
        // SES tries the topic.
        for (const queue of this.topics.get(body.EventDestination.SnsDestination.TopicArn)?.queues ?? []) this.put(queue.split(':').at(-1)!, 'Successfully validated SNS topic for Amazon SES event publishing.');
        return { status: 200 };
      });
    }
    if (kind === 'list-identities') {
      return does('ListEmailIdentities', () => {
        const all = [...this.identities].map(([IdentityName, one]) => ({ IdentityName, IdentityType: one.IdentityType, SendingEnabled: one.VerifiedForSendingStatus, VerificationStatus: one.VerificationStatus }));
        const at = Number(body.NextToken ?? 0);
        return { status: 200, body: { EmailIdentities: all.slice(at, at + 2), ...(at + 2 < all.length ? { NextToken: String(at + 2) } : {}) } };
      });
    }
    if (kind === 'identities') {
      const missing = first !== undefined && !this.identities.has(first) ? refuses(404, 'NotFoundException', `Email identity <${first}> does not exist.`) : null;
      if (!first) {
        return does('CreateEmailIdentity', () => {
          const name = body.EmailIdentity as string;
          if (this.identities.has(name)) return refuses(400, 'AlreadyExistsException', `Email identity <${name}> already exists.`);
          const made = { IdentityType: 'DOMAIN', VerifiedForSendingStatus: false, DkimAttributes: { SigningEnabled: true, Status: 'NOT_STARTED', Tokens: ['t1', 't2', 't3'], SigningHostedZone: 'abc.dkim.amazonses.com', SigningAttributesOrigin: 'AWS_SES' } };
          this.identities.set(name, { ...made, VerificationStatus: 'PENDING' });
          return { status: 200, body: made };
        });
      }
      if (second === 'mail-from') {
        return does('PutEmailIdentityMailFromAttributes', () => {
          if (missing) return missing;
          const { MailFromDomain, BehaviorOnMxFailure } = body;
          if (MailFromDomain && !MailFromDomain.endsWith(`.${first}`)) return refuses(400, 'BadRequestException', `Provided MAIL-FROM domain <${MailFromDomain}> is not subdomain of the domain of the identity <${first}>.`);
          this.identities.get(first)!.MailFromAttributes = MailFromDomain ? { MailFromDomain, MailFromDomainStatus: 'PENDING', BehaviorOnMxFailure } : undefined;
          return { status: 200 };
        });
      }
      return does('GetEmailIdentity', () => missing ?? { status: 200, body: this.identities.get(first) });
    }
    // /v2/email/suppression/addresses[/address]
    const address = second;
    if (address === undefined) {
      return does('ListSuppressedDestinations', () => {
        const at = Number(url.searchParams.get('NextToken') ?? 0);
        const from = Date.parse(url.searchParams.get('StartDate') ?? '') / 1_000 || 0;
        const entered = this.suppressed.filter((one) => one.LastUpdateTime >= from);
        return { status: 200, body: { SuppressedDestinationSummaries: entered.slice(at, at + 2), ...(at + 2 < entered.length ? { NextToken: String(at + 2) } : {}) } };
      });
    }
    const entry = this.suppressed.find((one) => one.EmailAddress === address);
    return does(method === 'DELETE' ? 'DeleteSuppressedDestination' : 'GetSuppressedDestination', () => {
      if (!entry) return refuses(404, 'NotFoundException', `Email address ${address} does not exist on your suppression list.`);
      if (method === 'DELETE') this.suppressed = this.suppressed.filter((one) => one !== entry);
      return { status: 200, body: { SuppressedDestination: entry } };
    });
  }

  private sqs(action: string, body: any): Answer {
    if (action === 'CreateQueue') {
      const known = this.queues.get(body.QueueName);
      const different = known && Object.entries(body.Attributes ?? {}).find(([name, value]) => known.attributes[name] !== value);
      if (different) return refuses(400, 'QueueNameExists', `A queue already exists with the same name and a different value for attribute ${different[0]}`);
      if (!known) this.queues.set(body.QueueName, { attributes: body.Attributes ?? {}, messages: [] });
      return { status: 200, body: { QueueUrl: this.queueUrl(body.QueueName) } };
    }
    const name = body.QueueName ?? body.QueueUrl.split('/').at(-1);
    const queue = this.queues.get(name);
    if (!queue) return refuses(400, 'QueueDoesNotExist', 'The specified queue does not exist.');
    if (action === 'GetQueueUrl') return { status: 200, body: { QueueUrl: this.queueUrl(name) } };
    if (action === 'SetQueueAttributes') return Object.assign(queue.attributes, body.Attributes), { status: 200 };
    if (action === 'GetQueueAttributes') return { status: 200, body: { Attributes: { QueueArn: this.arn('sqs', name) } } };
    if (action === 'ReceiveMessage') {
      const taken = queue.messages.filter(({ hiddenUntil }) => hiddenUntil <= Date.now()).slice(0, body.MaxNumberOfMessages);
      for (const message of taken) Object.assign(message, { hiddenUntil: Date.now() + body.VisibilityTimeout * 1000, receipts: message.receipts + 1 });
      return { status: 200, body: taken.length === 0 ? {} : { Messages: taken.map((message) => ({ MessageId: message.id, ReceiptHandle: message.id, Body: message.body, MD5OfBody: createHash('md5').update(message.body).digest('hex') })) } };
    }
    const failed = body.Entries.splice(0, this.failDeleting) as { Id: string }[];
    this.failDeleting = 0;
    const gone = new Set(body.Entries.map((entry: { ReceiptHandle: string }) => entry.ReceiptHandle));
    queue.messages = queue.messages.filter(({ id }) => !gone.has(id));
    return { status: 200, body: { Successful: body.Entries.map(({ Id }: { Id: string }) => ({ Id })), Failed: failed.map(({ Id }) => ({ Id, SenderFault: false, Code: 'InternalError' })) } };
  }

  private sns(action: string, form: URLSearchParams): Answer {
    const arn = form.get('TopicArn') ?? this.arn('sns', form.get('Name') ?? '');
    if (action === 'CreateTopic') {
      if (!this.topics.has(arn)) this.topics.set(arn, { policy: null, queues: new Set() });
      return { status: 200, body: `<TopicArn>${arn}</TopicArn>` };
    }
    const topic = this.topics.get(arn);
    if (!topic) return refuses(404, 'NotFound', 'Topic does not exist');
    if (action === 'SetTopicAttributes') topic.policy = JSON.parse(form.get('AttributeValue')!);
    if (action === 'Subscribe') return topic.queues.add(form.get('Endpoint')!), { status: 200, body: `<SubscriptionArn>${arn}:1</SubscriptionArn>` };
    if (action === 'ListSubscriptionsByTopic') return { status: 200, body: `<Subscriptions>${[...topic.queues].map((queue) => `<member><SubscriptionArn>${arn}:1</SubscriptionArn><Owner>${ACCOUNT}</Owner><Protocol>sqs</Protocol><Endpoint>${queue}</Endpoint><TopicArn>${arn}</TopicArn></member>`).join('')}</Subscriptions>` };
    return { status: 200 };
  }
}
