import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@inlet/shared';
import { crashGroups, crashReleases, supportConversations, supportCrashLinks, supportEntries, supportEntryColumns } from '../../src/db/schema.js';
import { asAdmin, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** Conversations linked to crash groups: Customer Support SU-072, SU-101, SU-017, SU-141. */

describe('links to crash groups', () => {
  let h: Harness;
  let s: SupportSetup;
  /** Reads the whole project, and writes in it. */
  let ana: Member;
  /** A Creator of the support database alone: no crash database is theirs to read. */
  let ben: Member;
  let crashDatabaseId: string;
  let id: string;
  let proof: Proof;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana', 'creator', 'project'), await addMember(h, s, 'ben')];
    crashDatabaseId = await crashDatabase();
    const opened = await s.openAs();
    [id, proof] = [opened.conversation.id, { secret: opened.participantSecret! }];
  });

  const crashDatabase = async (projectId = s.projectId, name = 'Desktop crashes'): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/crash-databases`, { name })).json().id;
  const group = async (over: Partial<typeof crashGroups.$inferInsert> = {}) => {
    const groupId = newId('crashGroup');
    const now = new Date();
    await h.ctx.db.insert(crashGroups).values({ id: groupId, crashDatabaseId, fingerprint: groupId, kind: 'exception', exceptionType: 'TypeError', topFrame: 'save', firstSeenAt: now, lastSeenAt: now, ...over });
    return groupId;
  };
  const link = (groupId: string, { by = ana.call, of = id, database = crashDatabaseId }: { by?: Call; of?: string; database?: string } = {}) => by('POST', `/conversations/${of}/links`, { crashDatabaseId: database, groupId });
  const linked = async (groupId: string, of = id) => {
    const answer = await link(groupId, { of });
    if (answer.statusCode !== 201) throw new Error(`${answer.statusCode} ${answer.body}`);
  };
  const unlink = (groupId: string, by: Call = ana.call, of = id) => by('DELETE', `/conversations/${of}/links/${groupId}`);
  const links = async (by: Call = ana.call, of = id) => (await by('GET', `/conversations/${of}/links`)).json().links;
  const activities = async (of = id) => {
    const e = supportEntries;
    const rows = await h.ctx.db.select(supportEntryColumns).from(e).where(and(eq(e.conversationId, of), eq(e.kind, 'activity'))).orderBy(asc(e.position));
    return rows.map(({ activityKind, details, userId, credentialId }) => ({ kind: activityKind, details, by: userId ?? credentialId }));
  };
  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);

  it('links a group its author can read, once, and says so in the timeline', async () => {
    const [release] = await h.ctx.db.insert(crashReleases).values({ id: newId('crashRelease'), crashDatabaseId, version: '1.5.1', order: 1 }).returning();
    const [open, fixed] = [await group(), await group({ state: 'resolved', resolvedInReleaseId: release!.id })];
    const answer = await link(open);
    expect(answer.statusCode).toBe(201);
    const first = { groupId: open, linkedAt: expect.any(String), readable: true, crashDatabaseId, crashDatabaseName: 'Desktop crashes', title: 'TypeError · save', state: 'open', resolvedIn: null };
    expect(answer.json()).toEqual({ links: [first] });

    // The same again, twice at once: it is there, and nothing more is written.
    const again = await Promise.all([link(open), link(open)]);
    expect(again.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(again[0]!.json()).toEqual(answer.json());
    expect(await activities()).toEqual([{ kind: 'crash_linked', details: { groupId: open }, by: ana.id }]);

    await linked(fixed);
    expect(await links()).toEqual([first, { ...first, groupId: fixed, state: 'resolved', resolvedIn: '1.5.1' }]);
    expect((await h.ctx.db.select().from(supportCrashLinks)).map(({ linkedBy, wokenAt }) => [linkedBy, wokenAt])).toEqual([[ana.id, null], [ana.id, null]]);

    // SU-141: their IDs, in both files. The words are the crash database's.
    const csv = (await ana.call('GET', '/export')).body.trimEnd().split('\r\n');
    expect(csv[0]).toMatch(/,crash_groups,rating,rating_comment$/);
    expect(csv[1]).toMatch(new RegExp(`,${open} ${fixed},,$`));
    const json = (await ana.call('GET', '/export?format=json')).body;
    expect(JSON.parse(json).conversations[0].crashGroups).toEqual([open, fixed]);
    expect(csv.join() + json).not.toMatch(/TypeError|Desktop crashes/);

    expect((await unlink(open)).statusCode).toBe(204);
    expect((await links()).map(({ groupId }: { groupId: string }) => groupId)).toEqual([fixed]);
    expect((await activities()).at(-1)).toEqual({ kind: 'crash_unlinked', details: { groupId: open }, by: ana.id });
    expect(errorCode(await unlink(open))).toBe('crash_group_not_found');
    expect(await activities()).toHaveLength(3);
  });

  it('refuses the eleventh link', async () => {
    const groups = await Promise.all(Array.from({ length: 12 }, () => group()));
    for (const one of groups.slice(0, 9)) await linked(one);
    // Two at once for the tenth place.
    expect((await Promise.all([link(groups[9]!), link(groups[10]!)])).map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 400]);
    const refused = await link(groups[11]!);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatchObject({ code: 'validation_failed', details: [{ path: 'groupId' }] });
    // One that is there already is no eleventh.
    expect((await link(groups[0]!)).statusCode).toBe(200);
    expect(await links()).toHaveLength(10);
    await unlink(groups[0]!);
    expect((await link(groups[11]!)).statusCode).toBe(201);
  });

  it('refuses a group of another project, or of a database the member cannot read', async () => {
    const mine = await group();
    const elsewhere = await crashDatabase(await createProject(h, 'Other'));
    const theirs = await group({ crashDatabaseId: elsewhere });
    const admin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
    const refusals = [
      // The Admin reads both projects, and the link would still lead out of this one.
      await link(theirs, { by: admin, database: elsewhere }),
      await link(theirs, { by: admin }),
      await link(theirs, { by: byKey, database: elsewhere }),
      await link(mine, { by: ben.call }),
      await link('cgr_none', { by: ben.call }),
      await link(mine, { by: ben.call, database: 'cdb_none' }),
      await link('cgr_none'),
      await link(mine, { database: elsewhere }),
    ];
    for (const answer of refusals) {
      expect(answer.statusCode).toBe(404);
      expect(errorCode(answer)).toBe('crash_group_not_found');
      expect(answer.json()).toEqual(refusals[0]!.json());
    }
    expect(await links()).toEqual([]);
    expect(await activities()).toEqual([]);
  });

  it('shows a reader without the crash database that there is a link, and nothing of it', async () => {
    const one = await group();
    await linked(one);
    const answer = await ben.call('GET', `/conversations/${id}/links`);
    expect(answer.json()).toEqual({ links: [{ groupId: one, linkedAt: expect.any(String), readable: false, deleted: false }] });
    const nothing = async () => {
      for (const path of [`/conversations/${id}/links`, `/conversations/${id}`, '/export', '/export?format=json']) {
        const { statusCode, body } = await ben.call('GET', path);
        expect([path, statusCode]).toEqual([path, 200]);
        for (const hidden of [crashDatabaseId, 'TypeError', 'save', 'Desktop crashes']) expect(body, path).not.toContain(hidden);
      }
    };
    await nothing();
    // It is a link of a conversation that is theirs to change.
    expect((await unlink(one, ben.call)).statusCode).toBe(204);
    await nothing();
  });

  it('keeps the link of a deleted group, says so, and lets it be removed', async () => {
    const [one, two] = [await group(), await group()];
    for (const each of [one, two]) await linked(each);
    await h.ctx.db.delete(crashGroups).where(eq(crashGroups.id, one));
    const gone = (groupId: string) => ({ groupId, linkedAt: expect.any(String), readable: false, deleted: true });
    expect(await links()).toMatchObject([gone(one), { groupId: two, readable: true }]);
    // What becomes of a group is not told to who could never read it, until its database is gone and nobody's right can be asked.
    expect((await links(ben.call)).map(({ deleted }: { deleted: boolean }) => deleted)).toEqual([false, false]);
    expect((await asAdmin(h, 'DELETE', `/v1/crash-databases/${crashDatabaseId}`, { confirm: 'Desktop crashes' })).statusCode).toBeLessThan(300);
    for (const by of [ana.call, ben.call]) expect(await links(by)).toEqual([gone(one), gone(two)]);
    expect((await unlink(one)).statusCode).toBe(204);
    expect(await links()).toEqual([gone(two)]);
    expect((await activities()).at(-1)).toMatchObject({ kind: 'crash_unlinked', details: { groupId: one } });
  });

  it('joins the links of two merged conversations, past ten too', async () => {
    const other = (await s.openAs(proof, message('Again'))).conversation.id;
    const groups = await Promise.all(Array.from({ length: 13 }, () => group()));
    // The seventh to the ninth are of both.
    for (const one of groups.slice(0, 9)) await linked(one);
    for (const one of groups.slice(6)) await linked(one, other);
    const l = supportCrashLinks;
    const woken = new Date('2026-12-01T10:00:00Z');
    await h.ctx.db.update(l).set({ wokenAt: woken }).where(and(eq(l.conversationId, id), eq(l.crashGroupId, groups[6]!)));
    expect((await ana.call('POST', `/conversations/${id}/merge`, { into: other })).statusCode).toBe(204);

    const rows = await h.ctx.db.select().from(l);
    expect(rows.map(({ crashGroupId }) => crashGroupId).toSorted()).toEqual(groups.toSorted());
    expect(new Set(rows.map(({ conversationId }) => conversationId))).toEqual(new Set([other]));
    // What was told of a group stays known, whichever of the two it was.
    expect(rows.filter(({ wokenAt }) => wokenAt)).toMatchObject([{ crashGroupId: groups[6], wokenAt: woken }]);
    // By the ID of the first, which leads to the second.
    expect(await links()).toHaveLength(13);
    expect((await link(await group())).statusCode).toBe(400);
    expect((await unlink(groups[0]!)).statusCode).toBe(204);
    expect(await links(ana.call, other)).toHaveLength(12);
  });

  it('needs a Creator', async () => {
    const one = await group();
    await linked(one);
    const vic = await addMember(h, s, 'vic', 'viewer', 'project');
    expect((await links(vic.call))[0]).toMatchObject({ groupId: one, readable: true });
    expect((await link(await group(), { by: vic.call })).statusCode).toBe(403);
    expect((await unlink(one, vic.call)).statusCode).toBe(403);
    expect(await links()).toHaveLength(1);
    // SU-085, section 7.2: the page of a member who is no longer the one signed in.
    for (const [method, path] of [['GET', ''], ['DELETE', `/${one}`]] as const) expect(errorCode(await ana.call(method, `/conversations/${id}/links${path}`, undefined, { 'inlet-as': ben.id }))).toBe('signed_in_as_another');
    for (const answer of [await ana.call('GET', '/conversations/cnv_none/links'), await link(one, { of: 'cnv_none' }), await unlink(one, ana.call, 'cnv_none')]) expect(errorCode(answer)).toBe('conversation_not_found');
  });

  it('a key links and unlinks', async () => {
    const one = await group();
    expect((await link(one, { by: byKey })).statusCode).toBe(201);
    expect(await links(byKey)).toMatchObject([{ groupId: one, readable: true, title: 'TypeError · save' }]);
    expect((await unlink(one, byKey)).statusCode).toBe(204);
    const said = await activities();
    expect(said.map(({ kind }) => kind)).toEqual(['crash_linked', 'crash_unlinked']);
    expect(said.every(({ by }) => by !== null && by !== ana.id)).toBe(true);
    expect((await withKey(h.app, s.key, 'GET', `${s.base}/conversations/${id}/links`)).statusCode).toBe(403);
    // Its links go with a conversation.
    await link(one, { by: byKey });
    await h.ctx.db.delete(supportConversations).where(eq(supportConversations.id, id));
    expect(await h.ctx.db.$count(supportCrashLinks)).toBe(0);
  });
});
