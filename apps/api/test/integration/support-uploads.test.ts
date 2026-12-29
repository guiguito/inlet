import { setTimeout } from 'node:timers/promises';
import { GetObjectTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientAttachment } from '@inlet/shared/support-core';
import { storagePurgeQueue, supportAttachments, supportConversations, supportDatabases, supportDevices, supportEntries, users } from '../../src/db/schema.js';
import { BOUND_TAG_VALUE, PENDING_TAG } from '../../src/lib/storage.js';
import { requireSupportDatabase, type Principal } from '../../src/services/access.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import type { Owner } from '../../src/services/support/live.js';
import { appendEntry, releaseEntry, type NewEntry } from '../../src/services/support/timeline.js';
import { attachmentFor, memberKey, pruneUploads, uploadForTeam } from '../../src/services/support/uploads.js';
import { asAdmin, errorCode } from '../setup/api.js';
import { TEST_BUCKET } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import * as images from '../setup/images.js';
import { message, setupSupport, type Proof, type SupportSetup } from '../setup/support.js';

/** Images in conversations (Customer Support SU-004, SU-030, SU-031, SU-036 to SU-038, 7.1). */

const HOUR = 3_600_000;

describe('images in a support conversation', () => {
  let h: Harness;
  let s: SupportSetup;
  let client: SupportSetup['client'];
  let picture: Buffer;

  beforeAll(async () => {
    h = await createHarness();
    picture = await images.png(60, 40);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    s = await setupSupport(h);
    client = s.client;
  });

  const rows = () => h.ctx.db.select().from(supportAttachments);
  const queued = async () => (await h.ctx.db.select().from(storagePurgeQueue)).map((row) => row.storageKey).sort();
  const keyOf = (id: string) => `attachments/${id}.webp`;
  /** Uploads an image, and says as whom to go on. */
  const upload = async (proof: Proof = {}, name?: string): Promise<{ attachment: ClientAttachment; proof: Proof }> => {
    const response = await s.upload(picture, proof, name);
    if (response.statusCode !== 201) throw new Error(`uploading: ${response.statusCode} ${response.body}`);
    const { attachment, participantSecret } = response.json();
    return { attachment, proof: participantSecret ? { secret: participantSecret } : proof };
  };
  const get = (id: string, proof: Proof) => client('GET', `/attachments/${id}`, undefined, proof);
  const send = (conversationId: string, attachmentIds: string[], proof: Proof) => client('POST', `/conversations/${conversationId}/messages`, message('Look', { attachmentIds }), proof);
  const age = (ms: number) => h.ctx.db.update(supportAttachments).set({ createdAt: new Date(Date.now() - ms) });
  const user = (id: string): Owner => ({ databaseId: s.databaseId, kind: 'user', id });
  const admin = async () => ({ kind: 'user', userId: (await h.ctx.db.select({ id: users.id }).from(users))[0]!.id }) as Extract<Principal, { kind: 'user' }>;
  const code = (work: Promise<unknown>) => work.then(() => 'no error', (error: { code?: string }) => error.code);

  /** An entry of the team that carries an image one of its members uploaded. */
  const teamEntry = async (conversationId: string, owner: Owner, kind: 'reply' | 'note', leavesAt: Date) => {
    const principal = await admin();
    const access = await requireSupportDatabase(h.ctx.db, principal, s.databaseId, 'creator');
    const attachment = await uploadForTeam(h.ctx, access, principal.userId, picture, 'answer.png');
    const text = { author: { kind: 'user', id: principal.userId } as const, authorName: 'Ada', text: 'See', markdown: 'See', limit: 100, attachments: { ownerKey: memberKey(principal.userId), ids: [attachment.id] } };
    const entry: NewEntry = kind === 'note' ? { ...text, kind } : { ...text, kind, leavesAt };
    const written = await s.asTeam(conversationId, owner, async (tx, conversation) => {
      const row = await appendEntry(tx, conversation, entry);
      if (kind === 'reply') await releaseEntry(tx, conversation, row.id, new Date());
      return row;
    });
    return { attachment, entryId: written.id };
  };

  async function tagOf(key: string): Promise<string | undefined> {
    const s3 = new S3Client({ region: 'us-east-1', endpoint: h.ctx.env.INLET_S3_ENDPOINT!, forcePathStyle: true, credentials: { accessKeyId: h.ctx.env.INLET_S3_ACCESS_KEY_ID, secretAccessKey: h.ctx.env.INLET_S3_SECRET_ACCESS_KEY } });
    try {
      return (await s3.send(new GetObjectTaggingCommand({ Bucket: TEST_BUCKET, Key: key }))).TagSet?.find((tag) => tag.Key === PENDING_TAG.key)?.Value;
    } finally {
      s3.destroy();
    }
  }

  describe('uploading', () => {
    it('makes a device with the first one, whose secret the message then uses (SU-031)', async () => {
      const { attachment, proof } = await upload();
      expect(proof.secret).toMatch(/^isp_[\w-]{43}$/);
      expect(attachment).toEqual({ id: expect.stringMatching(/^sat_/), name: 'screenshot.png', type: 'image/webp', bytes: expect.any(Number), width: 60, height: 40 });
      expect((await h.ctx.db.select().from(supportDevices))[0]!.lastUsedAt).toBeNull();
      const { conversation, entry, participantSecret } = await s.openAs(proof, message('Look', { attachmentIds: [attachment.id] }));
      expect(participantSecret).toBeNull();
      expect(entry.attachments).toEqual([attachment]);
      expect(conversation.lastEntry).toEqual(entry);
      expect((await client('GET', `/conversations/${conversation.id}`, undefined, proof)).json().entries[0].attachments).toEqual([attachment]);
      expect(await h.ctx.db.$count(supportDevices)).toBe(1);
      expect((await s.upload(picture, proof)).json().participantSecret).toBeNull();
    });

    it('stores it encoded again, without its metadata (SU-038)', async () => {
      const source = await sharp(picture).withExif({ IFD0: { Copyright: 'WHERE-I-LIVE' } }).png().toBuffer();
      expect((await sharp(source).metadata()).exif).toBeDefined();
      const uploaded = await s.upload(source);
      const proof = { secret: uploaded.json().participantSecret as string };
      const id: string = uploaded.json().attachment.id;
      await s.openAs(proof, message('Look', { attachmentIds: [id] }));
      const answer = await get(id, proof);
      expect(answer.statusCode, answer.body).toBe(200);
      const stored = await sharp(answer.rawPayload).metadata();
      expect([stored.format, stored.width, stored.height, stored.exif]).toEqual(['webp', 60, 40, undefined]);
      expect(answer.rawPayload.includes('WHERE-I-LIVE')).toBe(false);
      expect((await rows())[0]).toMatchObject({ declaredType: 'image/png', storedType: 'image/webp', bytes: answer.rawPayload.length, storageKey: keyOf(id) });
    });

    it('refuses what is no image with the codes of a feedback screenshot, and makes no device', async () => {
      for (const [file, refusal] of [[Buffer.from('%PDF-1.7 not an image'), 'unsupported_image_format'], [await images.animatedWebp(), 'animated_image_rejected'], [Buffer.alloc(0), 'unsupported_image_format']] as const) {
        expect(errorCode(await s.upload(file, {}, 'x.png'))).toBe(refusal);
      }
      expect(errorCode(await client('POST', '/uploads', { file: 'x' }))).toBe('unsupported_media_type');
      expect([await h.ctx.db.$count(supportDevices), await rows()]).toEqual([0, []]);
    });

    it('keeps a name readable, and one line', async () => {
      expect((await upload({}, 'a\tb\u0001c.png')).attachment.name).toBe('a b c.png');
      expect((await upload({}, '😀'.repeat(300))).attachment.name).toBe('😀'.repeat(200));
    });

    it('is out of the reach of the rule that deletes what was only begun', async () => {
      const { attachment } = await upload();
      expect(await tagOf(keyOf(attachment.id))).toBe(BOUND_TAG_VALUE);
    });

    it('asks for a token where the database does (SU-034)', async () => {
      await asAdmin(h, 'PATCH', s.base, { userTokensRequired: true });
      expect(errorCode(await s.upload(picture))).toBe('user_token_required');
      expect((await s.upload(picture, { token: await s.token('a') })).json().participantSecret).toBeNull();
    });
  });

  describe('sending', () => {
    it('takes an image of its owner only, once, within the hour', async () => {
      const mine = await upload();
      const theirs = await upload();
      const { conversation } = await s.openAs(mine.proof);
      const before = await h.ctx.db.$count(supportEntries);
      expect(errorCode(await send(conversation.id, [theirs.attachment.id], mine.proof))).toBe('attachment_not_found');
      expect(errorCode(await send(conversation.id, [mine.attachment.id, 'sat_nothing'], mine.proof))).toBe('attachment_not_found');
      expect(errorCode(await client('POST', '/conversations', message('No proof', { attachmentIds: [mine.attachment.id] })))).toBe('attachment_not_found');
      await age(HOUR + 1_000);
      expect(errorCode(await send(conversation.id, [mine.attachment.id], mine.proof))).toBe('attachment_not_found');
      // Nothing of a refused message stays.
      expect(await h.ctx.db.$count(supportEntries)).toBe(before);
      await age(HOUR - 60_000);
      expect((await send(conversation.id, [mine.attachment.id], mine.proof)).statusCode).toBe(201);
      expect(errorCode(await send(conversation.id, [mine.attachment.id], mine.proof))).toBe('attachment_not_found');
    });

    it('does not take one user’s image in another database for the same user ID', async () => {
      const token = await s.token('a');
      const { attachment } = await upload({ token });
      const other = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).json().id;
      await h.ctx.db.update(supportAttachments).set({ supportDatabaseId: other });
      expect(errorCode(await client('POST', '/conversations', message('Look', { attachmentIds: [attachment.id] }), { token }))).toBe('attachment_not_found');
      expect(errorCode(await client('DELETE', `/uploads/${attachment.id}`, undefined, { token }))).toBe('attachment_not_found');
    });

    it('takes five, and refuses a sixth (SU-036)', async () => {
      const first = await upload();
      const ids = [first.attachment.id];
      while (ids.length < 6) ids.push((await upload(first.proof)).attachment.id);
      expect(errorCode(await client('POST', '/conversations', message('Six', { attachmentIds: ids }), first.proof))).toBe('validation_failed');
      const { entry } = await s.openAs(first.proof, message('Five', { attachmentIds: ids.slice(0, 5) }));
      expect(entry.attachments.map(({ id }) => id)).toEqual(ids.slice(0, 5));
    });

    it('shows them in the order the message names them, not the one they were uploaded in', async () => {
      const first = await upload();
      const ids = [first.attachment.id, (await upload(first.proof)).attachment.id, (await upload(first.proof)).attachment.id].reverse();
      // Named twice, an image is shown once, where it came first.
      const { conversation, entry } = await s.openAs(first.proof, message('Then', { attachmentIds: [...ids, ids[0]] }));
      const read = (await client('GET', `/conversations/${conversation.id}`, undefined, first.proof)).json();
      const list = (await client('GET', '/conversations', undefined, first.proof)).json();
      for (const shown of [entry, read.entries[0], list.conversations[0].lastEntry]) expect(shown.attachments.map(({ id }: ClientAttachment) => id)).toEqual(ids);
    });

    it('gives one of two messages the image both name at once', async () => {
      const a = await upload();
      const b = await upload(a.proof);
      const { conversation } = await s.openAs(a.proof);
      const ids = [a.attachment.id, b.attachment.id];
      const answers = await Promise.all([ids, [...ids].reverse()].map((each) => send(conversation.id, each, a.proof)));
      expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([201, 404]);
    });

    it('goes with the message that opens another conversation (SU-013)', async () => {
      const { attachment, proof } = await upload();
      const { conversation } = await s.openAs(proof);
      await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 24 * HOUR) });
      const answer = (await send(conversation.id, [attachment.id], proof)).json();
      expect(answer).toMatchObject({ continues: conversation.id, entry: { attachments: [attachment] } });
    });
  });

  describe('a message sent again (SU-037)', () => {
    it('finds its images where the first attempt put them, in whatever order, and is another message with others', async () => {
      const a = await upload();
      const b = await upload(a.proof);
      const c = await upload(a.proof);
      const body = message('Look', { attachmentIds: [a.attachment.id, b.attachment.id] });
      const first = await s.openAs(a.proof, body);
      expect(await s.openAs(a.proof, { ...body, attachmentIds: [b.attachment.id, a.attachment.id] })).toEqual(first);
      for (const attachmentIds of [[], [a.attachment.id], [a.attachment.id, c.attachment.id]]) {
        expect(errorCode(await client('POST', '/conversations', { ...body, attachmentIds }, a.proof))).toBe('message_id_reused');
      }
      const next = message('More', { attachmentIds: [c.attachment.id] });
      const path = `/conversations/${first.conversation.id}/messages`;
      const sent = await client('POST', path, next, a.proof);
      expect((await client('POST', path, next, a.proof)).json()).toEqual(sent.json());
      expect(await h.ctx.db.$count(supportEntries)).toBe(2);
    });

    it('finds them after signing in, and takes the images not sent yet along (SU-033)', async () => {
      const sent = await upload();
      const waiting = await upload(sent.proof);
      const body = message('Look', { attachmentIds: [sent.attachment.id] });
      const first = await s.openAs(sent.proof, body);
      const both = { ...sent.proof, token: await s.token('u-1') };
      expect((await s.openAs(both, body)).entry).toEqual(first.entry);
      expect((await rows()).map(({ ownerKey }) => ownerKey)).toEqual(['u:u-1', 'u:u-1']);
      expect((await send(first.conversation.id, [waiting.attachment.id], { token: both.token })).statusCode).toBe(201);
      expect((await get(sent.attachment.id, { token: both.token })).statusCode).toBe(200);
    });

    it('hands over the image of a device that has no conversation yet', async () => {
      const { attachment, proof } = await upload();
      const token = await s.token('u-1');
      expect((await client('GET', '/conversations', undefined, { ...proof, token })).statusCode).toBe(200);
      expect((await s.openAs({ token }, message('Look', { attachmentIds: [attachment.id] }))).entry.attachments).toEqual([attachment]);
    });

    it('takes along what a lost device had uploaded, to the device that repeats its first message', async () => {
      const body = message('First');
      const lost = await s.openAs({}, body);
      const [device] = await h.ctx.db.select().from(supportDevices);
      const other = await upload();
      await h.ctx.db.update(supportAttachments).set({ ownerKey: `d:${device!.id}` });
      expect((await s.openAs(other.proof, body)).entry.id).toBe(lost.entry.id);
      expect((await send(lost.conversation.id, [other.attachment.id], other.proof)).statusCode).toBe(201);
    });
  });

  describe('reading', () => {
    it('serves the requester an image of their message and of a reply they can read, as a download', async () => {
      const token = await s.token('a');
      const { attachment } = await upload({ token });
      const { conversation } = await s.openAs({ token }, message('Look', { attachmentIds: [attachment.id] }));
      const released = await teamEntry(conversation.id, user('a'), 'reply', new Date(Date.now() - 1));
      expect((await client('GET', `/conversations/${conversation.id}`, undefined, { token })).json().entries[1].attachments).toEqual([released.attachment]);
      for (const { id } of [attachment, released.attachment]) {
        const answer = await get(id, { token });
        expect(answer.statusCode).toBe(200);
        expect(answer.headers).toMatchObject({
          'content-type': 'image/webp',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${id}.webp"`,
          'access-control-allow-origin': '*',
        });
        expect((await sharp(answer.rawPayload).metadata()).width).toBe(60);
      }
    });

    it('answers for a note, a reply on its way, another person and nothing at all alike (SU-039)', async () => {
      const token = await s.token('a');
      const { attachment, proof } = await upload();
      await s.openAs(proof, message('Theirs', { attachmentIds: [attachment.id] }));
      const { conversation } = await s.openAs({ token });
      const note = await teamEntry(conversation.id, user('a'), 'note', new Date());
      const leaving = await teamEntry(conversation.id, user('a'), 'reply', new Date(Date.now() + HOUR));
      const unused = await upload({ token });
      const answer = async (id: string, as: Proof) => {
        const { statusCode, headers: { date: _date, ...headers }, body } = await get(id, as);
        return { statusCode, headers, body };
      };
      const nothing = await answer('sat_nothing', { token });
      expect(nothing).toMatchObject({ statusCode: 404, headers: { 'cache-control': 'no-store' } });
      expect(JSON.parse(nothing.body).error.code).toBe('attachment_not_found');
      for (const id of [note.attachment.id, leaving.attachment.id, attachment.id, unused.attachment.id, 'x'.repeat(3_000)]) expect(await answer(id, { token })).toEqual(nothing);
      expect(await answer(attachment.id, {})).toEqual(nothing);
      const all = (await client('GET', `/conversations/${conversation.id}`, undefined, { token })).body;
      for (const id of [note.attachment.id, leaving.attachment.id]) expect(all).not.toContain(id);
    });

    it('serves the team every image of an entry, and nobody else', async () => {
      const token = await s.token('a');
      const { conversation } = await s.openAs({ token });
      const note = await teamEntry(conversation.id, user('a'), 'note', new Date());
      const unused = await upload({ token });
      const principal = await admin();
      expect(await attachmentFor(h.ctx, { principal }, note.attachment.id)).toMatchObject({ entryId: note.entryId, supportDatabaseId: s.databaseId });
      expect(await code(attachmentFor(h.ctx, { principal }, unused.attachment.id))).toBe('attachment_not_found');
      const [stranger] = await h.ctx.db.insert(users).values({ id: 'usr_stranger', email: 'stranger@inlet.test', passwordHash: 'x', displayName: 'Stranger' }).returning();
      expect(await code(attachmentFor(h.ctx, { principal: { ...principal, userId: stranger!.id } }, note.attachment.id))).toBe('attachment_not_found');
    });
  });

  describe('taking one back', () => {
    it('removes an image of its owner that no message holds, and queues its file', async () => {
      const mine = await upload();
      const sent = await upload(mine.proof);
      const theirs = await upload();
      await s.openAs(mine.proof, message('Look', { attachmentIds: [sent.attachment.id] }));
      const remove = (id: string, proof: Proof) => client('DELETE', `/uploads/${id}`, undefined, proof);
      for (const [id, proof] of [[theirs.attachment.id, mine.proof], [sent.attachment.id, mine.proof], [mine.attachment.id, {}]] as const) expect(errorCode(await remove(id, proof))).toBe('attachment_not_found');
      expect(await queued()).toEqual([]);
      expect((await remove(mine.attachment.id, mine.proof)).statusCode).toBe(204);
      expect(await queued()).toEqual([keyOf(mine.attachment.id)]);
      expect(errorCode(await remove(mine.attachment.id, mine.proof))).toBe('attachment_not_found');
      expect(await runPurgeBatch(h.ctx)).toBe(1);
      expect(await h.ctx.storage.get(keyOf(mine.attachment.id))).toBeNull();
    });
  });

  describe('pruneUploads', () => {
    const later = (ms: number) => new Date(Date.now() + ms);

    it('removes two hours later what no message holds, and queues its file', async () => {
      const unused = await upload();
      const sent = await upload(unused.proof);
      await s.openAs(unused.proof, message('Look', { attachmentIds: [sent.attachment.id] }));
      expect(await pruneUploads(h.ctx, new Date())).toBe(0);
      expect(await pruneUploads(h.ctx, later(2 * HOUR))).toBe(1);
      expect((await rows()).map(({ id }) => id)).toEqual([sent.attachment.id]);
      expect(await queued()).toEqual([keyOf(unused.attachment.id)]);
    });

    it('removes a day later a device that opened nothing, and no other', async () => {
      const idle = await upload();
      const writer = await upload();
      await s.openAs(writer.proof);
      const claimed = await upload();
      const token = await s.token('u-1');
      await client('GET', '/conversations', undefined, { ...claimed.proof, token });
      await pruneUploads(h.ctx, later(2 * HOUR));
      expect(await h.ctx.db.$count(supportDevices)).toBe(3);
      expect(await pruneUploads(h.ctx, later(25 * HOUR))).toBe(1);
      expect(await h.ctx.db.$count(supportDevices)).toBe(2);
      expect((await client('GET', '/conversations', undefined, writer.proof)).json().conversations).toHaveLength(1);
      // A claimed one is what tells its user's secret from an invented one.
      expect((await client('GET', '/conversations', undefined, { ...claimed.proof, token })).statusCode).toBe(200);
      // For 30 days: its row holds a user ID (R28).
      expect(await pruneUploads(h.ctx, later(29 * 24 * HOUR))).toBe(0);
      expect(await pruneUploads(h.ctx, later(31 * 24 * HOUR))).toBe(1);
      expect((await h.ctx.db.select().from(supportDevices)).map(({ claimedAt }) => claimedAt)).toEqual([null]);
      expect(errorCode(await s.upload(picture, idle.proof))).toBe('participant_invalid');
    });

    it('takes them all, however many one address made since the last time (SU-041)', async () => {
      await h.ctx.db.execute(sql`
        insert into support_devices (id, support_database_id, secret_hash, created_at)
        select 'sdv_' || i, ${s.databaseId}, 'hash ' || i, now() - interval '2 days' from generate_series(1, 2500) i`);
      expect(await pruneUploads(h.ctx, new Date())).toBe(2_500);
      expect(await h.ctx.db.$count(supportDevices)).toBe(0);
    });

    it('leaves a device that has an image it may still send', async () => {
      const { proof } = await upload();
      await h.ctx.db.update(supportDevices).set({ createdAt: new Date(Date.now() - 48 * HOUR) });
      expect(await pruneUploads(h.ctx, new Date())).toBe(0);
      expect((await upload(proof)).attachment.id).toMatch(/^sat_/);
    });

    it('neither removes nor waits for a device that is opening its first conversation', async () => {
      await upload();
      const [device] = await h.ctx.db.select().from(supportDevices);
      await h.ctx.db.transaction(async (tx) => {
        await tx.select().from(supportDevices).where(eq(supportDevices.id, device!.id)).for('share');
        const pruned = await Promise.race([pruneUploads(h.ctx, later(25 * HOUR)), setTimeout(3_000, 'waits')]);
        // The image alone.
        expect(pruned).toBe(1);
      });
      expect(await h.ctx.db.$count(supportDevices)).toBe(1);
    });
  });

  describe('deletion (SU-004)', () => {
    it('counts the images of conversations, and queues every file with the database, and with its project', async () => {
      const inside = await setupSupport(h);
      for (const setup of [s, inside]) {
        await h.ctx.db.delete(storagePurgeQueue);
        const first = (await setup.upload(picture)).json();
        const proof = { secret: first.participantSecret as string };
        const unused = (await setup.upload(picture, proof)).json();
        await setup.openAs(proof, message('Look', { attachmentIds: [first.attachment.id] }));
        expect((await asAdmin(h, 'GET', `${setup.base}/deletion-impact`)).json()).toMatchObject({ conversations: 1, attachments: 1 });
        const removed = setup === s ? await asAdmin(h, 'DELETE', s.base, { confirm: 'Support' }) : await asAdmin(h, 'DELETE', `/v1/projects/${inside.projectId}`);
        expect(removed.statusCode, removed.body).toBe(200);
        expect(await queued()).toEqual([keyOf(first.attachment.id), keyOf(unused.attachment.id)].sort());
      }
      expect(await rows()).toEqual([]);
    });

    it('refuses an upload whose database went, with its files, before the end', async () => {
      const real = h.ctx.storage.markBound;
      h.ctx.storage.markBound = async function (key) {
        await asAdmin(h, 'DELETE', s.base, { confirm: 'Support' });
        await runPurgeBatch(h.ctx);
        return real.call(this, key);
      };
      try {
        expect(errorCode(await s.upload(picture))).toBe('support_database_inaccessible');
      } finally {
        h.ctx.storage.markBound = real;
      }
    });

    it('refuses what arrives while the database is being deleted, and never fails on it', async () => {
      const { secret } = (await upload()).proof;
      const token = await s.token('a');
      const waiting = await h.ctx.db.transaction(async (tx) => {
        await tx.delete(supportDatabases).where(eq(supportDatabases.id, s.databaseId));
        const calls = [{}, { secret: secret! }, { token }].flatMap((proof) => [client('POST', '/conversations', message(), proof), s.upload(picture, proof)]);
        for (let tries = 0; tries < 300; tries++) {
          const { rows: blocked } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
          if (blocked.length >= 5) break;
          await setTimeout(10);
        }
        return { calls };
      });
      for (const answer of await Promise.all(waiting.calls)) expect(['support_database_inaccessible', 'participant_invalid']).toContain(errorCode(answer));
    });
  });
});
