import { ANALYTICS_LIMITS as A, ANALYTICS_PLATFORMS, canonicalLocale, CONFIG_ATTRIBUTE_KEY_PATTERN, identityUuidSchema } from '@inlet/shared';
import { emailAddressSchema } from '@inlet/shared/email';
import type { ClientConversation, ClientEntry, ClientRating } from '@inlet/shared/support-core';
import { resetSharedIdentity } from '../src/identity.js';
import { json } from './analytics-helpers.js';

/**
 * An Inlet in memory for the support tests: the client routes of Customer Support 7.1 as
 * `apps/api/src/routes/support/client.ts` and `services/support/client.ts` answer them, with what a
 * client can meet there: a first message repeated without a proof, claims, an ended secret, merges,
 * closed conversations, held ones, blocks, each person's limits, and what its schemas refuse.
 */

export const DATABASE = 'sup_9rdayr4rstbv';
export const KEY = 'ipk_test';

type Device = { id: string; secret: string; used: boolean; claimedBy: string | null };
type Conversation = { id: string; number: number; subject: string; owner: string; state: ClientConversation['state']; closed: boolean; held: boolean; continues: string | null; epoch: number; read: number; entries: ClientEntry[]; mergedInto: string | null; claimedUserId: string | null; rating?: ClientRating | null };
type Stored = { owner: string; messageId: string; hash: string; conversationId: string; entry: ClientEntry; continues: string | null };
type Upload = { id: string; owner: string; name: string; used: boolean; at: number };
export type Asked = { method: string; path: string; headers: Record<string, string>; body: any };

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, readonly headers: Record<string, string> = {}, message = code) {
    super(message);
  }
}

type Check = (value: any) => boolean;
const text = (max: number): Check => (value) => typeof value === 'string' && value.length <= max;
const uuid: Check = (value) => identityUuidSchema.safeParse(value).success;
/** `z.strictObject` of optional fields, where null is absent. */
const strict = (fields: Record<string, Check>, at = ''): Check => (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) if (!(key in fields)) throw new Refusal(400, 'unknown_field', {}, at + key);
  return Object.entries(fields).every(([key, check]) => value[key] === null || value[key] === undefined || check(value[key]));
};
/** `messageBodySchema` and `openingBodySchema` of the API. */
const BODY: Record<string, Check> = {
  messageId: uuid,
  text: (value) => text(10_000)(value) && value.trim() !== '',
  context: strict(
    {
      platform: (value) => ANALYTICS_PLATFORMS.includes(value),
      os: strict({ name: text(A.osNameMaxLength), version: text(A.osVersionMaxLength) }, 'context.os.'),
      app: strict({ version: text(A.appVersionMaxLength), build: text(A.appBuildMaxLength), id: text(A.appIdMaxLength) }, 'context.app.'),
      runtime: strict({ name: text(A.runtimeNameMaxLength), version: text(A.runtimeVersionMaxLength) }, 'context.runtime.'),
      locale: (value) => text(A.localeMaxLength)(value) && canonicalLocale(value) !== null,
      sdk: strict({ name: text(A.sdkNameMaxLength), version: text(A.sdkVersionMaxLength) }, 'context.sdk.'),
    },
    'context.',
  ),
  attributes: (value) =>
    typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 20 && Object.entries(value).every(([key, one]) => CONFIG_ATTRIBUTE_KEY_PATTERN.test(key) && (text(256)(one) || Number.isFinite(one) || typeof one === 'boolean')),
  userId: text(A.userIdMaxLength),
  sessionId: uuid,
  installationId: uuid,
  attachmentIds: (value) => Array.isArray(value) && value.length <= 5 && value.every(text(64)),
};
const OPENING: Record<string, Check> = { ...BODY, subject: text(200), email: (value) => text(254)(value) && emailAddressSchema.safeParse(value).success, name: text(100) };
const HOUR = 3_600_000;
type Kind = 'open' | 'message' | 'upload' | 'read';

export class FakeSupport {
  caps = ['feedback', 'support'];
  /** A server from before SU-125 says nothing of it. */
  asksNothing = false;
  offline = false;
  /** Stores what arrives and loses the answer, for this many requests that write. */
  loseAnswers = 0;
  tokensRequired = false;
  /** SU-041: conversations opened without a token are held, and keep no image. */
  holding = false;
  /** Refuses images from people without a token, as beyond 300 an hour. */
  imagesRefused = false;
  blocked = new Set<string>();
  /** SU-041, for each person: how many, and in how long. */
  limits: Record<Kind, [max: number, ms: number]> = { open: [5, HOUR], message: [30, 300_000], upload: [20, HOUR], read: [60, 60_000] };
  private readonly spent = new Map<string, number[]>();
  readonly requests: Asked[] = [];
  readonly devices: Device[] = [];
  readonly conversations: Conversation[] = [];
  readonly stored: Stored[] = [];
  uploads: Upload[] = [];
  /** Answers instead of the route; undefined lets it answer. A promise keeps the request on its way. */
  respond: ((asked: Asked) => Response | undefined | Promise<Response | undefined>) | null = null;
  private tokenSecret = 1;
  private count = 0;

