import { describe, expect, it } from 'vitest';
import type { Capabilities, EventRequest, OutgoingMessage, ProviderAccount, ProviderAdapter, ProviderClient, ProviderEvent, Verdicts } from '../../src/services/email/providers/contract.js';
import { loadEnv } from '../../src/env.js';
import { TEST_ENV } from './config.js';

/**
 * The contract every adapter meets (EM-210 to EM-216), as tests. An adapter's own test file calls
 * `adapterContract` with a fixture that makes its provider, a local fake of its HTTP API, answer each
 * thing, and adds what is particular to it. What a provider cannot do is left out of the fixture, and the
 * suite says which.
 */

export type Situation =
  | 'accepted' | 'rejected' | 'retry' | 'unreachable' | 'pause_connection' | 'pause_domain' | 'unknown'
  /** Accepts the connection and never answers. */
  | 'silent'
  /** One message of the batch, the second, is refused. */
  | 'one_bad'
  /** The key was used with another body. */
  | 'key_used';

export type EventCase = {
  type: ProviderEvent['type'];
  /** What the provider would send about `reference`; `payload` for one that is pulled. */
  payload: (reference: string) => unknown;
  expect?: Partial<ProviderEvent>;
};

export type AdapterFixture = {
  adapter: ProviderAdapter;
  account: ProviderAccount;
  /** Makes the provider answer the next calls so. Absent situations are those it does not have. */
  situations: Partial<Record<Situation, () => void | Promise<void>>>;
  /** How many calls reached the provider since the last time it was asked. */
  callsSeen: () => number;
  /** For a queue that hides for a while what it gave: ends that while. */
  reappears?: () => void;
  events: EventCase[];
  /** For one that receives mail, with an account set up for it. */
  receiving?: {
    /** A message arrives, and the provider tells of it: in a queue, or in the post that is answered here. */
    arrives: (mail: { original: Buffer; recipients: string[]; returnPath: string; verdicts: Verdicts }) => void | Omit<EventRequest, 'now'> | Promise<void>;
    /** What it does not tell of a message. */
    untold?: { returnPath?: true; verdicts?: (keyof Verdicts)[] };
    /** It has no way to delete a message, so `forget` does nothing. */
    keeps?: true;
    /** The provider loses what it holds. */
    loses: () => void;
    /** It refuses the credential, for what it holds. Absent where there is none. */
    refuses?: () => void;
    /** It answers with a fault of its own. */
    fails?: () => void;
  };
  /** A post as the provider makes it, for a webhook. `at` is when it was signed, `secret` with what. */
  webhook?: { sign: (payloads: unknown[], options: { at: Date; secret: string }) => Omit<EventRequest, 'now'>; secret: string };
};

