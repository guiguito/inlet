import { createHmac, randomUUID } from 'node:crypto';
import https from 'node:https';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as connectTo, type AddressInfo, type LookupFunction } from 'node:net';

/**
 * Resend's HTTP API, as its documentation of December 2026 describes it: the routes the adapter calls, its
 * errors by name, keys that are remembered with their body, batches refused whole, and what a key may do.
 */

export const FULL_KEY = 're_full_0123456789abcdef';
export const SENDING_KEY = 're_sending_0123456789abcdef';

export type Sent = { id: string; reference: string | null; body: Record<string, unknown> };
type Reply = { status: number; body?: unknown; /** In place of JSON. */ html?: string | Buffer; headers?: Record<string, string> };
type Request = { method: string; path: string; key: string | null; auth: string; body: unknown; headers: IncomingMessage['headers'] };
type Item = Record<string, unknown> & { id: string };

export const failure = (status: number, name: string, message: string, headers: Record<string, string> = {}): Reply => ({ status, body: { statusCode: status, name, message }, headers });

/** A proxy that answers in Resend's place. */
export const proxyPage = (status: number): Reply => ({ status, html: `<html><title>${status}</title></html>`, headers: { 'content-type': 'text/html' } });

/** A server that was killed in the middle of a request: what came of it is nothing. */
export const cutShort = (error: unknown): void => {
  if ((error as { code?: string }).code !== 'ECONNRESET') throw error;
};