  token(userId: string, ttlSeconds = 3600): string {
    const payload = Buffer.from(JSON.stringify(['prj_1', userId, null, null, Math.floor(Date.now() / 1000) + ttlSeconds])).toString('base64url');
    return `iut_${payload}.${this.signature()}`;
  }
  revokeTokens(): void {
    this.tokenSecret += 1;
  }
  private signature = () => String(this.tokenSecret).padStart(43, 's');

  /** The texts in conversations of that user ID, proven or claimed. */
  messagesOf(userId: string): string[] {
    return this.conversations.filter((c) => c.owner === `u:${userId}` || c.claimedUserId === userId).flatMap((c) => c.entries.filter((e) => e.kind === 'message').map((e) => e.text));
  }
  asked(method: string, path: string | RegExp): Asked[] {
    return this.requests.filter((r) => r.method === method && (typeof path === 'string' ? r.path.split('?')[0] === path : path.test(r.path)));
  }

  /** The team answers. */
  reply(conversationId: string, text: string, state: ClientConversation['state'] = 'answered'): void {
    const c = this.end(conversationId)!;
    c.entries.push({ id: this.id('ent'), position: c.entries.length + 1, kind: 'reply', at: this.at(), text, markdown: text, author: 'Sam', messageId: null, attachments: [] });
    c.state = state;
  }
  /** SU-125: the team solves it, and asks whether that helped. */
  solve(conversationId: string): string {
    const c = this.end(conversationId)!;
    c.state = 'solved';
    c.rating = { solution: this.at(), canRate: true, answer: null, comment: null };
    return c.rating.solution;
  }
  /** SU-081: with an image, whose ID it returns. */
  replyWithImage(conversationId: string, text: string): string {
    this.reply(conversationId, text);
    const id = this.id('sat');
    this.end(conversationId)!.entries.at(-1)!.attachments.push({ id, name: 'steps.png', width: 2, height: 2 });
    return id;
  }
  /** SU-017: the entries of both, renumbered, under the target. */
  merge(fromId: string, intoId: string): void {
    const [source, target] = [this.end(fromId)!, this.end(intoId)!];
    target.entries = [...source.entries, ...target.entries].map((entry, index) => ({ ...entry, position: index + 1 }));
    target.epoch = Math.max(source.epoch, target.epoch) + 1;
    source.mergedInto = target.id;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    if (this.offline) throw new TypeError('fetch failed');
    const url = new URL(String(input));
    if (url.pathname === '/v1/health') {
      this.requests.push({ method: 'GET', path: '/health', headers: {}, body: null });
      return json(200, { status: 'ok', capabilities: this.caps });
    }
    const prefix = `/v1/support-databases/${DATABASE}/client`;
    if (!url.pathname.startsWith(prefix)) return json(404, { error: { code: 'not_found' } });
    const raw = init?.body;
    const asked: Asked = {
      method: init?.method ?? 'GET',
      path: url.pathname.slice(prefix.length) + url.search,
      headers: { ...(init?.headers as Record<string, string>) },
      body: raw instanceof FormData ? { file: raw.get('file') } : raw === undefined ? null : JSON.parse(String(raw)),
    };
    this.requests.push(asked);
    const custom = await this.respond?.(asked);
    if (custom) return custom;
    try {
      if (asked.path.startsWith('/attachments/')) return this.image(asked);
      const answer = this.route(asked, url);
      if (asked.method === 'POST' && this.loseAnswers > 0) {
        this.loseAnswers -= 1;
        throw new TypeError('the answer was lost');
      }
      return answer === null ? new Response(null, { status: 204 }) : json(asked.method === 'GET' ? 200 : 201, answer);
    } catch (error) {
      if (error instanceof Refusal) return json(error.status, { error: { code: error.code, message: error.message } }, error.headers);
      throw error;
    }
  };

