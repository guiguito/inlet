import { createHmac } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { projects } from '../db/schema.js';
import { randomToken, safeEqual } from '../lib/crypto.js';
import { apiError, errors } from '../lib/errors.js';
import { Lru } from '../lib/lru.js';

/**
 * User tokens (Foundations FD-036): the integrator's backend, which knows who is signed in, vouches
 * for a user ID to the client flows of its project. Not of support alone: any capability may read one.
 *
 * `iut_<payload>.<signature>` in base64url. The payload is the JSON `[projectId, userId, email, name,
 * expiresAtSeconds]`; the signature is an HMAC-SHA256 of `user-token:<payload>` under a secret of the
 * project. Nothing is stored but that secret, so a token ends by its time or with the secret.
 */

export type UserTokenClaims = {
  /** Proven: the backend named it. */
  userId: string;
  /** Only as sure as the product that gave it. */
  email: string | null;
  name: string | null;
  /** Unix time in seconds. */
  expiresAt: number;
};

const PREFIX = 'iut_';
const TOKEN = /^iut_([\w-]+)\.([\w-]{43})$/;
const MAX_LENGTH = 2_000;
const HELD_MS = 10_000;

type Held = { expires: number; value: Promise<string | null> };
/** Each project's secret, for ten seconds; null when it has none yet. */
const secrets = new Lru<string, Held>(10_000);
/** How often a secret was forgotten, of any project: a read that waited meanwhile asks again. */
let forgotten = 0;

/**
 * Holds what `load` is about to answer. The entry is put here before the query leaves and never after it
 * answers: one that a revocation removed stays removed, whatever its query brings back.
 */
function hold(projectId: string, load: Promise<string | null>): Promise<string | null> {
  const entry: Held = { expires: Date.now() + HELD_MS, value: load };
  secrets.set(projectId, entry);
  load.catch(() => {
    if (secrets.get(projectId) === entry) secrets.delete(projectId);
  });
  return load;
}

function secretOf(ctx: AppContext, projectId: string): Promise<string | null> {
  const held = secrets.get(projectId);
  if (held && held.expires > Date.now()) return held.value;
  const read = async () => (await ctx.db.select({ secret: projects.userTokenSecret }).from(projects).where(eq(projects.id, projectId)))[0]?.secret ?? null;
  return hold(projectId, read());
}

/** The project's first token draws the secret. Of two at once, the second keeps what the first drew. */
function drawSecret(ctx: AppContext, projectId: string): Promise<string | null> {
  const draw = async () =>
    (await ctx.db
      .update(projects)
      .set({ userTokenSecret: sql`coalesce(${projects.userTokenSecret}, ${randomToken()})` })
      .where(eq(projects.id, projectId))
      .returning({ secret: projects.userTokenSecret }))[0]?.secret ?? null;
  return hold(projectId, draw());
}

/** Clears the ten-second memory of one project, or of all of them (the test harness). */
export function forgetUserTokenSecret(projectId?: string): void {
  forgotten += 1;
  if (projectId === undefined) secrets.clear();
  else secrets.delete(projectId);
}

const sign = (secret: string, payload: string): string => createHmac('sha256', secret).update(`user-token:${payload}`).digest('base64url');

/** The route has checked the values: FD-016's user ID, no placeholder (AN-016), five minutes to 24 hours. */
export async function createUserToken(
  ctx: AppContext,
  projectId: string,
  given: { userId: string; email?: string | null; name?: string | null; ttlSeconds: number },
): Promise<{ token: string; expiresAt: string }> {
  // One that waits during a revocation may sign with the old secret. Harmless: every read refuses that token.
  const secret = (await secretOf(ctx, projectId)) ?? (await drawSecret(ctx, projectId));
  if (secret === null) throw errors.projectNotFound();
  const expiresAt = Math.floor(ctx.now() / 1000) + given.ttlSeconds;
  const payload = Buffer.from(JSON.stringify([projectId, given.userId, given.email ?? null, given.name ?? null, expiresAt]), 'utf8').toString('base64url');
  return { token: `${PREFIX}${payload}.${sign(secret, payload)}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

/** Whom a token proves, for a request that already holds a key of this project. `now` is in milliseconds. */
export async function readUserToken(ctx: AppContext, projectId: string, token: string, now = ctx.now()): Promise<UserTokenClaims> {
  // One answer for every reason: which check failed is of use only to somebody making tokens up.
  const invalid = () => apiError('user_token_invalid', 'That user token is not valid, or no longer. Ask your backend for a new one.');
  const [, payload, signature] = (token.length <= MAX_LENGTH && TOKEN.exec(token)) || [];
  if (!payload || !signature) throw invalid();
  // A revocation holds against a read under way: the secret it waited for may be the one just replaced.
  let secret: string | null;
  let seen: number;
  do {
    seen = forgotten;
    secret = await secretOf(ctx, projectId);
  } while (seen !== forgotten);
  // The text of the signature and not its bytes: its last character has two bits that decoding ignores.
  if (secret === null || !safeEqual(signature, sign(secret, payload))) throw invalid();
  // Signed, so written by `createUserToken`.
  const [project, userId, email, name, expiresAt] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as [string, string, string | null, string | null, number];
  if (project !== projectId || now >= expiresAt * 1000) throw invalid();
  return { userId, email, name, expiresAt };
}

/** Ends every token of the project: they were signed under the secret this replaces. */
export async function revokeUserTokens(ctx: AppContext, projectId: string): Promise<void> {
  try {
    await ctx.db.update(projects).set({ userTokenSecret: randomToken() }).where(eq(projects.id, projectId));
  } finally {
    // After the write, or a read in between would hold the old secret again. And after a failed one: it may have been done.
    // ponytail: this process only, as RC-047; another one accepts the old secret for up to ten seconds more.
    forgetUserTokenSecret(projectId);
  }
}
