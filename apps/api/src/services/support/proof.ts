import { createHmac } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { isId, newId } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportBlocks, supportDatabases, supportDevices, supportParticipants, type SupportDatabaseRow } from '../../db/schema.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { Lru } from '../../lib/lru.js';
import { requireClientSupportDatabase } from '../access.js';
import { credentialFor, recordCredentialUse } from '../config-delivery.js';
import { bearerToken } from '../principal.js';
import { readUserToken, type UserTokenClaims } from '../user-tokens.js';
import { recordSupportActivity } from './activity.js';
import { moveClientLimits } from './client-limits.js';
import { forgetDatabaseAnswers, listKey, personSees, type Owner } from './live.js';
import { endOf, inDatabase, lockWholeConversations, rekeyMessages, shareDatabase } from './timeline.js';

/**
 * Who a client request is (SU-030 to SU-035). The key is public and says which project; it takes a
 * proof to be somebody: the secret of a device, or a user token. What the body says is never one.
 *
 * What a poll needs is held for ten seconds (SU-040): the credential and the token's secret in their
 * own modules, the database and the device here. What is held is the question, put in memory before the query
 * leaves, so a change that drops it is not undone by an answer that comes back late.
 *
 * ponytail: one API instance (Foundations §4). Another one would believe an ended secret for up to ten seconds more.
 */

export type SupportClientDatabase = Pick<SupportDatabaseRow, 'id' | 'projectId' | 'userTokensRequired'>;

export type SupportProof = {
  database: SupportClientDatabase;
  credentialId: string;
  /** The key, when it is a secret one: what it writes, whatever proof stands beside it, is added by that key and not by the person (SU-151). */
  secretKeyId: string | null;
  /** Null: the key alone, which opens a conversation and does nothing else. */
  owner: Owner | null;
  /** The device whose secret came, also when a token came with it and it is the user's now. */
  deviceId: string | null;
  user: UserTokenClaims | null;
};

type Held<T> = { expires: number; value: Promise<T>; id?: string };
const HELD_MS = 10_000;
const HELD_MAX = 10_000;
/** Between two writes of a device's `last_used_at`. */
const USE_WRITTEN_MS = 3_600_000;

/** By project and database. */
const databases = new Lru<string, Held<SupportClientDatabase>>(HELD_MAX);
type Device = { id: string; claimed: boolean; userId: string | null };
/** By database and hash of the secret: no secret sits in memory. */
const devices = new Lru<string, Held<Device>>(HELD_MAX);

/** A refusal is held as an answer is, so that an invented key or secret costs one query; a failure is not. */
function hold<T extends { id: string }>(held: Lru<string, Held<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = held.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const entry: Held<T> = { expires: Date.now() + HELD_MS, value: load() };
  held.set(key, entry);
  entry.value.then(
    ({ id }) => (entry.id = id),
    (error: unknown) => {
      if (!(error instanceof ApiError && error.status < 500) && held.get(key) === entry) held.delete(key);
    },
  );
  return entry.value;
}

/** A setting changed, or the database is gone: nothing held of it, and nothing it answered, is believed. */
export function forgetSupportDatabase(databaseId: string): void {
  databases.deleteWhere((key) => key.endsWith(`\0${databaseId}`));
  devices.deleteWhere((key) => key.startsWith(`${databaseId}\0`));
  forgetDatabaseAnswers(databaseId);
}

/** Its secret ended, or what it may do changed. One still loading has no ID yet, and is dropped too. */
export function forgetDevice(deviceId: string): void {
  devices.deleteWhere((_key, entry) => entry.id === undefined || entry.id === deviceId);
}

/** For the test harness. */
export function resetSupportProofs(): void {
  databases.clear();
  devices.clear();
}

/** One answer for a secret that is unknown, ended or of another database. */
const participantInvalid = () => apiError('participant_invalid', 'That participant secret is not valid, or no longer.');

function clientDatabase(ctx: AppContext, credential: Parameters<typeof requireClientSupportDatabase>[1], databaseId: string): Promise<SupportClientDatabase> {
  // Before it is a key of the memory: a path may be as long as its sender likes.
  const asked = databaseId.length <= 64 && isId('supportDatabase', databaseId) ? databaseId : '';
  return hold(databases, `${credential.projectId}\0${asked}`, async () => {
    const { id, projectId, userTokensRequired } = await requireClientSupportDatabase(ctx.db, credential, asked);
    return { id, projectId, userTokensRequired };
  });
}