  private image({ path, headers }: Asked): Response {
    const owner = this.proof(headers);
    const there = this.conversations.some((c) => c.owner === owner && c.entries.some(({ attachments }) => attachments.some(({ id }) => path === `/attachments/${id}`)));
    if (!there) throw new Refusal(404, 'attachment_not_found');
    return new Response(new Uint8Array([82, 73, 70, 70]), { headers: { 'content-type': 'image/webp' } });
  }

  private route(asked: Asked, url: URL): unknown {
    const owner = this.proof(asked.headers);
    const [, area, id, action] = asked.path.split('?')[0]!.split('/');
    const cursor = url.searchParams.get('cursor');
    if (area === 'uploads') return this.upload(asked, owner, id);
    if (owner && (asked.method === 'GET' || action === 'read')) this.spend(owner, 'read');
    if (cursor !== null && cursor.length > 100) throw new Refusal(400, 'validation_failed');
    if (area !== 'conversations') throw new Refusal(404, 'not_found');
    if (!id) return asked.method === 'GET' ? this.list(owner, cursor) : this.open(owner, asked.body);
    if (asked.method === 'GET') return this.read(owner, id, cursor);
    if (action === 'messages') return this.send(owner, id, asked.body);
    if (action === 'rating') return this.rate(owner, id, asked.body);
    if (!strict({ position: (value) => Number.isInteger(value) && value >= 0 })(asked.body) || asked.body.position === undefined) throw new Refusal(400, 'validation_failed');
    const c = this.own(owner, id);
    if (c.id === id) c.read = Math.max(c.read, asked.body.position);
    return null;
  }

  private rate(owner: string | null, id: string, body: any): unknown {
    const known = strict({ solution: (value) => !Number.isNaN(Date.parse(value)), answer: (value) => value === 'yes' || value === 'no', comment: text(1_000) })(body);
    if (!known || !body.solution || !body.answer) throw new Refusal(400, 'validation_failed');
    const c = this.own(owner, id);
    if (this.blocked.has(owner!)) throw new Refusal(403, 'support_blocked');
    if (!c.rating?.canRate || c.rating.solution !== body.solution) throw new Refusal(409, 'rating_closed');
    const comment = body.comment === undefined ? (c.rating.answer === body.answer ? c.rating.comment : null) : body.comment || null;
    if (body.answer === 'no' && c.rating.answer !== 'no' && c.state === 'solved') c.state = 'open';
    c.rating = { ...c.rating, answer: body.answer, comment };
    return { conversation: this.view(c.id) };
  }

  private proof(headers: Record<string, string>): string | null {
    if (headers.authorization !== `Bearer ${KEY}`) throw new Refusal(401, 'unauthenticated');
    const [secret, token] = [headers['inlet-participant'], headers['inlet-user-token']];
    if (token === undefined && this.tokensRequired) throw new Refusal(401, 'user_token_required');
    let user: string | null = null;
    if (token !== undefined) {
      const [payload, signature] = token.slice(4).split('.');
      const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as [string, string, null, null, number];
      if (signature !== this.signature() || Date.now() >= claims[4] * 1000) throw new Refusal(401, 'user_token_invalid');
      user = claims[1];
    }
    if (secret !== undefined) {
      const device = this.devices.find((d) => d.secret === secret);
      if (!device || (device.claimedBy !== null && device.claimedBy !== user)) throw new Refusal(401, 'participant_invalid');
      device.used = true;
      if (user === null) return `d:${device.id}`;
      this.claim(device, `u:${user}`);
      device.claimedBy = user;
    }
    return user === null ? null : `u:${user}`;
  }
  private claim(device: Device, to: string): void {
    const from = `d:${device.id}`;
    for (const thing of [...this.conversations, ...this.stored, ...this.uploads]) if (thing.owner === from) thing.owner = to;
    if (this.blocked.delete(from)) this.blocked.add(to);
    for (const kind of Object.keys(this.limits)) {
      this.spent.set(`${kind} ${to}`, [...(this.spent.get(`${kind} ${to}`) ?? []), ...(this.spent.get(`${kind} ${from}`) ?? [])].sort((a, b) => a - b));
    }
  }
  private spend(owner: string, kind: Kind): void {
    const [max, ms] = this.limits[kind];
    const key = `${kind} ${owner}`;
    const recent = (this.spent.get(key) ?? []).filter((at) => at > Date.now() - ms);
    if (recent.length >= max) throw new Refusal(429, 'rate_limit_exceeded', { 'retry-after': String(Math.ceil((recent[0]! + ms - Date.now()) / 1000)) });
    this.spent.set(key, [...recent, Date.now()]);
  }
  private device(): Device {
    const device = { id: this.id('dev'), secret: `isp_${this.id('secret')}`, used: false, claimedBy: null };
    this.devices.push(device);
    return device;
  }