/** The published scheme: `id.timestamp.body` under the bytes after `whsec_`. */
export function signPost(secret: string, id: string, payload: string, at = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(at / 1000));
  const signature = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${timestamp}.${payload}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` };
}

export class FakeResend {
  origin = '';
  /** Every request, in order. */
  requests: Request[] = [];
  /** Every message it took, once each. */
  sent: Sent[] = [];
  /** Answers in place of the API. Null: the API answers. `hang` never does. */
  instead: ((request: Request) => Reply | 'hang' | null) | null = null;
  /** After the messages were taken: the answer is lost. */
  loseAnswer = false;
  /** Milliseconds a send takes. */
  slow = 0;
  usage: Record<string, string> = {};
  domains: Item[] = [];
  webhooks: Item[] = [];
  events: Item[] = [];
  emails: Item[] = [];
  suppressions: Item[] = [];
  /** Mail that arrived, with its original: what `receivedMail` makes. */
  received: Item[] = [];
  /** Of those, the IDs that came while the quota was used up. */
  aboveQuota = new Set<string>();
  /** The most a page of a list holds. */
  pageMost = 100;
  /** The addresses of originals given so far. Each is good until `expire`. */
  private signatures = 0;
  private expired = 0;
  expire = (): void => void (this.expired = this.signatures);
  private readonly keys = new Map<string, { body: string; reply: Reply | null }>();
  private server: Server | null = null;

  async start(port = 0): Promise<this> {
    this.server = createServer((request, response) => void this.handle(request, response).catch(cutShort));
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  sends = (): Request[] => this.requests.filter(({ method, path }) => method === 'POST' && path.startsWith('/emails'));

  private async handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const key = incoming.headers['idempotency-key'];
    const request: Request = { method: incoming.method!, path: incoming.url!, key: typeof key === 'string' ? key : null, auth: incoming.headers.authorization ?? '', body: text === '' ? null : JSON.parse(text), headers: incoming.headers };
    this.requests.push(request);
    const instead = this.instead?.(request) ?? null;
    if (instead === 'hang') return;
    const reply = instead ?? (await this.answer(request, text));
    if (reply === 'lost') return void response.destroy();
    response.writeHead(reply.status, { 'content-type': 'application/json', 'ratelimit-limit': '10', 'ratelimit-remaining': '9', 'ratelimit-reset': '1', ...reply.headers });
    response.end(reply.html ?? (reply.body === undefined ? '' : JSON.stringify(reply.body)));
  }

  /** Where the originals are: another host, on https, that `throughFake` leads back here. */
  private original(url: URL): Reply {
    const mail = this.received.find(({ id }) => id === url.pathname.split('/').at(-1));
    if (Number(url.searchParams.get('Signature')) <= this.expired) return { status: 403, html: '<Error><Code>AccessDenied</Code></Error>' };
    return mail ? { status: 200, html: mail.original as Buffer, headers: { 'content-type': 'binary/octet-stream' } } : { status: 404, html: 'NoSuchKey' };
  }

  private async answer(request: Request, text: string): Promise<Reply | 'lost'> {
    const { method, auth, headers } = request;
    const url = new URL(request.path, this.origin);
    if (headers.host === DOWNLOADS) return this.original(url);
    const sends = method === 'POST' && (url.pathname === '/emails' || url.pathname === '/emails/batch');
    if (!headers['user-agent']) return failure(403, 'validation_error', 'error code: 1010');
    if (auth !== `Bearer ${FULL_KEY}` && auth !== `Bearer ${SENDING_KEY}`) return failure(sends ? 401 : 400, 'validation_error', 'API key is invalid');
    if (sends) return this.send(request, url.pathname, text);
    if (auth === `Bearer ${SENDING_KEY}`) return failure(401, 'restricted_api_key', 'This API key is restricted to only send emails');
    return this.manage(request, url);
  }

  private async send(request: Request, path: string, text: string): Promise<Reply | 'lost'> {
    if (request.key !== null) {
      const known = this.keys.get(request.key);
      if (known && known.body !== path + text) return failure(409, 'invalid_idempotent_request', 'This idempotency key has been used with this HTTP method and endpoint within the last 24 hours, but the request body was modified and doesn’t match the original request.');
      if (known) return known.reply ?? failure(409, 'concurrent_idempotent_requests', 'There is another request in progress with the same idempotency key.');
      this.keys.set(request.key, { body: path + text, reply: null });
    }
    if (this.slow > 0) await new Promise((resolve) => setTimeout(resolve, this.slow));
    const messages = (path === '/emails' ? [request.body] : request.body) as Record<string, unknown>[];
    const bad = messages.find(({ to }) => /invalid/.test(String(to)));
    let reply: Reply;
    if (bad) reply = failure(422, 'validation_error', 'Invalid `to` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.');
    else if (path === '/emails/batch' && (messages.length > 100 || messages.some(({ attachments }) => attachments !== undefined))) reply = failure(422, 'validation_error', 'The batch is not valid.');
    else {
      const taken = messages.map((body): Sent => ({ id: randomUUID(), reference: (body.tags as { name: string; value: string }[] | undefined)?.find(({ name }) => name === 'inlet_message')?.value ?? null, body }));
      this.sent.push(...taken);
      const ids = taken.map(({ id }) => ({ id }));
      reply = { status: 200, body: path === '/emails' ? ids[0] : { data: ids }, headers: this.usage };
    }
    // A refusal is not remembered: nothing was sent under the key.
    if (request.key !== null) {
      if (reply.status === 200) this.keys.get(request.key)!.reply = reply;
      else this.keys.delete(request.key);
    }
    return this.loseAnswer ? 'lost' : reply;
  }

  private page(items: Item[], url: URL): Reply {
    const limit = Math.min(this.pageMost, Number(url.searchParams.get('limit') ?? 20));
    const after = url.searchParams.get('after');
    const from = after === null ? 0 : items.findIndex(({ id }) => id === after) + 1;
    return { status: 200, body: { object: 'list', has_more: from + limit < items.length, data: items.slice(from, from + limit) } };
  }

  private receivedMail(url: URL, id: string | undefined): Reply {
    if (id === undefined) {
      const since = Date.parse(url.searchParams.get('start_date') ?? '1970-01-01');
      return this.page(this.received.filter(({ created_at }) => Date.parse(String(created_at)) >= since).map(({ original, authentication, received_for, ...rest }) => rest as Item), url);
    }
    const mail = this.received.find((one) => one.id === id);
    if (!mail) return failure(404, 'not_found', 'Email not found');
    if (this.aboveQuota.has(id)) return failure(403, 'email_above_quota', "You can't retrieve this email's content because it was above quota when received.");
    const { original, ...rest } = mail;
    return { status: 200, body: { object: 'email', html: null, text: 'Hello', headers: {}, ...rest, raw: { download_url: `https://${DOWNLOADS}/receiving/raw/${id}?Signature=${(this.signatures += 1)}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() } } };
  }

  private manage({ method, body }: Request, url: URL): Reply {
    const [area, id, inner, innerId] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (area === 'emails' && id === 'receiving') return this.receivedMail(url, inner);
    const lists: Record<string, Item[]> = { domains: this.domains, webhooks: this.webhooks, suppressions: this.suppressions, emails: this.emails };
    const items = lists[area!];
    if (!items) return failure(404, 'not_found', 'The requested endpoint does not exist.');
    const fields = (body ?? {}) as Record<string, unknown>;
    if (id === undefined) {
      if (method === 'GET') return this.page(area === 'domains' ? items.map(({ records, ...rest }) => rest as Item) : area === 'webhooks' ? items.map(({ signing_secret, ...rest }) => rest as Item) : items.map(({ bounce, tags, ...rest }) => rest as Item), url);
      const made: Item = area === 'domains'
        ? { id: randomUUID(), status: 'not_started', region: 'us-east-1', capabilities: { sending: 'enabled', receiving: 'disabled' }, records: recordsOf(String(fields.name), 'not_started'), ...fields }
        : { id: randomUUID(), status: 'enabled', signing_secret: `whsec_${Buffer.from(randomUUID()).toString('base64')}`, ...fields };
      if (items.some(({ name }) => name !== undefined && name === made.name)) return failure(403, 'validation_error', `The \`${String(made.name)}\` domain has been registered already.`);
      items.push(made);
      return { status: 201, body: made };
    }
    const at = items.findIndex((one) => one.id === id || one.email === id);
    if (at === -1) return failure(404, 'not_found', 'Not found');
    const item = items[at]!;
    if (inner === 'verify') {
      Object.assign(item, { status: 'pending' });
      return { status: 200, body: { object: 'domain', id: item.id } };
    }
    if (inner === 'events') {
      if (innerId === undefined) return this.page(this.events.map(({ payload, ...rest }) => rest as Item), url);
      const event = this.events.find((one) => one.id === innerId);
      return event ? { status: 200, body: { object: 'webhook_event', ...event } } : failure(404, 'not_found', 'Not found');
    }
    if (method === 'DELETE') items.splice(at, 1);
    if (method === 'PATCH') {
      const capabilities = { ...(item.capabilities as object), ...(fields.capabilities as object) } as { sending?: string; receiving?: string };
      if (fields.capabilities && capabilities.sending === 'disabled' && capabilities.receiving === 'disabled') return failure(422, 'validation_error', 'At least one capability must be enabled.');
      const records = (item.records as { record: string }[] | undefined)?.filter(({ record }) => record !== 'Receiving MX');
      Object.assign(item, fields, fields.capabilities ? { capabilities, records: capabilities.receiving === 'enabled' ? [...records!, receivingRecord(String(item.name))] : records } : {});
    }
    return { status: 200, body: method === 'GET' ? item : { id: item.id, ...(method === 'DELETE' ? { deleted: true } : {}) } };
  }
}