const SECRET = /^isp_[\w-]{43}$/;
/** The hash of 256 random bits is what is compared, in the index: how long that takes says nothing of the secret. */
const newSecret = () => {
  const secret = `isp_${randomToken(32)}`;
  return { secret, secretHash: sha256(secret) };
};

/**
 * The device a secret names. Its first use is written before the request goes on, and by the hash too:
 * from then on the answer that held the secret was not lost, and nobody is given another (`replaceSecret`).
 */
async function loadDevice(ctx: AppContext, databaseId: string, secretHash: string): Promise<Device> {
  const d = supportDevices;
  const its = and(eq(d.supportDatabaseId, databaseId), eq(d.secretHash, secretHash));
  let [row] = await ctx.db.select().from(d).where(its);
  if (row && (row.lastUsedAt === null || row.lastUsedAt.getTime() < Date.now() - USE_WRITTEN_MS)) {
    [row] = await inDatabase(ctx, databaseId, (tx) => tx.update(d).set({ lastUsedAt: new Date() }).where(its).returning());
  }
  if (!row) throw participantInvalid();
  return { id: row.id, claimed: row.claimedAt !== null, userId: row.userId };
}

/** SU-031: a device, and its secret, which is returned this once. */
export async function newDevice(tx: Db, databaseId: string): Promise<{ id: string; secret: string }> {
  const { secret, secretHash } = newSecret();
  const id = newId('supportDevice');
  await tx.insert(supportDevices).values({ id, supportDatabaseId: databaseId, secretHash });
  return { id, secret };
}

/** Another secret for a device that never used its own. The caller holds its row and has checked that. */
export async function replaceSecret(tx: Db, deviceId: string): Promise<string> {
  const { secret, secretHash } = newSecret();
  await tx.update(supportDevices).set({ secretHash }).where(eq(supportDevices.id, deviceId));
  return secret;
}

export const deviceOwner = (databaseId: string, id: string): Owner => ({ databaseId, kind: 'device', id });
export const userOwner = (databaseId: string, id: string): Owner => ({ databaseId, kind: 'user', id });
/** `support_entries.author_key`: whose message ID it is (SU-037). */
export const authorKey = (owner: Owner): string => `${owner.kind === 'device' ? 'd' : 'u'}:${owner.id}`;

const ERASED = 'erased:';
/** SU-142: what a block holds of a device or a user ID that was erased. */
export const erasedBlockValue = (secret: string, value: string): string => `${ERASED}${createHmac('sha256', secret).update(`block:${value}`).digest('base64url')}`;
export const isErasedBlock = (value: string): boolean => value.startsWith(ERASED);

/** What a block on this device or user ID may hold: the ID, or its hash since an erasure. Whoever looks for a block looks for both. */
export async function blockValues(tx: Db, databaseId: string, id: string): Promise<string[]> {
  const [row] = await tx.select({ secret: supportDatabases.secret }).from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  return row ? [id, erasedBlockValue(row.secret, id)] : [id];
}

/**
 * Keeps a device as it is until the transaction ends: its claim waits for what the device is writing,
 * and hands that over too. Before any conversation is locked, and after the database, which a deletion
 * takes before the devices.
 */
export async function holdDevice(tx: Db, { databaseId, id }: Owner): Promise<void> {
  await shareDatabase(tx, databaseId);
  const [row] = await tx.select({ id: supportDevices.id }).from(supportDevices).where(and(eq(supportDevices.id, id), isNull(supportDevices.claimedAt))).for('share');
  if (!row) throw participantInvalid();
}

/** The same for whoever writes in the name of a conversation's requester: a claim waits, and takes along the conversation this may open. */
export const holdDeviceOf = (tx: Db, databaseId: string, conversationId: string) =>
  tx.execute(sql`select id from support_devices where id in (select device_id from support_participants where conversation_id = ${endOf(databaseId, conversationId)} and is_requester) for share`);

/**
 * SU-033: what the device wrote is another owner's from now on, and its secret ends. Once: the same
 * user again changes nothing, so that a retry succeeds; anybody else is refused. The other owner is a
 * device only for one that never had its secret (`lostDevice`): then no user ID is kept, and no token
 * makes that secret good again. Returns the conversations it handed over.
 *
 * A block and what was counted go with them, or signing in would be a way out of either (SU-041, SU-064).
 * Nobody can have a stranger blocked by it from afar: it takes a token of that very person, or the very
 * message the device wrote. On a device that people share, though, the next one to sign in takes over the
 * block of the one before, as they take over their conversations; a member lifts it.
 */
