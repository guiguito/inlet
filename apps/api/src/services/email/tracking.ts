import { and, asc, inArray, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailMessageEvents, emailMessages } from '../../db/schema.js';
import { BucketedCounters } from '../../lib/buckets.js';
import type { Tally } from './counters.js';
import { lockEmailDatabase } from './databases.js';
import { holdEndingGoals } from './goals.js';
import { clickedByMachine, type Click } from './machines.js';
import { afterEvent, lockMessages, recordMessageEvents, writeMessages, type MessageChange, type MessageEvent, type MessageFacts, type MessagePatch } from './states.js';
import { grouped } from './suppressions.js';
import type { TrackedLink } from './tracked-links.js';
import { clickEvent, queueWebhookEvents, type WebhookEvent } from './webhook-events.js';

/**
 * Opens and clicks (EM-250 to EM-255). A request is answered first and noted here, in memory; every two seconds,
 * and when the process stops, what was noted is written. A crash loses those two seconds and no more.
 *
 * Nothing about the request is kept: the link, the time, whether a machine made it and, for a person who agreed,
 * the message. That is decided when it is written, with the contact's row held, so that no opening or click is
 * tied to somebody who withdrew their agreement in the meantime.
 */

type Kind = 'opened' | 'clicked';
type Noted = { key: string; kind: Kind; link: TrackedLink; messageId: string | null; simulated: boolean; machine: boolean; at: Date; until: Date; count: number };

/** Hub 7.1: past these in a minute, they are counted together and not stored one by one. */
const PER_MINUTE = { message: 60, link: 6_000 } as const;
/** Kept in memory while PostgreSQL does not answer; past it, counted together by link and in total, so that it grows by no reader. */
const NOTED_MOST = 50_000;
const WRITTEN_AT_ONCE = 1_000;

class Notes {
  readonly waiting = new Map<string, Noted>();
  private readonly rates = new BucketedCounters(10_000, 6, 100_000);
  private place = 0;

  add(given: Omit<Noted, 'key'>): void {
    const now = given.at.getTime();
    const full = this.waiting.size >= NOTED_MOST;
    const one = full ? { ...given, messageId: null } : given;
    const [whose, most] = one.messageId === null ? [one.link.id, PER_MINUTE.link] : [one.messageId, PER_MINUTE.message];
    const apart = !full && this.rates.total(whose, now) < most;
    this.rates.add(whose, 1, now);
    this.keep({ ...one, key: apart ? `${(this.place += 1)}` : ['together', one.kind, one.link.id, one.messageId ?? '', one.simulated, one.machine].join(' ') });
  }

  /** Beside those of its key: what comes back after a failure joins what came meanwhile. */
  keep(one: Noted): void {
    const held = this.waiting.get(one.key);
    if (held) Object.assign(held, { count: held.count + one.count, at: held.at < one.at ? held.at : one.at, until: held.until > one.until ? held.until : one.until });
    else this.waiting.set(one.key, one);
  }

  take(): Noted[] {
    const taken = [...this.waiting.values()].slice(0, WRITTEN_AT_ONCE);
    for (const { key } of taken) this.waiting.delete(key);
    return taken;
  }
}

const notes = new WeakMap<AppContext, Notes>();
const notesOf = (ctx: AppContext): Notes => {
  let found = notes.get(ctx);
  if (!found) notes.set(ctx, (found = new Notes()));
  return found;
};

/** Notes an opening or a click, and waits for nothing. */
export function noteTracked(ctx: AppContext, link: TrackedLink, by: { messageId: string | null; simulated: boolean; machine: boolean }): void {
  const at = new Date();
  notesOf(ctx).add({ kind: link.url === null ? 'opened' : 'clicked', link, ...by, at, until: at, count: 1 });
}