export const contractMessage = (n: number, change: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  reference: `msg_contract_${n}`,
  from: { name: 'Zoé "Quay", Ltd <x@evil.example>', address: 'hello@mail.example.com' },
  to: { name: 'Ada', address: `ada${n}@example.org` },
  replyTo: 'support@example.com',
  subject: 'Votre reçu ✓',
  html: '<p>Reçu</p>',
  text: 'Reçu',
  headers: [{ name: 'List-Unsubscribe', value: '<https://mail.example.com/e/u/abc>' }, { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' }],
  attachments: [],
  ...change,
});

export function adapterContract(name: string, open: () => AdapterFixture | Promise<AdapterFixture>): void {
  describe(`the contract of the ${name} adapter`, () => {
    const options = (record: Capabilities) => ({ idempotencyKey: record.idempotency ? 'ebt_contract' : null, signal: AbortSignal.timeout(10_000) });
    const connect = (fixture: AdapterFixture): ProviderClient => fixture.adapter.connect(fixture.account);

    it('describes its settings as data, and keeps every secret out of them (EM-216, FD-035)', async () => {
      const { adapter } = await open();
      const form = adapter.form(loadEnv({ ...process.env, ...TEST_ENV }));
      expect(new Set(form.fields.map((field) => field.name)).size).toBe(form.fields.length);
      for (const field of form.fields) {
        expect(field.label).not.toBe('');
        if (/secret|key|token|password/i.test(field.name)) expect(field.store, field.name).not.toBe('settings');
        if (field.pattern) expect(() => new RegExp(`^(?:${field.pattern})$`)).not.toThrow();
      }
      expect(JSON.parse(JSON.stringify(form))).toEqual(form);
    });

    it('gives a capability record that says everything the queue reads (EM-212)', async () => {
      const fixture = await open();
      await fixture.situations.accepted?.();
      const checked = await connect(fixture).checkConnection(AbortSignal.timeout(10_000));
      expect(checked.state).toMatch(/^(ready|limited)$/);
      for (const record of [fixture.adapter.assumed, 'capabilities' in checked ? checked.capabilities : fixture.adapter.assumed]) {
        expect(record.batch.messages).toBeGreaterThanOrEqual(1);
        expect(record.batch.bytes).toBeGreaterThan(0);
        expect(record.messageBytes).toBeGreaterThan(0);
        expect(record.customHeaders).toBeGreaterThanOrEqual(2);
        for (const rate of [record.rate.messages, record.rate.calls, record.daily.messages]) if (rate !== null) expect(rate).toBeGreaterThan(0);
        if (record.idempotency) expect(record.idempotency.hours).toBeGreaterThan(0);
        expect(['webhook', 'pull', 'none']).toContain(record.events.arrive);
        expect(JSON.parse(JSON.stringify(record))).toEqual(record);
      }
    });

    it('answers one outcome for each message, in order, with the provider’s ID', async () => {
      const fixture = await open();
      await fixture.situations.accepted?.();
      const { batch } = fixture.adapter.assumed;
      const messages = Array.from({ length: Math.min(batch.messages, 100) }, (_, n) => contractMessage(n));
      const { outcomes } = await connect(fixture).send(messages, options(fixture.adapter.assumed));
      expect(outcomes).toHaveLength(messages.length);
      for (const outcome of outcomes) expect(outcome).toEqual({ outcome: 'accepted', providerMessageId: expect.any(String) });
      // EM-225: one call, and no second one that Inlet does not know of.
      expect(fixture.callsSeen()).toBe(1);
    });

    it('takes a message with an attachment', async () => {
      const fixture = await open();
      await fixture.situations.accepted?.();
      const { outcomes } = await connect(fixture).send([contractMessage(1, { attachments: [{ filename: 'reçu.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4') }] })], options(fixture.adapter.assumed));
      expect(outcomes[0]!.outcome).toBe('accepted');
    });

    const outcomes: [Situation, object][] = [
      ['rejected', { outcome: 'rejected', diagnostic: expect.stringMatching(/./) }],
      ['retry', { outcome: 'retry', diagnostic: expect.stringMatching(/./) }],
      ['unreachable', { outcome: 'retry', unreachable: true, diagnostic: expect.stringMatching(/./) }],
      ['pause_connection', { outcome: 'pause', scope: 'connection', code: expect.any(String), diagnostic: expect.stringMatching(/./) }],
      ['pause_domain', { outcome: 'pause', scope: 'domain', code: expect.any(String), diagnostic: expect.stringMatching(/./) }],
      ['unknown', { outcome: 'unknown', diagnostic: expect.stringMatching(/./) }],
      ['key_used', { outcome: 'unknown', keyUsed: true, diagnostic: expect.stringMatching(/./) }],
    ];
    for (const [situation, expected] of outcomes) it(`answers ${situation} as data, once, and never throws (EM-211)`, async ({ skip }) => {
      const fixture = await open();
      const happens = fixture.situations[situation];
      if (!happens) return skip(`${name} has no such answer`);
      await happens();
      const { outcomes: [answer] } = await connect(fixture).send([contractMessage(1)], options(fixture.adapter.assumed));
      expect(answer).toMatchObject(expected);
      expect(fixture.callsSeen()).toBeLessThanOrEqual(1);
      // What it says never holds the credential.
      for (const secret of [...Object.values(fixture.account.credential), fixture.account.signingSecret]) if (secret) expect(JSON.stringify(answer)).not.toContain(secret);
    });

    it('stops when the signal ends, and says that nobody knows (EM-207, EM-211)', async ({ skip }) => {
      const fixture = await open();
      if (!fixture.situations.silent) return skip(`${name} always answers`);
      await fixture.situations.silent();
      const { outcomes: [answer] } = await connect(fixture).send([contractMessage(1)], { ...options(fixture.adapter.assumed), signal: AbortSignal.timeout(200) });
      expect(answer!.outcome).toBe('unknown');
    });

    it('tells what one bad message does to its batch (EM-212, EM-223)', async ({ skip }) => {
      const fixture = await open();
      if (!fixture.situations.one_bad) return skip(`${name} refuses no message of a batch`);
      await fixture.situations.one_bad();
      const { outcomes: answers } = await connect(fixture).send([contractMessage(1), contractMessage(2), contractMessage(3)], options(fixture.adapter.assumed));
      const taken = answers.map(({ outcome }) => outcome);
      expect(taken).toEqual(fixture.adapter.assumed.batch.refusedWhole ? ['rejected', 'rejected', 'rejected'] : ['accepted', 'rejected', 'accepted']);
    });

    it('answers a repeat under the key of a call that was accepted as its record says, and sends nothing more (EM-212, EM-224)', async ({ skip }) => {
      const fixture = await open();
      const { idempotency, batch } = fixture.adapter.assumed;
      if (!idempotency) return skip(`${name} has no idempotency key`);
      await fixture.situations.accepted?.();
      const client = connect(fixture);
      const messages = Array.from({ length: Math.min(batch.messages, 3) }, (_, n) => contractMessage(n));
      const first = await client.send(messages, { ...options(fixture.adapter.assumed), idempotencyKey: 'ebt_repeated' });
      const again = await client.send(messages, { ...options(fixture.adapter.assumed), idempotencyKey: 'ebt_repeated' });
      if (idempotency.repeat === 'first_answer') expect(again.outcomes).toEqual(first.outcomes);
      else expect(again.outcomes).toEqual(messages.map(() => expect.objectContaining({ outcome: 'unknown', keyUsed: true })));
      // Another body under the key is never taken for the first one.
      const other = await client.send(messages.map((message) => ({ ...message, subject: 'Another' })), { ...options(fixture.adapter.assumed), idempotencyKey: 'ebt_repeated' });
      for (const outcome of other.outcomes) expect(outcome).toMatchObject({ outcome: 'unknown', keyUsed: true });
    });

    it('puts every event in Inlet’s words, with the message it is about (EM-230, EM-233)', async () => {
      const fixture = await open();
      const client = connect(fixture);
      expect(fixture.events.length).toBeGreaterThan(0);
      for (const { type, payload, expect: more = {} } of fixture.events) {
        const event = client.interpretEvent(JSON.parse(JSON.stringify(payload('msg_contract_1'))));
        expect(event, type).toMatchObject({ type, ...more });
        expect(Number.isNaN(event.occurredAt.getTime())).toBe(false);
        if (type !== 'informational') expect(event.reference ?? event.providerMessageId, type).toBeTruthy();
      }
    });

    it('keeps an event it does not know as informational', async () => {
      const client = connect(await open());
      for (const payload of [{ type: 'something.new', data: {} }, {}, { nested: { deep: [1] } }]) expect(client.interpretEvent(payload).type).toBe('informational');
    });

    it('accepts an event only with the proof of its own account (EM-231)', async () => {
      const fixture = await open();
      const client = connect(fixture);
      const now = new Date();
      if (!fixture.webhook) {
        // Nothing posted is ever believed where nothing is posted.
        expect(client.readEvents({ headers: {}, body: Buffer.from('{}'), query: {}, now })).toBeNull();
        return;
      }
      const { sign, secret } = fixture.webhook;
      const payloads = [fixture.events[0]!.payload('msg_contract_1')];
      const read = (at: Date, using: string, change: (request: Omit<EventRequest, 'now'>) => Omit<EventRequest, 'now'> = (request) => request) => client.readEvents({ ...change(sign(payloads, { at, secret: using })), now });
      const events = read(now, secret);
      expect(events).toHaveLength(1);
      // The provider sends it again when our answer is lost: the same ID.
      expect(read(now, secret)![0]!.eventId).toBe(events![0]!.eventId);
      expect(read(now, `${secret.slice(0, -4)}AAAA`)).toBeNull();
      expect(read(new Date(now.getTime() - 6 * 60_000), secret)).toBeNull();
      expect(read(now, secret, (request) => ({ ...request, body: Buffer.concat([request.body, Buffer.from(' ')]) }))).toBeNull();
      expect(read(now, secret, (request) => ({ ...request, headers: {} }))).toBeNull();
      expect(read(now, secret, (request) => ({ ...request, body: Buffer.from('not json') }))).toBeNull();
      expect(fixture.adapter.connect({ ...fixture.account, signingSecret: null }).readEvents({ ...sign(payloads, { at: now, secret }), now })).toBeNull();
    });

    it('forgets a pulled event only once it is stored', async ({ skip }) => {
      const fixture = await open();
      const client = connect(fixture);
      if (!client.pullEvents) return skip(`the events of ${name} are posted`);
      await fixture.situations.accepted?.();
      await client.send([contractMessage(1)], options(fixture.adapter.assumed));
      const first = await client.pullEvents(AbortSignal.timeout(10_000));
      expect(first.events.length).toBeGreaterThan(0);
      fixture.reappears?.();
      const again = await client.pullEvents(AbortSignal.timeout(10_000));
      expect(again.events.map(({ eventId }) => eventId)).toEqual(first.events.map(({ eventId }) => eventId));
      await again.done();
      fixture.reappears?.();
      expect((await client.pullEvents(AbortSignal.timeout(10_000))).events).toEqual([]);
    });

    describe('receiving (EM-210, EM-247, SU-054)', () => {
      const signal = () => AbortSignal.timeout(10_000);
      // Bytes that are no text, and lines ended in every way: nothing in them may change.
      const original = Buffer.concat([Buffer.from('From: ada@example.org\r\nSubject: caf\u00e9\n\nHello\r'), Buffer.from([0, 0xff, 0xfe, 0x0d, 0x0a, 0x80])]);
      const verdicts: Verdicts = { spam: 'gray', virus: 'pass', spf: 'fail', dkim: 'pass', dmarc: 'unknown' };
      const recipients = ['help@in.example.com', 'reply+abc@in.example.com'];
      const arrived = async (skip: (why: string) => never) => {
        const fixture = await open();
        if (!fixture.receiving) return skip(`${name} receives nothing here`);
        const post = await fixture.receiving.arrives({ original, recipients, returnPath: '', verdicts });
        const client = connect(fixture);
        const receive = client.receive!;
        /** From the queue, or from the post, which comes again until it is answered well. */
        const told = async () => (post ? { notices: client.readEvents({ ...post, now: new Date() })!.flatMap(({ notice }) => notice ?? []), done: async () => undefined } : receive.pull!(signal()));
        const { notices, done } = await told();
        return { fixture, receiving: fixture.receiving, receive, notices, done, told, posted: Boolean(post) };
      };

      it('tells of each recipient of the envelope, and can be told so again until that is stored', async ({ skip }) => {
        const { fixture, receiving, notices, done, told, posted } = await arrived(skip);
        expect(notices.flatMap((one) => one.recipients).sort()).toEqual([...recipients].sort());
        expect(new Set(notices.map(({ providerMessageId }) => providerMessageId)).size).toBe(1);
        expect(notices[0]).toMatchObject({ providerMessageId: expect.stringMatching(/./), returnPath: receiving.untold?.returnPath ? null : '', receivedAt: expect.any(Date) });
        fixture.reappears?.();
        const again = await told();
        expect(again.notices).toEqual(notices);
        await done();
        await again.done();
        if (posted) return;
        fixture.reappears?.();
        expect((await told()).notices).toEqual([]);
      });

      it('gives the original byte for byte with the verdicts, from a notice that was stored, and after the queue forgot it', async ({ skip }) => {
        const { receiving, receive, notices, done } = await arrived(skip);
        await done();
        const expected = { ...verdicts, ...Object.fromEntries((receiving.untold?.verdicts ?? []).map((name) => [name, 'unknown'])) };
        const [notice] = notices;
        const stored = { ...(JSON.parse(JSON.stringify(notice)) as typeof notice)!, receivedAt: notice!.receivedAt };
        for (let time = 0; time < 2; time += 1) {
          const fetched = await receive.fetch(stored, signal());
          expect(fetched.original.equals(original)).toBe(true);
          expect(fetched.verdicts).toEqual(expected);
        }
      });

      it('forgets a message, twice without an error, and then says that it is gone', async ({ skip }) => {
        const { receiving, receive, notices } = await arrived(skip);
        await receive.forget(notices[0]!, signal());
        await receive.forget(notices[0]!, signal());
        if (receiving.keeps) return void expect((await receive.fetch(notices[0]!, signal())).original.equals(original)).toBe(true);
        await expect(receive.fetch(notices[0]!, signal())).rejects.toMatchObject({ name: 'ReceivingFailure', reason: 'gone' });
      });

      it('stops receiving for a domain, twice without an error, and leaves what has arrived', async ({ skip }) => {
        const { receive, notices } = await arrived(skip);
        const down = receive.tearDown('in.example.com');
        expect((await down.preview(signal())).resources).toEqual(expect.any(Array));
        for (let time = 0; time < 2; time += 1) expect((await down.run(signal())).left).toEqual([]);
        expect((await receive.fetch(notices[0]!, signal())).original.equals(original)).toBe(true);
      });

      it('tells what is gone from what is refused, and both from what is to be tried again', async ({ skip }) => {
        const { fixture, receiving, receive, notices } = await arrived(skip);
        if (receiving.fails) {
          receiving.fails();
          const error = await receive.fetch(notices[0]!, signal()).catch((one: unknown) => one);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).name).not.toBe('ReceivingFailure');
        }
        if (receiving.refuses) {
          receiving.refuses();
          for (const work of receiving.keeps ? [receive.fetch] : [receive.fetch, receive.forget]) {
            const error = await work(notices[0]!, signal()).catch((one: unknown) => one);
            expect(error).toMatchObject({ name: 'ReceivingFailure', reason: 'denied' });
            for (const secret of Object.values(fixture.account.credential)) expect((error as Error).message).not.toContain(secret);
          }
        }
        const other = await arrived(skip);
        other.receiving.loses();
        await expect(other.receive.fetch(other.notices[0]!, signal())).rejects.toMatchObject({ reason: 'gone' });
      });
    });
  });
}
