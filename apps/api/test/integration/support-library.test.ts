import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientRead } from '@inlet/shared/support-core';
import { supportActivity, supportConversationTags, supportMembers, supportSavedReplies, supportTags } from '../../src/db/schema.js';
import { recordSupportActivity, SUPPORT_ACTIVITY_KINDS, supportActivityWords } from '../../src/services/support/activity.js';
import { deleteTag, replyName } from '../../src/services/support/library.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, everyClientAnswer, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** Tags, saved replies, the names people are shown and the activity log: SU-083, SU-086, SU-087, SU-134. */

describe('the library of a support database', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let id: string;
  let secret: string;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    ana = await addMember(h, s, 'ana');
    const opened = await s.openAs();
    [id, secret] = [opened.conversation.id, opened.participantSecret!];
  });

  const byKey = (key: string): Call => (method, path, body) => withKey(h.app, key, method, `${s.base}${path}`, body);
  const byAdmin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const tag = (name: string, of = id) => ok(ana.call('PATCH', `/conversations/${of}`, { tags: { add: [name] } }));
  const listTags = async () => (await ok(ana.call('GET', '/tags'))).tags as { id: string; name: string; color: string; conversations: number }[];
  const conversation = (of = id) => ok(ana.call('GET', `/conversations/${of}`));
  const activity = async () => (await ok(ana.call('GET', '/activity'))).activity as { id: number; kind: string; summary: string; actor: { kind: string; id: string; name: string } | null; subjectId: string | null; details: Record<string, unknown> }[];
  const answerTo = (over: object = {}) => ({ name: 'Refund', shortcut: 'refund', texts: { en: 'Hi {{name | "there"}}' }, ...over });
  const save = (over: object = {}) => ana.call('POST', '/saved-replies', answerTo(over));
  const listReplies = async () => (await ok(ana.call('GET', '/saved-replies'))).savedReplies;
  /** Until a transaction waits for a lock. */
  const blocked = async () => {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('nothing waited');
  };

  describe('tags (SU-087)', () => {
    it('are created with a name and a colour, or as they are used, and are listed with their conversations', async () => {
      const made = await ok(ana.call('POST', '/tags', { name: ' Billing\n', color: 'red' }));
      expect(made).toMatchObject({ id: expect.stringMatching(/^tag_/), name: 'Billing', color: 'red', conversations: 0 });
      await tag('billing');
      await tag('iOS');
      expect(await listTags()).toEqual([{ ...made, conversations: 1 }, expect.objectContaining({ name: 'iOS', conversations: 1 })]);
      expect(errorCode(await ana.call('POST', '/tags', { name: 'BILLING' }))).toBe('name_conflict');
      for (const body of [{ name: ' ' }, { name: 'x'.repeat(51) }, { name: 'a', color: 'pink' }, {}]) expect(errorCode(await ana.call('POST', '/tags', body)), JSON.stringify(body)).toBe('validation_failed');
      expect(await listTags()).toHaveLength(2);
    });

    it('are renamed everywhere, and never to the name of another whatever its case', async () => {
      await tag('Billing');
      await tag('iOS');
      const [billing] = await listTags();
      const patch = (body: object, of = billing!.id) => ana.call('PATCH', `/tags/${of}`, body);
      expect(await ok(patch({ name: 'BILLING' }))).toMatchObject({ name: 'BILLING', color: billing!.color, conversations: 1 });
      expect(await ok(patch({ name: 'Payments', color: 'teal' }))).toMatchObject({ id: billing!.id, name: 'Payments', color: 'teal' });
      const read = await conversation();
      expect(read.tags).toEqual([expect.objectContaining({ name: 'iOS' }), { id: billing!.id, name: 'Payments', color: 'teal' }]);
      expect(read.entries.filter((entry: { kind: string }) => entry.kind === 'activity').map((entry: { activity: { details: object } }) => entry.activity.details)).toMatchObject([{ name: 'Payments' }, { name: 'iOS' }]);
      expect((await ok(ana.call('GET', '/conversations?view=all&tag=payments'))).conversations).toHaveLength(1);
      expect(errorCode(await patch({ name: 'ios' }))).toBe('name_conflict');
      expect(errorCode(await patch({}))).toBe('validation_failed');
      expect(errorCode(await patch({ name: 'x' }, 'tag_none'))).toBe('not_found');
      await tag('Billing');
      expect((await listTags()).map(({ name }) => name)).toEqual(['Billing', 'iOS', 'Payments']);
    });

    it('cannot be more than the deployment allows, also when two are created at once (SU-005)', async () => {
      await h.ctx.db.insert(supportTags).values(Array.from({ length: 199 }, (_, i) => ({ id: `tag_${i}`, supportDatabaseId: s.databaseId, name: `t${i}`, nameKey: `t${i}`, color: 'gray' as const })));
      const answers = await Promise.all([ana.call('POST', '/tags', { name: 'a' }), ana.call('POST', '/tags', { name: 'b' })]);
      expect(answers.map((answer) => (answer.statusCode < 300 ? 'made' : errorCode(answer))).toSorted()).toEqual(['made', 'support_limit_reached']);
      // One that is there is said to be there, and not that there is no room.
      expect(errorCode(await ana.call('POST', '/tags', { name: 'T1' }))).toBe('name_conflict');
    });

    it('are taken from every conversation and saved reply when deleted, saying how many conversations, and logged without the name (SU-134)', async () => {
      const other = (await s.openAs({ secret })).conversation.id;
      await tag('Billing');
      await tag('Billing', other);
      await tag('iOS');
      const [billing, ios] = await listTags();
      await ok(save({ tagIds: [billing!.id, ios!.id] }));
      expect(await ok(ana.call('DELETE', `/tags/${billing!.id}`))).toEqual({ conversations: 2 });
      expect(await listTags()).toEqual([ios]);
      const read = await conversation();
      expect(read.tags).toMatchObject([{ name: 'iOS' }]);
      // The timeline still says what was done, by the last name it had when it was written.
      expect(read.entries.at(1).activity).toMatchObject({ kind: 'tag_added', details: { name: 'Billing' } });
      expect((await listReplies())[0].tagIds).toEqual([ios!.id]);
      expect((await activity())[0]).toMatchObject({ kind: 'tag_deleted', subjectId: billing!.id, details: { conversations: 2 }, actor: { kind: 'user', id: ana.id }, summary: 'A tag was deleted, and taken from 2 conversations.' });
      expect(errorCode(await ana.call('DELETE', `/tags/${billing!.id}`))).toBe('not_found');
    });

    it('are deleted from thousands of conversations while one is being changed, and nobody else waits', async () => {
      await tag('Billing');
      await tag('Last');
      const billing = (await listTags())[0]!;
      await h.ctx.db.execute(sql`
        insert into support_conversations (id, support_database_id, number, subject, source) select 'cnv_x' || i, ${s.databaseId}, 1000 + i, 'x', 'app' from generate_series(1, 12000) i`);
      await h.ctx.db.execute(sql`insert into support_conversation_tags (conversation_id, tag_id) select 'cnv_x' || i, ${billing.id} from generate_series(1, 12000) i`);
      expect((await listTags())[0]!.conversations).toBe(12_001);
      let deletion: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.delete(supportConversationTags).where(eq(supportConversationTags.conversationId, 'cnv_x7'));
        deletion = ana.call('DELETE', `/tags/${billing.id}`);
        await blocked();
        // The deletion waits for that one conversation. These would wait for the deletion if it held the others, or the database.
        await ok(ana.call('PATCH', '/conversations/cnv_x8', { tags: { remove: ['billing'], add: ['New'] }, state: 'solved' }));
        await s.openAs();
      });
      expect((await deletion!).json()).toEqual({ conversations: 12_000 });
      expect(await h.ctx.db.$count(supportConversationTags)).toBe(2);
    });

    it('are gone from a conversation that takes one while it is deleted, and none is refused', async () => {
      for (let round = 0; round < 5; round += 1) {
        await tag('Billing');
        // One that was tagged after the deletion created it again, as they wrote it.
        const billing = (await listTags()).find(({ name }) => name.toLowerCase() === 'billing')!;
        const others = await Promise.all([s.openAs({ secret }), s.openAs({ secret })]);
        const [gone, ...changed] = await Promise.all([
          ana.call('DELETE', `/tags/${billing.id}`),
          ...others.map(({ conversation: { id: of } }) => ana.call('PATCH', `/conversations/${of}`, { tags: { add: ['billing', `new ${round}`] } })),
          ana.call('POST', `/conversations/${others[0]!.conversation.id}/merge`, { into: id }),
          ana.call('PATCH', `/tags/${billing.id}`, { color: 'red' }),
        ]);
        expect(gone.statusCode).toBe(200);
        expect(changed.map(({ statusCode }) => statusCode).filter((status) => status >= 500)).toEqual([]);
        expect(await h.ctx.db.$count(supportConversationTags, eq(supportConversationTags.tagId, billing.id))).toBe(0);
      }
    });

    it('are left out of a merge that meets their deletion', async () => {
      const from = (await s.openAs({ secret })).conversation.id;
      await tag('Billing', from);
      const [billing] = await listTags();
      let merging: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.delete(supportTags).where(eq(supportTags.id, billing!.id));
        merging = ana.call('POST', `/conversations/${from}/merge`, { into: id });
        await blocked();
      });
      expect((await merging!).statusCode).toBe(204);
      expect((await conversation()).tags).toEqual([]);
    });

    it('take the name another is given at the same moment, and are that one', async () => {
      await tag('Billing');
      const [billing] = await listTags();
      const other = (await s.openAs()).conversation.id;
      let answer: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.update(supportTags).set({ name: 'Payments', nameKey: 'payments' }).where(eq(supportTags.id, billing!.id));
        answer = ana.call('PATCH', `/conversations/${other}`, { tags: { add: ['payments'] } });
        await blocked();
      });
      expect((await answer!).statusCode).toBe(204);
      expect(await listTags()).toMatchObject([{ id: billing!.id, name: 'Payments', conversations: 2 }]);
    });
  });

  describe('saved replies (SU-086)', () => {
    it('have a name, a shortcut, tags and a text in each language, and are changed in part', async () => {
      await tag('Billing');
      const [billing] = await listTags();
      const made = await ok(save({ name: ' Refund ', shortcut: 'ReFund', tagIds: [billing!.id, billing!.id], texts: { en: 'Hi {{name | "there"}}', 'pt-br': 'Olá {{name}}' } }));
      expect(made).toMatchObject({ id: expect.stringMatching(/^srp_/), name: 'Refund', shortcut: 'refund', tagIds: [billing!.id], texts: { en: 'Hi {{name | "there"}}', 'pt-BR': 'Olá {{name}}' } });
      const patched = await ok(ana.call('PATCH', `/saved-replies/${made.id}`, { texts: { fr: 'Bonjour' } }));
      expect(patched).toMatchObject({ name: 'Refund', shortcut: 'refund', tagIds: [billing!.id], texts: { fr: 'Bonjour' } });
      expect(await listReplies()).toEqual([patched]);
      expect(await ok(ana.call('DELETE', `/saved-replies/${made.id}`))).toBeNull();
      expect(await listReplies()).toEqual([]);
      expect((await activity())[0]).toMatchObject({ kind: 'saved_reply_deleted', subjectId: made.id, details: {} });
      for (const answer of [await ana.call('DELETE', `/saved-replies/${made.id}`), await ana.call('PATCH', `/saved-replies/${made.id}`, { name: 'x' })]) expect(errorCode(answer)).toBe('not_found');
    });

    it('refuse a text that cannot be used, a language twice, and a tag that is not of this database', async () => {
      const elsewhere = await setupSupport(h);
      const foreign = (await asAdmin(h, 'POST', `${elsewhere.base}/tags`, { name: 'x' })).json().id;
      const wrong = [{ texts: {} }, { texts: { en: ' ' } }, { texts: { nonsense_: 'x' } }, { texts: { en: 'x'.repeat(20_001) } }, { texts: { 'en-gb': 'a', 'en-GB': 'b' } }, { texts: { en: 'Hi {{name | there}}' } }, { shortcut: 'two words' }, { shortcut: '' }, { name: '' }, { tagIds: ['tag_none'] }, { tagIds: [foreign] }];
      for (const over of wrong) expect(errorCode(await save(over)), JSON.stringify(over).slice(0, 80)).toBe('validation_failed');
      expect((await save({ texts: { en: 'Hi {{name | there}}' } })).json().error.details[0]).toMatchObject({ path: 'texts.en' });
      expect(await listReplies()).toEqual([]);
    });

    it('have a shortcut nobody else has in the database, whatever its case', async () => {
      const answers = await Promise.all([save(), save({ shortcut: 'REFUND' })]);
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 409]);
      expect(errorCode(answers.find(({ statusCode }) => statusCode === 409)!)).toBe('name_conflict');
      const other = await ok(save({ shortcut: 'late' }));
      expect(errorCode(await ana.call('PATCH', `/saved-replies/${other.id}`, { shortcut: 'Refund' }))).toBe('name_conflict');
      expect((await ana.call('PATCH', `/saved-replies/${other.id}`, { shortcut: 'late', name: 'Late' })).statusCode).toBe(200);
      const elsewhere = await setupSupport(h);
      expect((await asAdmin(h, 'POST', `${elsewhere.base}/saved-replies`, answerTo())).statusCode).toBe(201);
    });

    it('cannot be more than the deployment allows (SU-005)', async () => {
      await h.ctx.db.insert(supportSavedReplies).values(Array.from({ length: 500 }, (_, i) => ({ id: `srp_${i}`, supportDatabaseId: s.databaseId, name: 'x', shortcut: `s${i}`, tagIds: [], texts: { en: 'x' } })));
      expect(errorCode(await save())).toBe('support_limit_reached');
      expect((await ana.call('PATCH', '/saved-replies/srp_1', { name: 'y' })).statusCode).toBe(200);
    });

    it('never keep a tag that is deleted while they are saved', async () => {
      await tag('Billing');
      const [billing] = await listTags();
      let saved: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.delete(supportTags).where(eq(supportTags.id, billing!.id));
        saved = save({ tagIds: [billing!.id] });
        await blocked();
      });
      expect(errorCode(await saved!)).toBe('validation_failed');
      // And the other way round: one that was saved first loses it.
      await tag('Late');
      const [late] = await listTags();
      await Promise.all([save({ tagIds: [late!.id] }), deleteTag(h.ctx, s.databaseId, ana.principal, late!.id)]);
      for (const { tagIds } of await listReplies()) expect(tagIds).toEqual([]);
    });
  });

  it('waits in no circle when a tag or a saved reply is deleted as the database is', async () => {
    for (const what of ['tags', 'saved-replies'] as const) {
      const of = await setupSupport(h);
      const path = `${of.base}/${what}`;
      const { id: gone } = await ok(asAdmin(h, 'POST', path, what === 'tags' ? { name: 'x' } : answerTo()));
      let deletion: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        // As `deleteSupportDatabase` does: the database, then its rows by cascade.
        await tx.execute(sql`select id from support_databases where id = ${of.databaseId} for update`);
        deletion = asAdmin(h, 'DELETE', `${path}/${gone}`);
        await blocked();
        await tx.execute(sql`delete from support_databases where id = ${of.databaseId}`);
      });
      expect(errorCode(await deletion!)).toBe('support_database_not_found');
    }
  });

  describe('the name people are shown (SU-083)', () => {
    const reply = async (by = ana) => {
      const lastSeen = (await conversation()).entries.at(-1).position as number;
      return ok(by.call('POST', `/conversations/${id}/replies`, { markdown: 'Fixed', lastSeen }));
    };

    it('is Support until they choose one, and stays on what was sent under it', async () => {
      expect(await ok(ana.call('GET', '/members/me'))).toEqual({ shownName: 'Support', chosen: false, signature: null });
      await reply();
      expect(await ok(ana.call('PATCH', '/members/me', { shownName: ' Ana from\u0000\nHarbour\u202E ' }))).toEqual({ shownName: 'Ana from Harbour', chosen: true, signature: null });
      await reply();
      await ok(ana.call('PATCH', '/members/me', { shownName: 'Annie' }));
      await reply(await addMember(h, s, 'ben'));
      await ok(ana.call('PATCH', '/members/me', { shownName: null }));
      expect(await ok(ana.call('GET', '/members/me'))).toEqual({ shownName: 'Support', chosen: false, signature: null });
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      const read = (await s.client('GET', `/conversations/${id}`, undefined, { secret })).json() as ClientRead;
      expect(read.entries.filter(({ kind }) => kind === 'reply').map(({ author }) => author)).toEqual(['Support', 'Ana from Harbour', 'Support']);
      expect((await conversation()).entries.filter((entry: { kind: string }) => entry.kind === 'reply').map((entry: { shownName: string }) => entry.shownName)).toEqual(['Support', 'Ana from Harbour', 'Support']);
    });

    it('is refused when empty, invisible or longer than 60 characters, and is of one database', async () => {
      for (const shownName of ['', ' \n', '\u200B\u200D', '\u202E', 'x'.repeat(61), 7]) expect(errorCode(await ana.call('PATCH', '/members/me', { shownName })), JSON.stringify(shownName)).toBe('validation_failed');
      await ok(ana.call('PATCH', '/members/me', { shownName: 'x'.repeat(60) }));
      expect(await h.ctx.db.select().from(supportMembers)).toEqual([expect.objectContaining({ supportDatabaseId: s.databaseId, userId: ana.id })]);
      for (const keyReplyName of ['\u200B', 'x'.repeat(61)]) expect(errorCode(await byAdmin('PATCH', '', { keyReplyName })), JSON.stringify(keyReplyName)).toBe('validation_failed');
    });

    it('is, of a key’s reply, the one the database gives them', async () => {
      const key = { kind: 'credential', credential: { id: 'cred_x' } } as never;
      const of = (keyReplyName: string | null) => replyName(h.ctx.db, { id: s.databaseId, keyReplyName }, key);
      expect([await of('Harbour robot'), await of(null)]).toEqual(['Harbour robot', 'Support']);
    });

    it('is all that a person ever learns of a member, of a tag or of a saved reply (SU-039)', async () => {
      await h.ctx.db.execute(sql`update users set display_name = 'Ana Martins' where id = ${ana.id}`);
      await ok(ana.call('PATCH', '/members/me', { shownName: 'Annie' }));
      await tag('Difficult person');
      const [difficult] = await listTags();
      await ok(save({ name: 'Brush off', shortcut: 'brush', tagIds: [difficult!.id], texts: { en: 'Go away' } }));
      await reply();
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      const answers = (await everyClientAnswer(s, { secret }, id)).join('\n');
      expect(answers).toContain('Annie');
      for (const hidden of ['ana@inlet.test', 'Ana Martins', ana.id, 'Difficult', difficult!.id, 'Brush', 'Go away', 'srp_']) expect(answers, hidden).not.toContain(hidden);
    });
  });

  describe('the activity log (SU-134)', () => {
    it('is read newest first, a page at a time, with who acted', async () => {
      await ok(byAdmin('PATCH', '', { autoSolveDays: 7, publicName: 'Harbour help', retentionMonths: null }));
      await ok(byAdmin('PATCH', '', { keyReplies: true }));
      const block = await ok(byKey(s.secretKey)('POST', '/blocks', { kind: 'user', value: 'person-42', note: 'Rude' }));
      const all = await activity();
      expect(all.map(({ kind, summary, actor }) => [kind, summary, actor?.kind])).toEqual([
        ['sender_blocked', 'A user was blocked.', 'key'],
        ['key_replies_changed', 'Keys may reply to people.', 'user'],
        ['settings_changed', 'Settings changed: public name, automatic solving from off to 7 days, retention from 24 months to without limit.', 'user'],
        ['member_invited', 'Somebody was invited as creator.', 'key'],
      ]);
      expect(all[0]!.subjectId).toBe(block.id);
      expect(JSON.stringify(all)).not.toMatch(/person-42|Rude|Harbour help|@inlet\.test/);
      const first = await ok(ana.call('GET', '/activity?limit=3'));
      const second = await ok(ana.call('GET', `/activity?limit=3&cursor=${first.nextCursor}`));
      expect([...first.activity, ...second.activity]).toEqual(all);
      expect(second.nextCursor).toBeNull();
      expect(errorCode(await ana.call('GET', '/activity?cursor=x'))).toBe('validation_failed');
    });

    it('has words for every kind, whatever its details', async () => {
      const examples: Record<(typeof SUPPORT_ACTIVITY_KINDS)[number], [Record<string, unknown>, string]> = {
        settings_changed: [{ changed: ['userTokensRequired', 'defaultLanguage'], before: { userTokensRequired: false, defaultLanguage: 'en' }, after: { userTokensRequired: true, defaultLanguage: 'fr' } }, 'Settings changed: user tokens required from no to yes, default language from en to fr.'],
        key_replies_changed: [{ keyReplies: false }, 'Keys may no longer reply to people.'],
        member_invited: [{ role: 'viewer', scope: 'project' }, 'Somebody was invited as viewer of the project.'],
        sender_blocked: [{ kind: 'user', claimed: true }, 'A blocked device signed in, and its user is blocked now.'],
        sender_unblocked: [{ kind: 'device' }, 'The block of a device was lifted.'],
        conversation_deleted: [{ number: 1042 }, 'Conversation 1042 was deleted.'],
        conversations_unassigned: [{ count: 1, reason: 'access_removed' }, '1 conversation lost its assignee, who no longer has access.'],
        conversations_assigned: [{ count: 12 }, '12 conversations were assigned at once.'],
        notifications_changed: [{ changed: ['enabled', 'webhookUrl'], before: { enabled: true }, after: { enabled: false } }, 'Slack notifications changed: sending from on to off, webhook.'],
        conversations_held: [{}, 'Conversations began to be held in Filtered, because too many were opened at once.'],
        mail_held: [{}, 'New conversations by email began to go in Filtered, because too much mail arrived at once.'],
        replies_proposed: [{}, 'Replies were proposed, and wait for a member.'],
        tag_deleted: [{ conversations: 100_000 }, 'A tag was deleted, and taken from 100,000 conversations.'],
        saved_reply_deleted: [{}, 'A saved reply was deleted.'],
        conversations_exported: [{ format: 'csv' }, 'Conversations were exported as CSV.'],
        person_exported: [{}, 'The conversations of one person were exported.'],
        person_erased: [{ conversations: 2 }, 'A person was erased, with 2 conversations.'],
        channel_linked: [{}, 'Email was linked, and replies may leave by it.'],
        channel_changed: [{}, 'The sender or the receiving domain of the email channel was changed.'],
        channel_unlinked: [{ addresses: 2, repliesLost: 1, reason: 'email_database_deleted' }, 'Email was unlinked, since its email database was deleted. 2 support addresses went with it, and 1 reply that had not left.'],
        address_added: [{ address: 'hello@in.example.com' }, 'The support address hello@in.example.com was added.'],
        address_changed: [{ address: 'hello@in.example.com' }, 'The support address hello@in.example.com was changed.'],
        address_deleted: [{ address: 'hello@in.example.com' }, 'The support address hello@in.example.com was deleted.'],
        channel_problem: [{ code: 'receiving_domain' }, 'The email channel stopped working. Mail to a receiving domain that is used here does not arrive.'],
        channel_recovered: [{}, 'The email channel works again.'],
        rule_added: [{ options: 2 }, 'A rule was added: the new submissions with one of 2 answers of a feedback database open a conversation.'],
        rule_deleted: [{}, 'A rule was removed: submissions open no conversation by it any more.'],
        conversations_late: [{ count: 2 }, '2 conversations had waited for longer than the reply target, and were announced together.'],
        restore_released: [{ unknown: 1 }, 'It was released after a restore. 1 reply may have left or not, and is sent again only by a person.'],
        webhook_created: [{ name: 'Tracker' }, 'The webhook Tracker was added.'],
        webhook_changed: [{ name: 'Tracker' }, 'The webhook Tracker was changed.'],
        webhook_secret_rotated: [{ name: 'Tracker' }, 'The secret of the webhook Tracker was replaced.'],
        webhook_paused: [{ name: 'Tracker' }, 'The webhook Tracker was paused.'],
        webhook_resumed: [{ name: 'Tracker' }, 'The webhook Tracker was resumed.'],
        webhook_deleted: [{ name: 'Tracker' }, 'The webhook Tracker was deleted.'],
        webhook_disabled: [{ name: 'Tracker' }, 'The webhook Tracker had failed for three days, and was disabled.'],
      };
      for (const kind of SUPPORT_ACTIVITY_KINDS) {
        expect(supportActivityWords(kind, examples[kind][0])).toBe(examples[kind][1]);
        expect(supportActivityWords(kind, {})).toMatch(/^[A-Z0-9].*\.$/);
        await recordSupportActivity(h.ctx.db, { databaseId: s.databaseId, kind, principal: null, details: examples[kind][0] });
      }
      expect((await activity()).filter(({ actor }) => actor === null)).toHaveLength(SUPPORT_ACTIVITY_KINDS.length);
      expect(await h.ctx.db.$count(supportActivity, eq(supportActivity.supportDatabaseId, s.databaseId))).toBe(SUPPORT_ACTIVITY_KINDS.length + 1);
    });
  });

  it('answers the matrix for each role and each key (section 7.3)', async () => {
    const viewer = await addMember(h, s, 'vic', 'viewer');
    let n = 0;
    const all = async (call: Call) => {
      const shortcut = `s${(n += 1)}`;
      const t = (await byAdmin('POST', '/tags', { name: `t${n}` })).json().id;
      const r = (await byAdmin('POST', '/saved-replies', answerTo({ shortcut: `r${n}` }))).json().id;
      const answers = [
        await call('GET', '/tags'),
        await call('GET', '/saved-replies'),
        await call('GET', '/activity'),
        await call('POST', '/tags', { name: shortcut }),
        await call('PATCH', `/tags/${t}`, { color: 'red' }),
        await call('DELETE', `/tags/${t}`),
        await call('POST', '/saved-replies', answerTo({ shortcut })),
        await call('PATCH', `/saved-replies/${r}`, { name: 'x' }),
        await call('DELETE', `/saved-replies/${r}`),
        await call('GET', '/members/me'),
        await call('PATCH', '/members/me', { shownName: 'x' }),
      ];
      return answers.map((answer) => (answer.statusCode < 300 ? answer.statusCode : errorCode(answer)));
    };
    const may = [200, 200, 200, 201, 200, 200, 201, 200, 204];
    expect(await all(viewer.call)).toEqual([200, 200, 200, ...Array(8).fill('forbidden')]);
    expect(await all(ana.call)).toEqual([...may, 200, 200]);
    expect(await all(byAdmin)).toEqual([...may, 200, 200]);
    expect(await all(byKey(s.secretKey))).toEqual([...may, 'insufficient_scope', 'insufficient_scope']);
    expect(await all(byKey(s.key))).toEqual(Array(11).fill('insufficient_scope'));
  });
});
