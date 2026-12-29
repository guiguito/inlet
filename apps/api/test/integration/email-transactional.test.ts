import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailAttachments, emailIncidents, emailKeyReach, emailMessages, storagePurgeQueue } from '../../src/db/schema.js';
import { apiError } from '../../src/lib/errors.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, deliver, messagesOf } from '../setup/mail.js';

/** The transactional route, the log and tests (EM-070 to EM-094, EM-442; hub section 12, "Transactional" and "Keys"). */

describe('transactional messages', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let key: { id: string; secret: string };
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    forgetSendRates();
    fake = installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    key = await createCredential(h, projectId, 'secret');
  });

  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const byKey = (method: Method, path: string, body?: unknown, headers: Record<string, string> = {}, secret = key.secret) => withKey(h.app, secret, method, `/v1/email-databases/${id}${path}`, body, headers);
  const content = { en: { format: 'text', subject: 'Order {{value.order}}', preheader: '', text: 'Order {{value.order}} left, {{first_name | "you"}}.' } };
  const body = (more: Record<string, unknown> = {}) => ({ to: 'ada@example.com', content, values: { order: 'A-1' }, ...more });
  const ok = async (answer: Promise<{ statusCode: number; body: string; json: () => any }>, status = 202) => {
    const response = await answer;
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const refused = async (answer: Promise<{ statusCode: number; body: string; json: () => any }>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, response.json().error?.code], response.body).toEqual([status, code]);
    return response.json().error as { message: string; details?: { path: string; code: string }[] };
  };
  const read = async (messageId: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId)))[0]!;
  const receipt = async (more: Record<string, unknown> = {}) => {
    await ok(call('POST', '/templates', { name: 'Receipt', key: 'receipt', purpose: 'transactional', content: { en: { subject: 'Receipt {{value.order}}', preheader: 'p', markdown: 'Hello {{first_name | "there"}}, {{value.total}} on {{value.at | "?"}}' }, fr: { subject: 'Reçu {{value.order}}', preheader: 'p', markdown: 'Bonjour {{first_name}}' } }, values: [{ key: 'order', example: 'A' }, { key: 'total', type: 'number', example: 1 }, { key: 'at', type: 'instant', required: false, example: '2026-12-24T00:00:00Z' }], ...more }), 201);
    await ok(call('POST', '/templates/receipt/publish', { revision: 0 }), 200);
  };

  describe('sending (EM-070, EM-071)', () => {
    it('sends a published template with typed values, in the language of the contact, over the contact’s fields', async () => {
      await connectFake(h.ctx, id);
      await receipt();
      await ok(call('POST', '/contacts', { address: 'ada@example.com', firstName: 'Ada', language: 'fr-CA' }), 201);
      const sent = await ok(byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', values: { order: 'A-1', total: 12 }, labels: ['receipt', 'receipt', 'eu'] }));
      expect(sent).toEqual({ id: expect.stringMatching(/^msg_/), state: 'queued', scheduledAt: null, unusedValues: [] });
      const english = await ok(byKey('POST', '/messages', { to: 'bob@example.com', template: 'receipt', values: { order: 'B', total: 3, first_name: 'Robert', at: '2026-12-24T09:00:00Z' }, language: 'en', name: 'Bob' }));
      const row = await read(sent.id);
      expect(row).toMatchObject({ templateVersion: 1, language: 'fr', labels: ['receipt', 'eu'], causedByCredentialId: key.id, subject: 'Reçu A-1', stream: 'transactional' });
      // EM-222: what this edition reads and no more, and never the address among the values.
      expect(row.values).toEqual({ first_name: 'Ada', 'value.order': 'A-1' });
      await deliver(h.ctx);
      const texts = Object.fromEntries(fake.accepted.map((one) => [one.reference, one]));
      expect(texts[sent.id]).toMatchObject({ subject: 'Reçu A-1', text: expect.stringContaining('Bonjour Ada') });
      expect(texts[english.id]).toMatchObject({ subject: 'Receipt B', text: expect.stringContaining('Hello Robert, 3 on 2026-12-24T09:00:00Z'), to: { name: 'Bob', address: 'bob@example.com' } });
      expect((await ok(call('GET', '/templates/receipt'), 200)).lastUsedAt).not.toBeNull();
    });

    it('refuses what cannot be rendered, a missing or mistyped value, an unknown template or sender, and never puts a default in its place', async () => {
      await receipt();
      const send = (more: object) => byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', ...more });
      expect((await refused(send({ values: { total: 1 } }), 400, 'validation_failed')).details).toEqual([{ path: 'values.order', code: 'required', message: expect.any(String) }]);
      expect((await refused(send({ values: { order: null, total: '12' } }), 400, 'validation_failed')).details!.map(({ path, code }) => `${path} ${code}`)).toEqual(['values.order required', 'values.total invalid_type']);
      await refused(send({ values: { order: 'A', total: 1, at: 'yesterday' } }), 400, 'validation_failed');
      await refused(send({ template: 'nothing', values: {} }), 404, 'not_found');
      await refused(send({ values: { order: 'A', total: 1 }, senderId: 'snd_nobody' }), 404, 'not_found');
      expect((await refused(byKey('POST', '/messages', body({ values: {} })), 400, 'validation_failed')).details![0]).toMatchObject({ path: 'values.order', code: 'required' });
      expect((await refused(byKey('POST', '/messages', body({ content: { en: { ...content.en, text: 'Hi {{frist_name}}' } } })), 400, 'content_invalid')).details![0]!.path).toBe('en.text');
      await refused(byKey('POST', '/messages', body({ content: { en: { format: 'blocks', subject: 's', preheader: '', markdown: '[CTA: Go -> {{value.url}}]' } }, values: { url: 'javascript:alert(1)' } })), 400, 'content_invalid');
      await refused(byKey('POST', '/messages', body({ to: 'not an address' })), 400, 'invalid_email_address');
      await refused(byKey('POST', '/messages', body({ template: 'receipt' })), 400, 'validation_failed');
      await ok(call('POST', '/templates', { name: 'News', purpose: 'campaign', content: { en: { subject: 's', preheader: 'p', markdown: 'x' } } }), 201);
      await refused(send({ template: 'news' }), 400, 'validation_failed');
      await refused(send({ template: 'receipt', values: { order: 'A', total: 1 }, language: 'xx-not-a-language' }), 400, 'validation_failed');
      expect(await messagesOf(h.ctx, id)).toEqual([]);
    });

    it('takes a value nothing reads, and names it in the answer', async () => {
      await receipt();
      // `total` is declared, and `order` is read by the other edition: neither is misspelt.
      const sent = await ok(byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', language: 'fr', values: { order: 'A', total: 1, first_name: 'Ada', att: '2026-12-24T00:00:00Z' } }));
      expect(sent.unusedValues).toEqual(['att']);
      expect((await ok(byKey('POST', '/messages', body({ values: { order: 'A', ordre: 'B', company: 'C' } })))).unusedValues).toEqual(['ordre', 'company']);
    });

    it('leaves by the sender its template was published with, and records that one; the sample sender by no real connection (EM-201)', async () => {
      const onTest = await ok(byKey('POST', '/messages', body()));
      await deliver(h.ctx);
      const { senderId, connectionId } = await connectFake(h.ctx, id);
      await refused(byKey('POST', `/messages/${onTest.id}/resend`), 400, 'validation_failed');
      await receipt();
      const other = await ok(call('POST', '/senders', { label: 'Other', fromName: 'Other', fromAddress: 'other@mail.example.com' }), 201);
      await ok(call('PUT', '/streams/transactional', { connectionId, defaultSenderId: other.id }), 200);
      const { id: message } = await ok(byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', values: { order: 'A', total: 1 } }));
      await deliver(h.ctx);
      expect(fake.accepted.map(({ from }) => from.address)).toEqual(['hello@mail.example.com']);
      expect((await read(message)).senderId).toBe(senderId);
    });

    it('lets nothing begin another header, whichever field holds it (EM-245)', async () => {
      await connectFake(h.ctx, id);
      const evil = 'x\r\nBcc: evil@example.com\u2028\u0000y';
      await ok(call('POST', '/contacts', { address: 'ada@example.com', firstName: evil }), 201);
      const sender = await ok(call('POST', '/senders', { label: evil, fromName: evil, fromAddress: 'a@mail.example.com' }), 201);
      const request = body({ name: evil, senderId: sender.id, labels: [evil], values: { order: evil }, content: { en: { ...content.en, subject: `{{first_name}} {{value.order}} ${evil}` } }, attachments: [{ filename: `a${evil}.pdf`, contentType: 'application/pdf', content: 'JVBERi0=' }] });
      await ok(byKey('POST', '/messages', request));
      for (const replyTo of ['r@example.com\r\nBcc: e@x.com', 'r@example.com, e@x.com']) await refused(byKey('POST', '/messages', { ...request, replyTo }), 400, 'invalid_email_address');
      for (const to of ['a@example.com, b@example.com', 'a@example.com\nb@example.com', 'a@example.com;b@example.com']) await refused(byKey('POST', '/messages', { ...request, to }), 400, 'invalid_email_address');
      await refused(byKey('POST', '/messages', { ...request, attachments: [{ filename: 'a.pdf', contentType: 'application/pdf\r\nX: y', content: 'JVBERi0=' }] }), 400, 'validation_failed');
      await deliver(h.ctx);
      const [sent] = fake.accepted;
      for (const field of [sent!.subject, sent!.from.name, sent!.to.name, ...sent!.attachments.map(({ filename }) => filename)]) expect(field).not.toMatch(/[\u0000-\u001F\u007F\u2028\u2029]/);
    });

    it('is for a secret key, a Creator and an Admin, and for no publishable key', async () => {
      const publishable = await createCredential(h, projectId, 'publishable');
      expect((await byKey('POST', '/messages', body(), {}, publishable.secret)).statusCode).toBe(403);
      const invitation = await ok(call('POST', '/invitations', { role: 'viewer' }), 201);
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email: 'viewer@example.com', password: 'a-long-enough-password' } });
      const cookie = await signIn(h.app, 'viewer@example.com', 'a-long-enough-password');
      const asViewer = (method: Method, path: string, payload?: object) => h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers: { cookie }, ...(payload ? { payload } : {}) });
      const { id: message } = await ok(call('POST', '/messages', body()));
      expect((await asViewer('POST', '/messages', body())).statusCode).toBe(403);
      expect((await asViewer('POST', `/messages/${message}/cancel`)).statusCode).toBe(403);
      expect((await asViewer('POST', `/messages/${message}/resend`)).statusCode).toBe(403);
      expect((await asViewer('GET', '/connections')).statusCode).toBe(403);
      for (const path of [`/messages/${message}`, `/messages/${message}/content`, `/messages/${message}/events`, '/labels', '/senders']) expect((await asViewer('GET', path)).statusCode, path).toBe(200);
      expect((await asViewer('POST', '/messages/search', {})).json().messages).toHaveLength(1);
    });
  });

  describe('idempotency (EM-072)', () => {
    it('two requests with one key are one message; with another body the second is refused (section 12)', async () => {
      const header = { 'idempotency-key': 'order-1' };
      const first = await ok(byKey('POST', '/messages', body(), header));
      expect(await ok(byKey('POST', '/messages', body(), header))).toEqual(first);
      await refused(byKey('POST', '/messages', body({ values: { order: 'A-2' } }), header), 409, 'idempotency_key_reused');
      await refused(byKey('POST', '/messages', body({ sendAt: new Date(Date.now() + 60_000).toISOString() }), header), 409, 'idempotency_key_reused');
      expect(await messagesOf(h.ctx, id)).toHaveLength(1);
      // The order of the fields does not make another request.
      expect(await ok(byKey('POST', '/messages', { values: { order: 'A-1' }, content, to: 'ada@example.com' }, header))).toEqual(first);
      for (const bad of ['', ' ', 'x'.repeat(257)]) await refused(byKey('POST', '/messages', body(), { 'idempotency-key': bad }), 400, 'validation_failed');
      expect((await ok(byKey('POST', '/messages', body(), { 'idempotency-key': 'x'.repeat(256) }))).id).not.toBe(first.id);
      await h.ctx.db.execute(sql`update email_idempotency_keys set expires_at = now() - interval '1 second'`);
      expect((await ok(byKey('POST', '/messages', body({ values: { order: 'A-9' } }), header))).id).not.toBe(first.id);
    });

    it('twenty at the same instant are one message', async () => {
      const answers = await Promise.all(Array.from({ length: 20 }, () => byKey('POST', '/messages', body(), { 'idempotency-key': 'race' })));
      expect(new Set(answers.map((one) => `${one.statusCode} ${one.json().id}`)).size).toBe(1);
      expect(await messagesOf(h.ctx, id)).toHaveLength(1);
      const mixed = await Promise.all(Array.from({ length: 10 }, (_, n) => byKey('POST', '/messages', body({ values: { order: `B-${n % 2}` } }), { 'idempotency-key': 'race-2' })));
      expect(mixed.map(({ statusCode }) => statusCode).sort()).toEqual([202, 202, 202, 202, 202, 409, 409, 409, 409, 409]);
    });

    it('repeats a refusal too, and a request that was wrong can be corrected under its key', async () => {
      await ok(call('POST', '/suppressions', { address: 'ada@example.com' }), 200);
      const header = { 'idempotency-key': 'k' };
      const first = await refused(byKey('POST', '/messages', body(), header), 409, 'recipient_suppressed');
      expect(await refused(byKey('POST', '/messages', body(), header), 409, 'recipient_suppressed')).toEqual(first);
      expect(await messagesOf(h.ctx, id)).toHaveLength(1);
      await refused(byKey('POST', '/messages', body({ values: {}, to: 'bob@example.com' }), { 'idempotency-key': 'fix' }), 400, 'validation_failed');
      await ok(byKey('POST', '/messages', body({ to: 'bob@example.com' }), { 'idempotency-key': 'fix' }));
    });
  });

  it('answers a suppressed address with the reason, and logs it as skipped; a complaint stops a receipt and not a critical message (EM-074, section 12)', async () => {
    await ok(call('POST', '/suppressions', { address: 'ada@example.com' }), 200);
    const error = await refused(byKey('POST', '/messages', body()), 409, 'recipient_suppressed');
    expect(error.details).toEqual([{ path: 'to', code: 'manual', message: expect.any(String) }]);
    const [skipped] = (await ok(call('POST', '/messages/search', { state: 'skipped' }), 200)).messages;
    expect(skipped).toMatchObject({ to: 'ada@example.com', state: 'skipped', reason: 'suppressed' });
    expect(error.message).toContain(skipped.id);
    await ok(byKey('POST', '/messages', body({ critical: true })));
    await ok(call('POST', '/suppressions', { address: 'left@example.com', reason: 'unsubscribed_all' }), 200);
    await ok(byKey('POST', '/messages', body({ to: 'left@example.com' })));
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
  });

  describe('scheduling and cancelling (EM-075)', () => {
    it('waits for its time, up to thirty days, and is cancelled until it is handed over', async () => {
      await connectFake(h.ctx, id);
      const sendAt = new Date(Date.now() + 3_600_000).toISOString();
      const [one, two] = [await ok(byKey('POST', '/messages', body({ sendAt }))), await ok(byKey('POST', '/messages', body({ sendAt })))];
      expect(one.scheduledAt).toBe(sendAt);
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(0);
      expect((await ok(call('GET', `/messages/${one.id}`), 200)).waitingFor).toEqual({ reason: 'schedule', until: sendAt });
      expect(await ok(byKey('POST', `/messages/${one.id}/cancel`), 200)).toEqual({ id: one.id, state: 'canceled' });
      await ok(byKey('POST', `/messages/${one.id}/cancel`), 200);
      await h.ctx.db.execute(sql`update email_messages set not_before = now()`);
      await deliver(h.ctx);
      expect(fake.accepted.map(({ reference }) => reference)).toEqual([two.id]);
      expect((await refused(byKey('POST', `/messages/${two.id}/cancel`), 409, 'sending_state_conflict')).details![0]!.code).toBe('accepted');
      await refused(byKey('POST', '/messages/msg_nobody/cancel'), 404, 'not_found');
      await refused(byKey('POST', '/messages', body({ sendAt: new Date(Date.now() + 31 * 86_400_000).toISOString() })), 400, 'validation_failed');
      await refused(byKey('POST', '/messages', body({ sendAt: new Date(Date.now() - 3_600_000).toISOString() })), 400, 'validation_failed');
      await refused(byKey('POST', '/messages', body({ sendAt: '2027-02-30T09:00:00Z' })), 400, 'validation_failed');
    });
  });

  describe('attachments (EM-076)', () => {
    const pdf = Buffer.from('%PDF-1.4 receipt').toString('base64');
    const file = (more: object = {}) => ({ filename: 'reçu.pdf', contentType: 'application/pdf', content: pdf, ...more });

    it('go with the message, inline or from the library, and are deleted with its content', async () => {
      await connectFake(h.ctx, id);
      await h.ctx.storage.putBound(`email/${id}/media/x.png`, Buffer.from('PNG bytes'), 'image/png');
      await h.ctx.db.execute(sql`insert into email_media (id, email_database_id, public_key, storage_key, filename, media_type, bytes, width, height) values ('med_x', ${id}, 'k', ${`email/${id}/media/x.png`}, 'logo.png', 'image/png', 9, 1, 1)`);
      const { id: message } = await ok(byKey('POST', '/messages', body({ attachments: [file(), { mediaId: 'med_x' }], storeContent: false })));
      expect((await ok(call('GET', `/messages/${message}`), 200)).attachments).toEqual([{ filename: 'reçu.pdf', contentType: 'application/pdf', bytes: 16 }, { filename: 'logo.png', contentType: 'image/png', bytes: 9 }]);
      const stored = await h.ctx.db.select().from(emailAttachments);
      await deliver(h.ctx);
      expect(fake.accepted[0]!.attachments.map(({ filename, content: bytes }) => [filename, bytes.toString()])).toEqual([['reçu.pdf', '%PDF-1.4 receipt'], ['logo.png', 'PNG bytes']]);
      expect(await h.ctx.db.$count(emailAttachments)).toBe(0);
      expect((await h.ctx.db.select().from(storagePurgeQueue)).map(({ storageKey }) => storageKey).sort()).toEqual(stored.map(({ storageKey }) => storageKey).sort());
    });

    it('refuses programs by their name, their type or their first bytes, too many, too large, and what is not base64', async () => {
      const bad = [
        file({ filename: 'invoice.pdf.EXE' }), file({ filename: 'a.js' }), file({ filename: 'a.jnlp' }), file({ filename: 'disk.img' }), file({ filename: 'macro.vbs. ' }), file({ filename: 'a\u202Efdp.exe' }), file({ contentType: 'application/x-msdownload' }),
        file({ content: Buffer.from('MZ\x90\x00').toString('base64') }), file({ content: Buffer.from([0x7f, 0x45, 0x4c, 0x46]).toString('base64') }), file({ content: Buffer.from('#!/bin/sh').toString('base64') }),
        file({ content: 'not base64!' }), file({ content: '' }), { content: pdf }, { mediaId: 'med_1', content: pdf }, {},
      ];
      for (const one of bad) expect((await byKey('POST', '/messages', body({ attachments: [one] }))).statusCode, JSON.stringify(one)).toBe(400);
      await refused(byKey('POST', '/messages', body({ attachments: [{ mediaId: 'med_nobody' }] })), 404, 'not_found');
      await refused(byKey('POST', '/messages', body({ attachments: Array.from({ length: 11 }, () => file()) })), 400, 'validation_failed');
      const big = Buffer.alloc(5_000_001, 1).toString('base64');
      await refused(byKey('POST', '/messages', body({ attachments: [file({ content: big }), file({ content: big })] })), 413, 'payload_too_large');
      await ok(byKey('POST', '/messages', body({ attachments: [file({ content: Buffer.alloc(9_999_000, 1).toString('base64') })] })));
      expect(await messagesOf(h.ctx, id)).toHaveLength(1);
    });

    it('take what Inlet refuses from a stranger alone, as they did before it received mail', async () => {
      const names = ['report.py', 'tool.deb', 'setup.pkg', 'a.desktop'];
      const { id: message } = await ok(byKey('POST', '/messages', body({ attachments: names.map((filename) => file({ filename, contentType: 'application/octet-stream' })) })));
      expect((await ok(call('GET', `/messages/${message}`), 200)).attachments.map(({ filename }: { filename: string }) => filename)).toEqual(names);
    });

    it('are scanned where the deployment scans, and an infected one sends nothing', async () => {
      const scan = vi.spyOn(h.ctx.scanner, 'scan').mockRejectedValue(apiError('malware_detected', 'That file was rejected by the malware scanner.'));
      await refused(byKey('POST', '/messages', body({ attachments: [file()] })), 400, 'malware_detected');
      expect(scan).toHaveBeenCalledOnce();
      scan.mockRestore();
      expect(await messagesOf(h.ctx, id)).toEqual([]);
    });
  });

  describe('a message that is not to be kept (EM-078, section 12)', () => {
    const secret = { storeContent: false, content: { en: { format: 'text', subject: 'Sign in with 918273', preheader: '', text: 'Your link: {{value.link}}' } }, values: { link: 'https://shop.example/in/TOPSECRET' } };
    const traces = async () => {
      const found: string[] = [];
      const tables = await h.ctx.db.execute<{ name: string }>(sql`select relname as name from pg_class where relkind in ('r', 'p') and not relispartition and relnamespace = 'public'::regnamespace`);
      for (const { name } of tables.rows) {
        const rows = await h.ctx.db.execute<{ n: string }>(sql`select count(*) as n from ${sql.identifier(name)} t where t::text ~ 'TOPSECRET|918273'`);
        if (Number(rows.rows[0]!.n) > 0) found.push(name);
      }
      return found;
    };

    it('leaves no content in the database or the log after its first outcome, whichever it is', async () => {
      await connectFake(h.ctx, id);
      for (const outcome of ['accepted', 'failed', 'canceled', 'skipped'] as const) {
        const to = `${outcome}@example.com`;
        const { id: message } = await ok(byKey('POST', '/messages', body({ ...secret, to })));
        expect(await traces(), 'before').toEqual(['email_messages']);
        fake.answer = ({ messages }) => (outcome === 'failed' ? every(messages, { outcome: 'rejected', diagnostic: 'no' }) : undefined);
        if (outcome === 'canceled') await ok(byKey('POST', `/messages/${message}/cancel`), 200);
        if (outcome === 'skipped') await ok(call('POST', '/suppressions', { address: to }), 200);
        await deliver(h.ctx);
        expect((await read(message)).state).toBe(outcome);
        expect(await traces(), outcome).toEqual([]);
        expect(await ok(call('GET', `/messages/${message}/content`), 200)).toEqual({ removedAt: expect.any(String), notStored: true, content: null });
        await refused(byKey('POST', `/messages/${message}/resend`), 409, 'sending_state_conflict');
      }
    });

    it('24 hours after it was due nothing is left, an unknown outcome included, and one that still waits is canceled', async () => {
      await connectFake(h.ctx, id);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'socket hang up' });
      const { id: unknown } = await ok(byKey('POST', '/messages', body({ ...secret, to: 'unknown@example.com' })));
      await deliver(h.ctx);
      const { id: waiting } = await ok(byKey('POST', '/messages', body({ ...secret, to: 'waiting@example.com' })));
      const { id: scheduled } = await ok(byKey('POST', '/messages', body({ ...secret, to: 'later@example.com', sendAt: new Date(Date.now() + 86_400_000).toISOString() })));
      await forgetSecretContent(h.ctx);
      expect(await traces()).toEqual(['email_messages']);
      await h.ctx.db.execute(sql`update email_messages set created_at = created_at - interval '24 hours 1 minute'`);
      await forgetSecretContent(h.ctx);
      expect([(await read(unknown)).state, (await read(waiting)).state, (await read(scheduled)).state]).toEqual(['unknown', 'canceled', 'queued']);
      expect((await read(waiting)).stateReason).toBe('content_expired');
      expect([(await read(unknown)).values, (await read(waiting)).values]).toEqual([null, null]);
      await ok(byKey('POST', `/messages/${scheduled}/cancel`), 200);
      expect(await traces()).toEqual([]);
    });
  });

  describe('a template made of a message (EM-422)', () => {
    const inline = {
      en: { subject: 'Order {{value.order}}', preheader: 'p', markdown: 'Hello {{first_name | "you"}}, **{{value.total}}** due {{value.at | "soon"}}.\n\n{% if value.gift %}\nWrapped.\n{% endif %}' },
      fr: { subject: 'Commande {{value.order}}', preheader: 'p', markdown: 'Le code {{value.code}}' },
    };
    const values = { order: 'ORDER-OF-ADA', total: 4321, at: '2031-05-06T09:00:00Z', gift: true, code: 'CODE-OF-ADA' };
    const make = (fromMessageId: string, more: object = {}) => call('POST', '/templates', { name: 'Kept', fromMessageId, ...more });

    it('holds what the request wrote in every language, and the names and types of its values but none of them', async () => {
      await connectFake(h.ctx, id);
      const { id: message } = await ok(byKey('POST', '/messages', body({ content: inline, values })));
      // Before it leaves as after, and of the one sent again too.
      const early = await ok(make(message, { name: 'Early' }), 201);
      await deliver(h.ctx);
      const again = await ok(byKey('POST', `/messages/${message}/resend`));
      for (const [from, key] of [[message, 'kept'], [again.id, 'kept-2']] as const) {
        const made = await ok(byKey('POST', '/templates?body=markdown', { name: 'Kept', fromMessageId: from }), 201);
        expect(made).toMatchObject({ key, purpose: 'transactional', publishedVersion: null, sendable: true, content: { en: { ...inline.en, format: 'blocks' }, fr: { ...inline.fr, format: 'blocks' } } });
        expect(made.values).toEqual([
          { key: 'at', type: 'instant', required: false, example: '2027-01-31T09:00:00Z' },
          // Read by the French edition alone, which this person did not receive.
          { key: 'code', type: 'string', required: true, example: '' },
          { key: 'gift', type: 'boolean', required: false, example: false },
          { key: 'order', type: 'string', required: true, example: '' },
          { key: 'total', type: 'number', required: true, example: 0 },
        ]);
        expect(JSON.stringify(made)).not.toMatch(/OF-ADA|4321|2031-05/);
      }
      // It is a template as any other: published, and sent with.
      await ok(call('POST', `/templates/${early.id}/publish`, { revision: 0 }), 200);
      const next = await ok(byKey('POST', '/messages', { to: 'bob@example.com', template: 'early', values: { ...values, order: 'B-2' } }));
      expect((await read(next.id)).subject).toBe('Order B-2');
    });

    it('is refused once the content is gone or was never to be kept, and leaves no trace of it', async () => {
      await connectFake(h.ctx, id);
      const traces = async () => Number((await h.ctx.db.execute<{ n: string }>(sql`select count(*) as n from email_messages t where t::text ~ 'WRITTEN'`)).rows[0]!.n);
      const written = { content: { en: { format: 'text', subject: 'S', preheader: '', text: 'x {% if value.no %}WRITTEN{% endif %}' }, fr: { format: 'text', subject: 'S', preheader: '', text: 'WRITTEN IN FRENCH' } }, values: {} };
      const why = async (message: string, code: string, status = 409, error = 'sending_state_conflict') => expect((await refused(make(message), status, error)).details).toMatchObject([{ path: 'fromMessageId', code }]);

      // EM-078: refused while it waits too, and the other language is stored nowhere.
      const { id: secret } = await ok(byKey('POST', '/messages', body({ ...written, storeContent: false })));
      expect(await h.ctx.db.execute(sql`select 1 from email_messages t where t::text ~ 'IN FRENCH'`)).toMatchObject({ rows: [] });
      await why(secret, 'content_not_stored');
      await deliver(h.ctx);
      expect(await traces()).toBe(0);
      await why(secret, 'content_not_stored');

      const { id: old } = await ok(byKey('POST', '/messages', body(written)));
      await deliver(h.ctx);
      expect(await traces()).toBe(1);
      await h.ctx.db.execute(sql`update email_messages set state = 'delivered', created_at = created_at - interval '400 days', state_at = state_at - interval '400 days', last_attempt_at = last_attempt_at - interval '400 days' where id = ${old}`);
      await ok(call('PATCH', '', { retention: { contentDays: 1, messageMonths: 25 } }), 200);
      await runEmailRetention(h.ctx);
      expect(await traces()).toBe(0);
      await why(old, 'content_removed');

      const { id: erased } = await ok(byKey('POST', '/messages', body({ ...written, to: 'eve@example.com' })));
      await deliver(h.ctx);
      await ok(asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: 'eve@example.com', confirm: 'eve@example.com', databases: [id] }), 200);
      await vi.waitFor(async () => expect(await traces()).toBe(0));
      await why(erased, 'content_removed');
    });

    it('is refused for a message that has a template, is no message of a backend, or is of another database, and to a Viewer', async () => {
      await connectFake(h.ctx, id);
      await receipt();
      const { id: templated } = await ok(byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', values: { order: 'A', total: 1 } }));
      const named = await refused(make(templated), 400, 'validation_failed');
      expect([named.message, named.details![0]!.code]).toEqual([expect.stringContaining('the template receipt (tpl_'), 'has_template']);
      await ok(call('DELETE', '/templates/receipt?confirm=receipt'), 200);
      expect((await refused(make(templated), 400, 'validation_failed')).message).toContain('deleted since');

      const { id: message } = await ok(byKey('POST', '/messages', body()));
      for (const more of [{ content }, { values: [] }, { starter: 'receipt' }, { purpose: 'campaign' }]) await refused(make(message, more), 400, 'validation_failed');
      await h.ctx.db.update(emailMessages).set({ sendingKind: 'test' }).where(eq(emailMessages.id, message));
      expect((await refused(make(message), 400, 'validation_failed')).details![0]!.code).toBe('wrong_kind');
      await h.ctx.db.update(emailMessages).set({ sendingKind: 'transactional' }).where(eq(emailMessages.id, message));

      const other = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Other' })).json().id;
      await refused(asAdmin(h, 'POST', `/v1/email-databases/${other}/templates`, { name: 'Kept', fromMessageId: message }), 404, 'not_found');
      const { token } = await ok(call('POST', '/invitations', { role: 'viewer' }), 201);
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: 'viewer@example.com', password: 'a-long-enough-password' } });
      const cookie = await signIn(h.app, 'viewer@example.com', 'a-long-enough-password');
      await refused(h.app.inject({ method: 'POST', url: `/v1/email-databases/${id}/templates`, headers: { cookie }, payload: { name: 'Kept', fromMessageId: message } }), 403, 'forbidden');
    });
  });

  describe('what a key may reach (EM-079, section 12 "Keys")', () => {
    const limit = (limits: object) => ok(call('PATCH', '', { keyLimits: limits }), 200);

    it('stops at its ceiling of different addresses, tells the team at four fifths, and names the ceiling', async () => {
      await limit({ addressesPerDay: 5, criticalAddressesPerDay: 2 });
      for (let n = 0; n < 3; n += 1) await ok(byKey('POST', '/messages', body({ to: `p${n}@example.com` })));
      expect(await h.ctx.db.$count(emailIncidents)).toBe(0);
      await ok(byKey('POST', '/messages', body({ to: 'p3@example.com' })));
      expect((await h.ctx.db.select().from(emailIncidents))[0]).toMatchObject({ kind: 'key_ceiling', subject: `${key.id} message`, figures: { reached: 4, ceiling: 5 } });
      await ok(byKey('POST', '/messages', body({ to: 'p4@example.com' })));
      const answer = await byKey('POST', '/messages', body({ to: 'p5@example.com' }));
      expect([answer.statusCode, answer.json().error.code, answer.json().error.details[0].path]).toEqual([429, 'rate_limit_exceeded', 'keyLimits.addressesPerDay']);
      expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
      // Somebody it wrote to already costs nothing more. Another key has its own count, and a person none.
      await ok(byKey('POST', '/messages', body({ to: 'P1@example.com' })));
      const other = await createCredential(h, projectId, 'secret', 'other');
      await ok(byKey('POST', '/messages', body({ to: 'p5@example.com' }), {}, other.secret));
      await ok(call('POST', '/messages', body({ to: 'p6@example.com' })));
      // Critical messages go on, to two more, and the team is told at half.
      await ok(byKey('POST', '/messages', body({ to: 'c1@example.com', critical: true })));
      expect((await h.ctx.db.select().from(emailIncidents)).map(({ subject }) => subject).sort()).toEqual([`${key.id} critical`, `${key.id} message`]);
      await ok(byKey('POST', '/messages', body({ to: 'c2@example.com', critical: true })));
      expect((await refused(byKey('POST', '/messages', body({ to: 'c3@example.com', critical: true })), 429, 'rate_limit_exceeded')).details![0]!.path).toBe('keyLimits.criticalAddressesPerDay');
    });

    it('sending 300 messages marked critical at once reaches no more people than the two ceilings allow', async () => {
      await limit({ addressesPerDay: 40, criticalAddressesPerDay: 10 });
      const answers = await Promise.all(Array.from({ length: 300 }, (_, n) => byKey('POST', '/messages', body({ to: `x${n}@example.com`, critical: true }))));
      expect(answers.filter(({ statusCode }) => statusCode === 202)).toHaveLength(50);
      expect(answers.filter(({ statusCode }) => statusCode === 429)).toHaveLength(250);
      expect(await h.ctx.db.$count(emailKeyReach)).toBe(50);
      expect(await messagesOf(h.ctx, id)).toHaveLength(50);
    });

    it('is limited to a number of messages a minute, each key by itself', async () => {
      const limited = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE: '10' });
      try {
        const project = await createProject(limited, 'Shop');
        const database = (await asAdmin(limited, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
        const [one, two] = [await createCredential(limited, project, 'secret', 'one'), await createCredential(limited, project, 'secret', 'two')];
        const answers = [];
        for (let n = 0; n < 11; n += 1) answers.push(await withKey(limited.app, one.secret, 'POST', `/v1/email-databases/${database}/messages`, body()));
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([...Array<number>(10).fill(202), 429]);
        expect(Number(answers.at(-1)!.headers['retry-after'])).toBeGreaterThan(0);
        expect((await withKey(limited.app, two.secret, 'POST', `/v1/email-databases/${database}/messages`, body())).statusCode).toBe(202);
        // A key may create email databases: another one gives it no more.
        const second = (await asAdmin(limited, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Second' })).json().id;
        expect((await withKey(limited.app, one.secret, 'POST', `/v1/email-databases/${second}/messages`, body())).statusCode).toBe(429);
      } finally {
        await limited.close();
      }
    });
  });

  describe('the log (EM-090 to EM-094)', () => {
    it('finds messages by address, user ID, message ID and provider ID, and by each filter, page after page', async () => {
      await connectFake(h.ctx, id);
      await call('POST', '/contacts', { address: 'ada@example.com', userId: 'user-1' });
      const ids: string[] = [];
      for (let n = 0; n < 7; n += 1) ids.push((await ok(byKey('POST', '/messages', body({ to: n < 3 ? 'Ada@example.com' : `p${n}@example.com`, labels: n % 2 ? ['odd'] : [] })))).id);
      await deliver(h.ctx);
      await ok(byKey('POST', '/messages', body({ to: 'waiting@example.com' })));
      const search = async (filter: object) => (await ok(call('POST', '/messages/search', filter), 200)).messages as { id: string; state: string }[];
      expect((await search({ address: 'ADA@example.com' })).map((one) => one.id)).toEqual([ids[2], ids[1], ids[0]]);
      expect(await search({ userId: 'user-1' })).toHaveLength(3);
      expect(await search({ messageId: ids[4] })).toHaveLength(1);
      expect((await search({ providerMessageId: (await read(ids[5]!)).providerMessageId! })).map((one) => one.id)).toEqual([ids[5]]);
      expect(await search({ label: 'odd' })).toHaveLength(3);
      expect(await search({ state: 'queued' })).toHaveLength(1);
      expect(await search({ state: 'accepted', stream: 'transactional' })).toHaveLength(7);
      expect(await search({ stream: 'marketing' })).toEqual([]);
      expect(await search({ from: new Date(Date.now() + 60_000).toISOString() })).toEqual([]);
      expect(await search({ address: 'nobody' })).toEqual([]);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await ok(call('POST', '/messages/search', { limit: 3, ...(cursor ? { cursor } : {}) }), 200);
        seen.push(...page.messages.map((one: { id: string }) => one.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toHaveLength(8);
      expect(new Set(seen).size).toBe(8);
      await refused(call('POST', '/messages/search', { cursor: 'nonsense' }), 400, 'validation_failed');
    });

    it('rebuilds what was sent, with the links that act for the recipient inert, and returns no working one anywhere (EM-092)', async () => {
      const marketing = { en: { format: 'blocks', subject: 'News {{unsubscribe_url}}', preheader: 'p', markdown: 'Hi {{first_name}} [read](https://shop.example/a) {{unsubscribe_url}}' } };
      const { senderId } = await connectFake(h.ctx, id);
      const { messages: [test] } = await ok(call('POST', '/tests', { to: ['ada@example.com'], content: marketing, kind: 'marketing', senderId }));
      await deliver(h.ctx);
      expect(fake.accepted[0]!.text).toMatch(/\/e\/u\/[\w.-]+/);
      expect(fake.accepted[0]!.subject).toMatch(/\/e\/u\/[\w.-]+/);
      const shown = await ok(call('GET', `/messages/${test.id}/content`), 200);
      expect(shown.content.html).toContain('https://shop.example/a');
      expect(shown.content.text).toContain('https://preview.invalid/unsubscribe');
      const answers = [JSON.stringify(shown), (await call('GET', `/messages/${test.id}`)).body, (await call('POST', '/messages/search', {})).body, (await byKey('GET', `/messages/${test.id}/content`)).body];
      for (const answer of answers) expect(answer).not.toMatch(/\/e\/[upc]\//);
      await refused(call('GET', '/messages/msg_nobody/content'), 404, 'not_found');
    });

    it('sends a transactional message again as a new one that names the first (EM-093)', async () => {
      await connectFake(h.ctx, id);
      const first = await ok(byKey('POST', '/messages', body({ attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello').toString('base64') }], labels: ['receipt'], name: 'Ada' })));
      await refused(byKey('POST', `/messages/${first.id}/resend`), 409, 'sending_state_conflict');
      await deliver(h.ctx);
      const header = { 'idempotency-key': 'again' };
      const again = await ok(byKey('POST', `/messages/${first.id}/resend`, undefined, header));
      expect(await ok(byKey('POST', `/messages/${first.id}/resend`, undefined, header))).toEqual(again);
      await deliver(h.ctx);
      const [one, two] = fake.accepted;
      expect({ ...two, reference: '' }).toEqual({ ...one, reference: '' });
      expect(await read(again.id)).toMatchObject({ resendOf: first.id, labels: ['receipt'], state: 'accepted' });
      await h.ctx.db.execute(sql`update email_messages set content_removed_at = now(), inline_content = null, values = null where id = ${first.id}`);
      await refused(byKey('POST', `/messages/${first.id}/resend`), 409, 'sending_state_conflict');
      expect(await ok(call('GET', `/messages/${first.id}/content`), 200)).toEqual({ removedAt: expect.any(String), notStored: false, content: null });
    });
  });

  describe('tests (EM-442, EM-152)', () => {
    it('are one message for each address, marked, bound to the stream they are for, counted nowhere, with links that change nothing', async () => {
      const { senderId, connectionId } = await connectFake(h.ctx, id, { streams: ['marketing'] });
      const marketing = { en: { format: 'blocks', subject: 'News for {{first_name}}', preheader: 'p', markdown: 'Hi' } };
      const { messages } = await ok(call('POST', '/tests', { to: ['a@example.com', 'A@example.com', 'b@example.com'], content: marketing, kind: 'marketing', senderId }));
      expect(messages.map(({ to }: { to: string }) => to)).toEqual(['A@example.com', 'b@example.com']);
      await deliver(h.ctx);
      expect(fake.accepted.map(({ subject }) => subject)).toEqual(['[Test] News for Ada', '[Test] News for Ada']);
      expect(fake.accepted[0]!.headers.map(({ name }) => name)).toEqual(['List-Unsubscribe', 'List-Unsubscribe-Post']);
      const { databaseOfLinkToken, readLinkToken } = await import('../../src/services/email/public-tokens.js');
      const { databaseRow } = await import('../setup/mail.js');
      const token = /\/e\/u\/([\w.-]+)>/.exec(fake.accepted[0]!.headers[0]!.value)![1]!;
      expect(databaseOfLinkToken(token)).toBe(id);
      expect(readLinkToken(await databaseRow(h.ctx, id), 'unsubscribe', token)!.test).toBe(true);
      expect((await messagesOf(h.ctx, id))[0]).toMatchObject({ sendingKind: 'test', connectionId });
      expect((await h.ctx.db.execute(sql`select count(*)::int as n from email_counters`)).rows).toEqual([{ n: 0 }]);
      expect((await h.ctx.db.select().from(emailActivity)).filter(({ kind }) => kind === 'test_sent')).toMatchObject([{ details: { messages: 2 } }]);
    });

    it('go from a key to members of the project only, and to fifty people a day in all', async () => {
      await refused(byKey('POST', '/tests', { to: ['stranger@example.com'], content }), 403, 'insufficient_scope');
      const { messages } = await ok(byKey('POST', '/tests', { to: ['ADMIN@inlet.test'], content, values: { order: 'x' } }));
      expect(messages).toHaveLength(1);
      for (let n = 0; n < 9; n += 1) await ok(call('POST', '/tests', { to: Array.from({ length: 5 }, (_, k) => `t${n}-${k}@example.com`), content }));
      await refused(call('POST', '/tests', { to: Array.from({ length: 5 }, (_, k) => `z${k}@example.com`), content }), 409, 'email_limit_reached');
      await ok(call('POST', '/tests', { to: Array.from({ length: 4 }, (_, k) => `z${k}@example.com`), content }));
      await refused(call('POST', '/tests', { to: Array.from({ length: 6 }, (_, k) => `z${k}@example.com`), content }), 400, 'validation_failed');
    });

    it('try the draft of a template with its examples, or a version', async () => {
      await receipt();
      await ok(call('PATCH', '/templates/receipt', { revision: 0, content: { en: { subject: 'Draft {{value.order}}', preheader: 'p', markdown: 'x' } } }), 200);
      const [draft] = (await ok(call('POST', '/tests', { to: ['a@example.com'], template: 'receipt' }))).messages;
      const [version] = (await ok(call('POST', '/tests', { to: ['a@example.com'], template: 'receipt', version: 1, language: 'fr' }))).messages;
      expect((await ok(call('GET', `/messages/${draft.id}/content`), 200)).content.subject).toBe('Draft A');
      expect((await ok(call('GET', `/messages/${version.id}/content`), 200)).content.subject).toBe('Reçu A');
    });
  });
});