  private check(body: any, fields: Record<string, Check>): string {
    if (!strict(fields)(body) || !body.messageId || !body.text) throw new Refusal(400, 'validation_failed');
    return JSON.stringify([fields === OPENING, body.text, body.subject ?? null, body.email ?? null, body.name ?? null, [...(body.attachmentIds ?? [])].sort()]);
  }
  private repeated(owner: string, messageId: string, hash: string): Stored | undefined {
    const first = this.stored.find((s) => s.owner === owner && s.messageId === messageId);
    if (first && first.hash !== hash) throw new Refusal(409, 'message_id_reused');
    return first;
  }

  private open(proven: string | null, body: any): unknown {
    const hash = this.check(body, OPENING);
    let owner = proven;
    let participantSecret: string | null = null;
    let first = owner ? this.repeated(owner, body.messageId, hash) : undefined;
    if (!first) {
      const lost = this.devices.find((d) => !d.used && d.claimedBy === null && this.stored.some((s) => s.owner === `d:${d.id}` && s.messageId === body.messageId && s.hash === hash));
      if (lost && owner) {
        this.claim(lost, owner);
        lost.claimedBy = '';
      } else if (lost) {
        owner = `d:${lost.id}`;
        participantSecret = lost.secret = `isp_${this.id('secret')}`;
      }
      if (lost) first = this.repeated(owner!, body.messageId, hash);
    }
    if (first) return { conversation: this.view(first.conversationId), entry: first.entry, participantSecret };
    if (owner && this.blocked.has(owner)) throw new Refusal(403, 'support_blocked');
    if (!owner) {
      const device = this.device();
      owner = `d:${device.id}`;
      participantSecret = device.secret;
    }
    const c = this.begin(owner, body, null);
    const entry = this.write(owner, c, body, hash, null);
    return { conversation: this.view(c.id), entry, participantSecret };
  }
  private begin(owner: string, body: any, continues: string | null): Conversation {
    this.spend(owner, 'open');
    const c: Conversation = { id: this.id('cnv'), number: this.conversations.length + 1, subject: body.subject ?? body.text.split('\n')[0].slice(0, 80), owner, state: 'open', closed: false, held: this.holding && owner.startsWith('d:'), continues, epoch: 0, read: 0, entries: [], mergedInto: null, claimedUserId: body.userId ?? null };
    this.conversations.push(c);
    return c;
  }
  private write(owner: string, c: Conversation, body: any, hash: string, continues: string | null): ClientEntry {
    const images = ((body.attachmentIds ?? []) as string[]).map((id) => {
      const upload = this.uploads.find((u) => u.id === id && u.owner === owner && !u.used && Date.now() - u.at < HOUR);
      if (!upload) throw new Refusal(404, 'attachment_not_found');
      return upload;
    });
    if (!c.held) for (const image of images) image.used = true;
    const entry: ClientEntry = { id: this.id('ent'), position: c.entries.length + 1, kind: 'message', at: this.at(), text: body.text, markdown: null, author: null, messageId: body.messageId, attachments: c.held ? [] : images.map(({ id, name }) => ({ id, name, width: 1, height: 1 })) };
    c.entries.push(entry);
    c.state = 'open';
    this.stored.push({ owner, messageId: body.messageId, hash, conversationId: c.id, entry, continues });
    return entry;
  }
  private send(owner: string | null, id: string, body: any): unknown {
    const hash = this.check(body, BODY);
    if (!owner) throw new Refusal(404, 'conversation_not_found');
    const first = this.repeated(owner, body.messageId, hash);
    if (first) return { conversation: this.view(first.conversationId), entry: first.entry, continues: first.continues };
    if (this.blocked.has(owner)) throw new Refusal(403, 'support_blocked');
    let c = this.own(owner, id);
    const continues = c.closed ? c.id : null;
    if (c.closed) c = this.begin(owner, body, c.id);
    else this.spend(owner, 'message');
    const entry = this.write(owner, c, body, hash, continues);
    return { conversation: this.view(c.id), entry, continues };
  }