/** Writes what was noted. A pass of the worker every two seconds, and the last act of a stop. */
export async function flushTracking(ctx: AppContext): Promise<void> {
  const own = notesOf(ctx);
  const failed: Noted[] = [];
  let why: unknown;
  for (let taken = own.take(); taken.length > 0; taken = own.take()) {
    const before = failed.length;
    for (const [databaseId, noted] of grouped(taken, ({ link }) => link.databaseId)) {
      try {
        await ctx.db.transaction((tx) => write(tx, databaseId, noted));
      } catch (error) {
        // The email database was deleted: nobody is left to be told.
        if ((error as { code?: unknown }).code === 'email_database_not_found') continue;
        failed.push(...noted);
        why = error;
      }
    }
    // One email database that cannot be written holds back no other; PostgreSQL that is away is not asked fifty times.
    if (failed.length - before === taken.length) break;
  }
  if (failed.length === 0) return;
  for (const one of failed) own.keep(one);
  throw why;
}

async function write(tx: Db, databaseId: string, noted: readonly Noted[]): Promise<void> {
  await lockEmailDatabase(tx, databaseId);
  const held = await personal(tx, databaseId, [...new Set(noted.flatMap(({ messageId }) => messageId ?? []))]);
  const events: MessageEvent[] = [];
  const tallies: Tally[] = [];
  const mine = new Map<string, Noted[]>();
  const count = ({ kind, link, simulated }: Pick<Noted, 'kind' | 'link' | 'simulated'>, machine: boolean, at: Date, n: number) =>
    tallies.push({
      emailDatabaseId: databaseId, sendingId: link.sendingId, sendingKind: link.sendingKind, stream: link.stream, variant: link.variant, onTestConnection: simulated, language: link.language, ...(kind === 'clicked' ? { linkId: link.id } : {}),
      at, figure: kind === 'clicked' ? (machine ? 'machineClicks' : 'clicks') : machine ? 'machineOpens' : 'opens', n,
    });
  const record = ({ kind, link, at, count: n, simulated }: Noted, messageId: string | null, machine: boolean) =>
    events.push({ emailDatabaseId: databaseId, messageId, contentVersionId: link.contentVersionId, linkId: kind === 'clicked' ? link.id : null, language: link.language, variant: link.variant, type: kind, occurredAt: at, machine, count: n, onTestConnection: simulated });

  for (const one of noted) {
    const message = one.messageId === null ? undefined : held.get(one.messageId);
    if (message) mine.set(message.id, [...(mine.get(message.id) ?? []), { ...one, simulated: message.onTestConnection }]);
    else {
      record(one, null, one.machine);
      count(one, one.machine, one.at, one.count);
    }
  }

  const changes: MessageChange[] = [];
  const told: WebhookEvent[] = [];
  for (const [id, own] of mine) {
    const before = held.get(id)!;
    const clicks = own.filter(({ kind }) => kind === 'clicked');
    const earlier = clicks.length === 0 ? [] : await clicksBefore(tx, id, clicks);
    const all: (Click & { count: number })[] = [...earlier.map((one) => ({ ...one, machine: false })), ...clicks.map(({ link, at, machine, count: n }) => ({ linkId: link.id, at, machine, count: n }))];
    const verdicts = clickedByMachine(all, { links: clicks[0]?.link.links ?? 0, delivered: reportedDelivery(before) });

    let now: MessageFacts = before;
    const patch: MessagePatch = {};
    const apply = (more: MessagePatch) => {
      Object.assign(patch, more);
      now = { ...now, ...more };
    };
    // The first clicks of a burst were a person's until the rest of it came.
    const corrected = earlier.filter((_, index) => verdicts[index]);
    if (corrected.length > 0) {
      await tx.update(emailMessageEvents).set({ machine: true, copiedToEventStore: false }).where(and(sql`${emailMessageEvents.messageId} = ${id}`, inArray(emailMessageEvents.id, corrected.map((one) => one.id))));
      for (const one of corrected) {
        const [link] = clicks.map((click) => click.link);
        count({ kind: 'clicked', link: { ...link!, id: one.linkId }, simulated: before.onTestConnection }, false, one.at, -one.count);
        count({ kind: 'clicked', link: { ...link!, id: one.linkId }, simulated: before.onTestConnection }, true, one.at, one.count);
      }
      apply(await clickTimes(tx, before, corrected[0]!.at));
    }
    for (const one of own) {
      const machine = one.kind === 'clicked' ? verdicts[earlier.length + clicks.indexOf(one)]! : one.machine;
      record(one, id, machine);
      count(one, machine, one.at, one.count);
      if (machine) continue;
      if (one.kind === 'clicked') told.push(clickEvent(before, one.link, one.at, one.count));
      const last = one.kind === 'clicked' ? 'lastClickedAt' : 'lastOpenedAt';
      apply({ ...afterEvent(now, { type: one.kind, at: one.at, diagnostic: null }), ...(now[last] === null || now[last]! < one.until ? { [last]: one.until } : {}) });
    }
    if (Object.keys(patch).length > 0) changes.push({ before, patch });
  }
  await recordMessageEvents(tx, events);
  await queueWebhookEvents(tx, databaseId, told);
  await writeMessages(tx, changes, tallies);
}