export const DOWNLOADS = 'd1234.cloudfront.example';
/** Leads what goes to `DOWNLOADS` to this server, after the name is resolved as it would be. */
export const throughFake = (fake: Pick<FakeResend, 'origin'>): https.Agent =>
  Object.assign(new https.Agent(), {
    createConnection: ({ host, lookup }: { host: string; lookup: LookupFunction }, done: (error: Error | null, socket?: unknown) => void) =>
      void lookup(host, { all: true }, (error) => (error ? done(error) : done(null, connectTo(Number(new URL(fake.origin).port), '127.0.0.1')))),
  });
/** A name that resolves to these addresses. */
export const resolvesTo = (...addresses: string[]): LookupFunction => (_host, _options, done) => done(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

/** One message that arrived, as `GET /emails/receiving/{id}` answers it. */
export const mailOf = (id: string, more: Record<string, unknown> = {}): Item => ({
  id, from: 'ada@example.org', to: ['help@in.example.com'], cc: [], bcc: [], received_for: [], reply_to: [], subject: 'The window', message_id: `<${id}@example.org>`, created_at: '2026-11-22T23:41:11.894Z',
  authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' }, attachments: [], original: Buffer.from('From: ada@example.org\r\n\r\nHello'), ...more,
});
/** What Resend posts of it. */
export const receivedEvent = ({ id, original, authentication, reply_to, ...data }: Item): Record<string, unknown> => ({ type: 'email.received', created_at: '2026-11-22T23:41:12.126Z', data: { email_id: id, ...data } });

/** As the page of the event `domain.updated` shows it. */
export const receivingRecord = (name: string, status = 'pending'): Record<string, unknown> & { record: string } => ({ record: 'Receiving MX', name, type: 'MX', ttl: 'Auto', status, value: 'inbound-smtp.us-east-1.amazonaws.com', priority: 10 });

/** As `GET /domains/{id}` answers them, relative to the registrable domain. */
export const recordsOf = (name: string, status: string): Record<string, unknown>[] => {
  const sub = name.split('.').slice(0, -2).map((label) => `.${label}`).join('');
  return [
    { record: 'DKIM', name: `resend._domainkey${sub}`, type: 'TXT', ttl: 'Auto', status, value: 'p=MIGfMA0G' },
    { record: 'SPF', name: `send${sub}`, type: 'MX', ttl: 'Auto', status, value: 'feedback-smtp.us-east-1.amazonses.com', priority: 10 },
    { record: 'SPF', name: `send${sub}`, type: 'TXT', ttl: 'Auto', status, value: '"v=spf1 include:amazonses.com ~all"' },
  ];
};
export const domainOf = (name: string, more: Record<string, unknown> = {}): Item => ({ id: randomUUID(), name, status: 'verified', region: 'us-east-1', created_at: '2026-04-26 20:21:26.347412+00', open_tracking: false, click_tracking: false, capabilities: { sending: 'enabled', receiving: 'disabled' }, records: recordsOf(name, 'verified'), ...more });

/** The payloads of the event pages of the documentation, about one of our messages. */
export const resendEvent = (type: string, reference: string | null, data: Record<string, unknown> = {}): Record<string, unknown> => ({
  type,
  created_at: '2026-11-22T23:41:12.126Z',
  data: {
    created_at: '2026-11-22T23:41:11.894Z',
    email_id: '56761188-7520-42d8-8898-ff6fc54ce618',
    message_id: '<111-222-333@email.example.com>',
    from: 'Acme <onboarding@resend.dev>',
    to: ['delivered@resend.dev'],
    subject: 'Sending this example',
    ...(reference === null ? {} : { tags: { inlet_message: reference, category: 'confirm_email' } }),
    ...data,
  },
});
export const LIST_BOUNCE = { bounce: { message: 'The recipient’s email address is on the suppression list because it has a recent history of producing hard bounces.', subType: 'Suppressed', type: 'Permanent' } };
export const HARD_BOUNCE = { bounce: { diagnosticCode: ['smtp; 550 5.5.0 Requested action not taken: mailbox unavailable'], message: 'The recipient’s email provider sent a hard bounce message.', subType: 'General', type: 'Permanent' } };