export async function claimDevice(tx: Db, databaseId: string, deviceId: string, to: Owner, now: number): Promise<string[]> {
  const from = deviceOwner(databaseId, deviceId);
  const userId = to.kind === 'user' ? to.id : null;
  await shareDatabase(tx, databaseId);
  const [device] = await tx.select().from(supportDevices).where(eq(supportDevices.id, deviceId)).for('update');
  if (!device || (device.claimedAt && (userId === null || device.userId !== userId))) throw participantInvalid();
  if (device.claimedAt) return [];
  await tx.update(supportDevices).set({ userId, claimedAt: new Date() }).where(eq(supportDevices.id, deviceId));
  await lockWholeConversations(tx, databaseId);
  const p = supportParticipants;
  const handed = await tx
    .update(p)
    .set(userId === null ? { deviceId: to.id } : { userId, userIdVerified: true, deviceId: null })
    .where(and(eq(p.supportDatabaseId, databaseId), eq(p.deviceId, deviceId)))
    .returning({ conversationId: p.conversationId });
  const conversationIds = [...new Set(handed.map((row) => row.conversationId))];
  await rekeyMessages(tx, databaseId, conversationIds, authorKey(from), authorKey(to));

  const b = supportBlocks;
  const blockOn = async (kind: Owner['kind'], id: string) => and(eq(b.supportDatabaseId, databaseId), eq(b.kind, kind), inArray(b.value, await blockValues(tx, databaseId, id)));
  const [block] = await tx.delete(b).where(await blockOn('device', deviceId)).returning();
  if (block && (await tx.$count(b, await blockOn(to.kind, to.id))) === 0) {
    const [moved] = await tx.insert(b).values({ ...block, kind: to.kind, value: to.id }).onConflictDoNothing().returning({ id: b.id });
    // None when a member blocked them at this moment.
    if (moved) await recordSupportActivity(tx, { databaseId, kind: 'sender_blocked', principal: null, subjectId: block.id, details: { kind: to.kind, claimed: true } });
  }
  moveClientLimits(listKey(from), listKey(to), now);
  return conversationIds;
}

async function claim(ctx: AppContext, databaseId: string, deviceId: string, userId: string): Promise<void> {
  let conversationIds: string[] = [];
  try {
    await ctx.db.transaction(async (tx) => {
      conversationIds = await claimDevice(tx, databaseId, deviceId, userOwner(databaseId, userId), ctx.now());
    });
  } finally {
    forgetDevice(deviceId);
    // Their list in any case: `canWrite` may have changed with a device that had no conversation.
    for (const id of ['', ...conversationIds]) personSees([deviceOwner(databaseId, deviceId), userOwner(databaseId, userId)], id);
  }
}

/**
 * The key, then the database, then the proof. A header that is there is judged, an empty one too: a
 * request that meant to prove something never goes on as if it had not. A header sent twice reaches
 * this as one string with a comma, which is no secret and no token.
 */
export async function proofOf(ctx: AppContext, request: FastifyRequest, databaseId: string): Promise<SupportProof> {
  const presented = bearerToken(request);
  if (!presented) throw apiError('unauthenticated', 'Send a project API key as "Authorization: Bearer <key>".');
  const credential = await credentialFor(ctx, presented);
  const database = await clientDatabase(ctx, credential, databaseId);
  recordCredentialUse(credential.id);

  const secret = request.headers['inlet-participant'];
  const token = request.headers['inlet-user-token'];
  if (token === undefined && database.userTokensRequired) {
    throw apiError('user_token_required', 'This support database asks for a user token with every request. Send one as "Inlet-User-Token".');
  }
  // The project of the credential, never one the request names (FD-036).
  const user = token === undefined ? null : await readUserToken(ctx, credential.projectId, String(token));
  let device: Device | null = null;
  if (secret !== undefined) {
    if (typeof secret !== 'string' || !SECRET.test(secret)) throw participantInvalid();
    const secretHash = sha256(secret);
    device = await hold(devices, `${database.id}\0${secretHash}`, () => loadDevice(ctx, database.id, secretHash));
  }
  if (device?.claimed && device.userId !== user?.userId) throw participantInvalid();
  if (device && user && !device.claimed) await claim(ctx, database.id, device.id, user.userId);

  return {
    database,
    credentialId: credential.id,
    secretKeyId: credential.type === 'secret' ? credential.id : null,
    owner: user ? userOwner(database.id, user.userId) : device ? deviceOwner(database.id, device.id) : null,
    deviceId: device?.id ?? null,
    user,
  };
}
