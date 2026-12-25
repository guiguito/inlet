import type { AppContext } from '../../context.js';
import type { OperatorLimits } from '../../env.js';
import type { AddressCeiling } from '../../lib/address-ceiling.js';
import { BucketedCounters } from '../../lib/buckets.js';
import { ApiError } from '../../lib/errors.js';
import { addressNetwork } from '../../lib/ip.js';

/**
 * The limits of the client routes (SU-041), in memory on one instance (FD-031).
 *
 * The key is public, so a limit that everybody shares never refuses a message: past it, a conversation
 * opened without a user token is held in Filtered, and only its images are refused. A person who proved
 * who they are meets their own limits alone.
 */

const MINUTE = 60_000;
const PEOPLE = 100_000;

/** Per person: their key is `listKey`, which names the database too. */
const own = {
  open: { counters: new BucketedCounters(5 * MINUTE, 12, PEOPLE), limit: 'supportOpensPerHour', what: 'conversations opened' },
  message: { counters: new BucketedCounters(MINUTE, 5, PEOPLE), limit: 'supportMessagesPerFiveMinutes', what: 'messages' },
  upload: { counters: new BucketedCounters(5 * MINUTE, 12, PEOPLE), limit: 'supportUploadsPerHour', what: 'images' },
  read: { counters: new BucketedCounters(10_000, 6, PEOPLE), limit: 'supportReadsPerMinute', what: 'reads' },
  // Apart from the reads: a conversation full of images would otherwise use up what asks for its replies.
  download: { counters: new BucketedCounters(10_000, 6, PEOPLE), limit: 'supportReadsPerMinute', what: 'image downloads' },
} as const satisfies Record<string, { counters: BucketedCounters; limit: keyof OperatorLimits; what: string }>;

export type ClientLimitKind = keyof typeof own;

/**
 * One bucket more than the hour. The current one is partial, so twelve would span 55 minutes, and a
 * flood of an hour would bring twice the limit into the inbox.
 */
const lastHour = () => new BucketedCounters(5 * MINUTE, 13, PEOPLE);
/** Apart: a flood of addresses must not push a database out of memory. */
const openings = lastHour();
const openingsOfAddress = lastHour();
const images = lastHour();

/** The address ceiling of the routes, created by them, so that a reset reaches it. */
const ceilings = new Set<AddressCeiling>();
export function trackSupportCeiling(ceiling: AddressCeiling): AddressCeiling {
  ceilings.add(ceiling);
  return ceiling;
}

const seconds = (waitMs: number): number | null => (waitMs > 0 ? Math.ceil(waitMs / 1000) : null);

/** Seconds to wait when this person is over their limit, else null, counting the request. One that is refused is not counted. */
export function checkClientLimit(ownerKey: string, kind: ClientLimitKind, limits: OperatorLimits, now: number): number | null {
  const { counters, limit } = own[kind];
  const wait = seconds(counters.waitMs(ownerKey, 1, limits[limit], now));
  if (wait === null) counters.add(ownerKey, 1, now);
  return wait;
}

export const tooMany = (message: string, wait: number) => new ApiError('rate_limit_exceeded', message, undefined, { retryAfterSeconds: wait });

/** Gives back what was counted for something that was not stored after all. */
export type Undo = () => void;

/** `checkClientLimit`, refusing. */
export function spend(ctx: AppContext, ownerKey: string, kind: ClientLimitKind): Undo {
  if (ctx.env.INLET_DISABLE_RATE_LIMITS) return () => {};
  const now = ctx.now();
  const wait = checkClientLimit(ownerKey, kind, ctx.env.limits, now);
  if (wait !== null) throw tooMany(`Too many ${own[kind].what}; slow down.`, wait);
  return () => own[kind].counters.takeBack(ownerKey, 1, now);
}

/** What a device counted is its new owner's (SU-033), or signing in would begin every limit again. */
export function moveClientLimits(fromKey: string, toKey: string, now: number): void {
  for (const { counters } of Object.values(own)) counters.move(fromKey, toKey, now);
}

const addressIn = (databaseId: string, address: string) => `${databaseId}\0${addressNetwork(address)}`;

/** SU-142: the key holds their user ID. */
export function forgetClientLimits(ownerKey: string): void {
  for (const { counters } of Object.values(own)) counters.forget(ownerKey);
}

/** Milliseconds until a conversation opened without a token would reach the inbox. */
function holdMs(databaseId: string, address: string | null, limits: OperatorLimits, now: number): number {
  return Math.max(
    openings.waitMs(databaseId, 1, limits.supportAnonymousOpensPerHour, now),
    address === null ? 0 : openingsOfAddress.waitMs(addressIn(databaseId, address), 1, limits.supportAnonymousOpensPerAddressPerHour, now),
  );
}

/**
 * Whether the conversation being opened without a user token is held; counts it when it is not. Those
 * held are not counted: after an hour the inbox takes new ones, however long a flood lasts, and one
 * address does not use up the database's.
 */
export function holdsNow(databaseId: string, address: string | null, limits: OperatorLimits, now: number): boolean {
  if (holdMs(databaseId, address, limits, now) > 0) return true;
  openings.add(databaseId, 1, now);
  if (address !== null) openingsOfAddress.add(addressIn(databaseId, address), 1, now);
  return false;
}

/** The conversation that `holdsNow` counted at `now` was not stored. */
export function releaseOpening(databaseId: string, address: string | null, now: number): void {
  openings.takeBack(databaseId, 1, now);
  if (address !== null) openingsOfAddress.takeBack(addressIn(databaseId, address), 1, now);
}

/** Seconds until an image without a user token is taken, or null when it is now. It counts nothing: `countImage` does. */
export const imageWait = (databaseId: string, address: string | null, limits: OperatorLimits, now: number): number | null =>
  seconds(Math.max(images.waitMs(databaseId, 1, limits.supportAnonymousImagesPerHour, now), holdMs(databaseId, address, limits, now)));

export const countImage = (databaseId: string, now: number): void => images.add(databaseId, 1, now);

/** By `resetSupportState`. */
export function resetClientLimits(): void {
  for (const { counters } of Object.values(own)) counters.clear();
  for (const counters of [openings, openingsOfAddress, images]) counters.clear();
  for (const ceiling of ceilings) ceiling.reset();
}
