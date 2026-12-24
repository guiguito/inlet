import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { emailConnections, emailMessages, emailSuppressions } from '../../src/db/schema.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { resendAdapter } from '../../src/services/email/providers/resend.js';
import { asAdmin, createProject } from '../setup/api.js';
import { contractMessage } from '../setup/adapter-contract.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver, settleEvents } from '../setup/mail.js';

/**
 * Sends real messages through a real Resend account: seven a run, from Resend's own test sender to its own
 * test addresses, which count toward the account's quota and reach nobody.
 *
 * The local copy of the API that every other test uses was written from the documentation. This proves what
 * it assumes: that Resend takes what we write, that a repeat under a key sends nothing more, and that what it
 * says of a message is understood. It creates, changes and deletes nothing on the account. That a webhook
 * reaches Inlet it cannot prove, since this machine has no public address.
 *
 *     INLET_TEST_RESEND=1 npx vitest run test/live/resend.test.ts
 *
 * RESEND_API_KEY is read from `.env`, which is not tracked, and must have full access.
 */

const file = fileURLToPath(new URL('../../../../.env', import.meta.url));
const key = process.env.RESEND_API_KEY ?? (existsSync(file) ? parseEnv(readFileSync(file, 'utf8')).RESEND_API_KEY : undefined);

describe.skipIf(process.env.INLET_TEST_RESEND !== '1' || !key)('a real Resend account', () => {
  const run = Date.now().toString(36);
  const at = (name: string) => `${name}+inlet-${run}@resend.dev`;
  let h: Harness;
  let id: string;
  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
  });
  // The key and what was read of the account do not stay in the test database.
  afterAll(async () => {
    await h.reset();
    await h.close();
  });
  const call = (method: 'GET' | 'POST', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const read = async (messageId: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId)))[0]!;

  it('takes messages from an Inlet server, and what became of each is read back', async () => {
    const made = await call('POST', '/connections', { name: 'Resend', provider: 'resend', settings: { apiKey: key } });
    expect(made.statusCode).toBe(201);
    expect(made.body).not.toContain(key);
    const { id: connectionId, state, reasons, capabilities } = made.json();
    // Full access was recognised, and no webhook of the account is ours.
    expect(state).toBe('limited');
    expect(reasons.map(({ code }: { code: string }) => code)).toContain('webhook_missing');
    expect(capabilities).toMatchObject({ rate: { calls: expect.any(Number) }, events: { proof: null } });

    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${newId('emailDomain')}, ${id}, ${connectionId}, 'resend.dev', 'verified')`);
    const senderId = (await call('POST', '/senders', { label: 'Test', fromName: 'Zoé, "Quay"', fromAddress: 'onboarding@resend.dev' })).json().id;
    await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connectionId}, default_sender_id = ${senderId} where email_database_id = ${id} and stream = 'transactional'`);
    const send = async (to: string, more: object = {}): Promise<string> => {
      const answer = await call('POST', '/messages', { to, content: { en: { format: 'text', subject: 'Votre reçu ✓', preheader: '', text: 'It left.' } }, ...more });
      expect(answer.statusCode, answer.body).toBe(202);
      return answer.json().id;
    };
    const wanted = {
      [await send(at('delivered'), { name: 'Ada, "Countess"', attachments: [{ filename: 'reçu.txt', contentType: 'text/plain', content: Buffer.from('Reçu').toString('base64') }] })]: 'delivered',
      [await send(at('bounced'))]: 'bounced',
      [await send(at('complained'))]: 'delivered',
      // The one test address without labels.
      [await send('suppressed@resend.dev')]: 'bounced',
    };
    await deliver(h.ctx);
    for (const messageId of Object.keys(wanted)) expect((await read(messageId)).providerMessageId, (await read(messageId)).diagnostic ?? '').toEqual(expect.any(String));

    // As after an outage: a start that finds messages without news asks Resend.
    await h.ctx.db.update(emailConnections).set({ createdAt: new Date(Date.now() - 600_000), lastEventAt: null }).where(eq(emailConnections.id, connectionId));
    const states = async () => Object.fromEntries(await Promise.all(Object.keys(wanted).map(async (messageId) => [messageId, (await read(messageId)).state])));
    for (let tries = 0; tries < 12; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      await h.ctx.db.update(emailConnections).set({ lastEventAt: null }).where(eq(emailConnections.id, connectionId));
      const pulls = new EventPulls(h.ctx);
      await pulls.drain();
      await pulls.stop();
      await settleEvents(h.ctx);
      if (JSON.stringify(await states()) === JSON.stringify(wanted) && (await h.ctx.db.select().from(emailSuppressions)).length === 3) break;
    }
    expect(await states()).toEqual(wanted);
    const reasonsBy = Object.fromEntries((await h.ctx.db.select().from(emailSuppressions)).map(({ address, reason }) => [address, reason]));
    expect(reasonsBy).toEqual({ [at('bounced')]: 'hard_bounce', [at('complained')]: 'complaint', 'suppressed@resend.dev': 'hard_bounce' });
  }, 180_000);

  it('sends a batch once, however often it is asked under one key', async () => {
    const client = resendAdapter.connect({ connectionId: 'ecn_live', settings: {}, credential: { apiKey: key! }, signingSecret: null });
    const messages = [1, 2, 3].map((n) => contractMessage(n, { reference: `msg_live_${run}_${n}`, from: { name: 'Inlet', address: 'onboarding@resend.dev' }, to: { name: null, address: `delivered+inlet-${run}-${n}@resend.dev` }, replyTo: null }));
    const options = () => ({ idempotencyKey: `ebt_live_${run}`, signal: AbortSignal.timeout(10_000) });
    const first = await client.send(messages, options());
    expect(first.outcomes).toEqual(messages.map(() => ({ outcome: 'accepted', providerMessageId: expect.any(String) })));
    expect((await client.send(messages, options())).outcomes).toEqual(first.outcomes);
    expect((await client.send(messages.map((message) => ({ ...message, subject: 'Another' })), options())).outcomes).toEqual(messages.map(() => ({ outcome: 'unknown', keyUsed: true, diagnostic: expect.any(String) })));

    // Resend's own list has each of them once, with our reference and headers in it.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const get = async (path: string) => (await fetch(`https://api.resend.com${path}`, { headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'Inlet' } })).json() as Promise<{ data: { id: string; to: string[] }[]; tags?: unknown }>;
    const listed = (await get('/emails?limit=100')).data.filter(({ to }) => to[0]!.startsWith(`delivered+inlet-${run}-`)).map(({ id: one }) => one);
    expect(listed.sort()).toEqual(first.outcomes.map((one) => (one.outcome === 'accepted' ? one.providerMessageId : null)).sort());
    expect((await get(`/emails/${listed[0]}`)).tags).toEqual([{ name: 'inlet_message', value: expect.stringMatching(`^msg_live_${run}_`) }]);
  }, 60_000);
});