  private upload(asked: Asked, proven: string | null, id: string | undefined): unknown {
    if (asked.method === 'DELETE') {
      const found = this.uploads.find((u) => u.id === id && u.owner === proven && !u.used);
      if (!found) throw new Refusal(404, 'attachment_not_found');
      this.uploads = this.uploads.filter((u) => u !== found);
      return null;
    }
    if (proven && this.blocked.has(proven)) throw new Refusal(403, 'support_blocked');
    if (this.imagesRefused && !proven?.startsWith('u:')) throw new Refusal(429, 'rate_limit_exceeded', { 'retry-after': '600' });
    if (proven) this.spend(proven, 'upload');
    const file = asked.body.file as File;
    if (file.name.endsWith('.txt')) throw new Refusal(415, 'unsupported_media_type');
    const device = proven ? null : this.device();
    const upload = { id: this.id('sat'), owner: proven ?? `d:${device!.id}`, name: file.name, used: false, at: Date.now() };
    this.uploads.push(upload);
    return { attachment: { id: upload.id, name: upload.name, width: 1, height: 1 }, participantSecret: device?.secret ?? null };
  }

  private end(id: string): Conversation | undefined {
    let c = this.conversations.find((x) => x.id === id);
    while (c?.mergedInto) c = this.conversations.find((x) => x.id === c!.mergedInto);
    return c;
  }
  private own(owner: string | null, id: string): Conversation {
    const c = this.end(id);
    if (!c || !owner || c.owner !== owner) throw new Refusal(404, 'conversation_not_found');
    return c;
  }
  private view(id: string): ClientConversation {
    const c = this.end(id)!;
    return { id: c.id, number: c.number, subject: c.subject, state: c.state, writable: !c.closed && !this.blocked.has(c.owner), createdAt: this.at(0), unread: c.entries.filter((e) => e.kind === 'reply' && e.position > c.read).length, continues: c.continues, lastEntry: c.entries.at(-1) ?? null, ...(this.asksNothing ? {} : { rating: c.rating ?? null }) } as ClientConversation;
  }
  private readonly polls = { shownSeconds: 5, foregroundSeconds: 60 };
  private list(owner: string | null, cursor: string | null): unknown {
    const conversations = this.conversations.filter((c) => owner !== null && c.owner === owner && !c.mergedInto).map((c) => this.view(c.id)).reverse();
    const list = { canWrite: !owner || !this.blocked.has(owner), unread: conversations.reduce((sum, c) => sum + c.unread, 0), conversations };
    const etag = Buffer.from(JSON.stringify(list)).toString('base64url').slice(-20) + JSON.stringify(list).length;
    return cursor === etag ? { notModified: true, polls: this.polls } : { cursor: etag, polls: this.polls, ...list };
  }
  private read(owner: string | null, id: string, cursor: string | null): unknown {
    const c = this.own(owner, id);
    const at = `${c.epoch}.${c.entries.length}.${c.state}-${c.read}-${c.closed}-${c.rating?.solution}-${c.rating?.answer}-${c.rating?.comment}`;
    if (cursor === at) return { notModified: true, polls: this.polls };
    const [epoch, position] = (cursor ?? '-1.0').split('.').map(Number);
    const restart = epoch !== c.epoch;
    return { cursor: at, restart, polls: this.polls, conversation: this.view(c.id), entries: c.entries.slice(restart ? 0 : position), more: false };
  }

  private id = (prefix: string) => `${prefix}_${(this.count += 1)}`;
  private at = (now = Date.now()) => new Date(now).toISOString();
}

/** A store that outlives a client, as a disk does. */
export class DiskStore {
  readonly map = new Map<string, string>();
  /** The messages that wait cannot be read. */
  unreadable = false;
  full = false;
  /** How long a read takes. */
  constructor(private readonly ms = 0) {}
  async get(key: string): Promise<string | null> {
    if (this.ms > 0) await new Promise((resolve) => setTimeout(resolve, this.ms));
    if (this.unreadable && key.includes('queue')) throw new Error('the store cannot be read');
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    if (this.full) throw new Error('the store is full');
    this.map.set(key, value);
  }
  /** What is on it, whole. */
  dump(): string {
    return JSON.stringify([...this.map]);
  }
}

/** What an application says while its client starts: who came and left, and who then reads what nobody signed in had written. */
export const ARRIVALS: [string, people: (string | null)[], reads: boolean][] = [
  ['null, ann', [null, 'ann'], true],
  ['null, null, ann', [null, null, 'ann'], true],
  ['ann, null, bob', ['ann', null, 'bob'], false],
];
/** When it says so, after `init`, in milliseconds: at once, or the first at once and the others then. */
export const MOMENTS = [0, 1, 4, 6, 12, 40].flatMap((ms) => [[ms, 0], [0, ms]] as [before: number, between: number][]);

export function resetSupportSlots(): void {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  for (const name of ['support', 'config', 'crash', 'feedback', 'analytics']) delete holder[Symbol.for(`inlet-sdk.${name}.current`)];
  resetSharedIdentity();
}