/**
 * EM-251: of these messages, those that may still be tied to a person, their rows held: tracked so when they left,
 * to a contact who is there and agrees now. The contacts first, which a withdrawal holds.
 */
async function personal(tx: Db, databaseId: string, ids: readonly string[]): Promise<Map<string, MessageFacts>> {
  if (ids.length === 0) return new Map();
  const found = await tx.select({ contactId: emailMessages.contactId }).from(emailMessages).where(and(inArray(emailMessages.id, [...ids]), sql`${emailMessages.emailDatabaseId} = ${databaseId}`, sql`${emailMessages.trackedIndividually}`));
  const contacts = [...new Set(found.flatMap(({ contactId }) => contactId ?? []))];
  if (contacts.length === 0) return new Map();
  const agreeing = new Set((await tx.select({ id: emailContacts.id, choice: emailContacts.trackingChoice }).from(emailContacts).where(inArray(emailContacts.id, contacts)).orderBy(asc(emailContacts.id)).for('key share')).filter(({ choice }) => choice === 'granted').map(({ id }) => id));
  await holdEndingGoals(tx, sql`select sending_id from email_messages where id = any(${sql.param([...ids])}::text[])`);
  return new Map((await lockMessages(tx, ids)).filter((message) => message.emailDatabaseId === databaseId && message.trackedIndividually && message.contactId !== null && agreeing.has(message.contactId)).map((message) => [message.id, message]));
}

/** When a message arrived, as far as somebody reported it. An opening or a click implies a delivery (EM-234), at its own time, which says nothing of how fast it came. */
const reportedDelivery = ({ deliveredAt, acceptedAt, firstOpenedAt, firstClickedAt }: MessageFacts): Date | null =>
  deliveredAt === null || [firstOpenedAt, firstClickedAt].some((seen) => seen !== null && deliveredAt >= seen) ? acceptedAt : deliveredAt;

const NEAR = sql`interval '1 hour'`;

/** The clicks of a message that a person was thought to make, close enough to be one burst with these. */
async function clicksBefore(tx: Db, messageId: string, clicks: readonly Noted[]) {
  const first = Math.min(...clicks.map(({ at }) => at.getTime()));
  const e = emailMessageEvents;
  const rows = await tx
    .select({ id: e.id, linkId: e.linkId, at: e.occurredAt, count: e.count })
    .from(e)
    // `recorded_at` names the partitions to read: a click is written within seconds.
    .where(sql`${e.messageId} = ${messageId} and ${e.recordedAt} > now() - ${NEAR} and ${e.type} = 'clicked' and not ${e.machine} and ${e.occurredAt} >= ${new Date(first - 5_000).toISOString()}::timestamptz`)
    .orderBy(asc(e.occurredAt));
  return rows.map((row) => ({ ...row, linkId: row.linkId ?? '' }));
}

/** The first and last clicks of a person, once those of a burst that began at `since` are a machine's. */
async function clickTimes(tx: Db, message: MessageFacts, since: Date): Promise<MessagePatch> {
  const e = emailMessageEvents;
  const [left] = await tx
    .select({ first: sql<Date | null>`min(${e.occurredAt})`.mapWith(e.occurredAt), last: sql<Date | null>`max(${e.occurredAt})`.mapWith(e.occurredAt) })
    .from(e)
    .where(sql`${e.messageId} = ${message.id} and ${e.type} = 'clicked' and not ${e.machine}`);
  // Events go sooner than messages: a first click that is older than the burst stands without its event.
  const earlier = message.firstClickedAt !== null && message.firstClickedAt < since ? message.firstClickedAt : null;
  return { firstClickedAt: earlier ?? left!.first, lastClickedAt: left!.last ?? earlier };
}
