import { and, eq, inArray, sql } from 'drizzle-orm';
import { canonicalTimezone, instantOf, waveSize, type SendingState } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailNewsletters, emailSegments, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import type { EmailActivityKind } from './activity.js';
import { stillThere } from './audience.js';
import { cappedSql } from './cap.js';
import { lockEmailDatabase } from './databases.js';
import { releasedMore } from './delivery.js';
import { isHeld } from './hold.js';
import { preflightSending, type SendingPreflight } from './preflight.js';
import { assertSameAnswer, isRestored, putBack, recordAsLeft, takeAnswer, untriedSql } from './restored-sendings.js';
import { sendingMoved } from './sending-notices.js';
import { alreadyLeft, backToDraft, clearDraw, findSending, freezeSending, goesOnHeld, hasLeft, listNames, moveSending, startedBy, startedByKey, stateConflict, versionOf, withNewsletter, wordOf, type SendingRow } from './sending-states.js';
import { assertMaySend, assertMaySendToMany, assertRecipientCount, sendingPage } from './sending-to-many.js';
import { nudgeSendings } from './sending-runner.js';
import { assertLater, keepChanges, same, staleRevision } from './sendings.js';
import { setWinner, type Variant } from './variants.js';
import { assertReleasable, nextWave, receiving, releaseWave } from './waves.js';

/**
 * What people and keys do with an issue or a campaign (EM-150, EM-151, EM-217, EM-471, EM-472, EM-604), for both kinds.
 *
 * An act that makes it leave says whether the caller may, runs pre-flight and compares the number, outside any transaction, since that
 * may take seconds. Then, holding the email database against another act and against a change of its settings, it finds the
 * sending as it was read, or refuses. What moves it is conditional on the state it leaves (`moveSending`). Nothing leaves here: the runner is told.
 */

/** `revision`: of what the person had on screen. Another one refuses, instead of sending what somebody typed since. */
export type Confirmed = { confirmRecipientCount?: number | undefined; promotesNothing?: boolean | undefined; revision?: number | undefined };

/** What is written, the version that was frozen, or, of one already drawn, who is still to receive that version. */
type Counted = 'draft' | 'version' | 'left';

type Rules = {
  /** What a key cannot do to it, and what cannot be done with it. */
  what: readonly [act: string, passive: string];
  from: readonly SendingState[];
  /** Whether it makes messages leave, now or later (EM-150). */
  sends?: { promotesNothing?: boolean | undefined };
  /** EM-151, EM-440: what is checked and counted: the draft, the version that was frozen, or whichever of the two its state says. */
  confirms?: { input: Confirmed; of: (sending: SendingRow) => Counted; /** When it is to leave, unless its schedule says so (`leavesAt`). */ at?: Date };
  /** What ends a hold says, of one that was restored from a backup, whether it had left. `answered`: what is done to it only once somebody has. */
  ends?: { hadLeft: boolean | undefined; /** It forgets who was drawn too, which it cannot once a message has left. */ clears?: true } | 'answered';
  /** Null when what it does records its own. */
  activity: EmailActivityKind | null;
};
/** Section 11: of an issue or a campaign that a backup brought back. */
export type Restored = { hadLeft?: boolean | undefined };
type Changed = { row: SendingRow | null; details?: Record<string, unknown> };

async function act(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, rules: Rules, change: (tx: Db, sending: SendingRow, recipients: number) => Promise<Changed>): Promise<SendingRow> {
  const { what: [verb, passive], from, sends, confirms, ends, activity } = rules;
  const seen = await findSending(ctx.db, database.id, id);
  const what = `${verb} this ${wordOf(seen)}`;
  if (sends) await assertMaySend(ctx, database, principal, seen, what, sends.promotesNothing);
  if (activity !== 'sending_stopped') assertPersonEnds(principal, seen, what);
  if (!from.includes(seen.state)) throw stateConflict(seen, passive);
  if (ends) assertAnswered(ctx, database, seen, ends);
  // What an issue takes from its newsletter, the name of a list, and the rules of its segments until its people are drawn, are no part of the revision.
  const takes = async (db: Db, sending: SendingRow) => {
    const draft = await withNewsletter(db, sending, sending.draft);
    const { segmentId, exclude } = draft.audience;
    const named = sending.audienceSize === null ? [...sending.segmentIds, ...(segmentId === undefined ? [] : [segmentId]), ...exclude.segments] : [];
    const rules = named.length === 0 ? [] : await db.select({ id: emailSegments.id, definition: emailSegments.definition }).from(emailSegments).where(and(eq(emailSegments.emailDatabaseId, database.id), inArray(emailSegments.id, named))).orderBy(emailSegments.id);
    return { from: { draft, ...(await listNames(db, database, draft.listId)) }, rules };
  };
  const taken = confirms ? await takes(ctx.db, seen) : null;
  const recipients = confirms ? await confirmed(ctx, database, seen, confirms) : 0;
  // While it is still held, so that whatever stops this between two batches leaves it where it was.
  if (isRestored(seen) && typeof ends === 'object') {
    // Refused before it answers for whoever asked.
    if (!ends.hadLeft && (ends.clears || heldEarly(seen)) && (await hasLeft(ctx.db, id, untriedSql))) throw alreadyLeft(seen, passive);
    await takeAnswer(ctx, database, seen, ends.hadLeft!);
    await (ends.hadLeft ? recordAsLeft : putBack)(ctx, seen);
  }
  const row = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    // An Admin may have turned key sending off meanwhile.
    if (sends) assertMaySendToMany(ctx, now!, principal, what, sendingPage(seen));
    const sending = await findSending(tx, database.id, id, true);
    if (activity !== 'sending_stopped') assertPersonEnds(principal, sending, what);
    if (!from.includes(sending.state)) throw stateConflict(sending, passive);
    if (ends) assertAnswered(ctx, now!, sending, ends);
    // What was checked and counted is what is sent.
    if (confirms && sending.revision !== seen.revision) throw staleRevision(sending, seen.revision);
    if (confirms && (['state', 'versionRevision', 'contentVersionId', 'audienceSize'] as const).some((field) => sending[field] !== seen[field])) {
      throw apiError('sending_state_conflict', `Somebody changed this ${wordOf(sending)} meanwhile: it is now ${sending.state === 'draft' ? 'a draft' : sending.state}. Look at it again.`);
    }
    if (taken) {
      const { from: gives, rules } = await takes(tx, sending);
      const what = !same(gives, taken.from) ? (sending.kind === 'issue' ? 'the newsletter' : 'the list') : !same(rules, taken.rules) ? 'a segment' : null;
      if (what) throw apiError('sending_state_conflict', `Somebody changed ${what} of this ${wordOf(sending)} meanwhile. Look at it again.`);
    }
    const { row: moved, details } = await change(tx, sending, recipients);
    if (!moved) throw stateConflict(await findSending(tx, database.id, id), passive);
    await sendingMoved(tx, moved, activity && { kind: activity, principal, ...(details ? { details } : {}) }, principal);
    return moved;
  });
  nudgeSendings(ctx);
  return row;
}

/** The number of people, once pre-flight has passed and the caller has given it. */
async function confirmed(ctx: AppContext, database: EmailDatabaseRow, sending: SendingRow, { input, of, at }: NonNullable<Rules['confirms']>): Promise<number> {
  if (input.revision !== undefined && input.revision !== sending.revision) throw staleRevision(sending, input.revision);
  const counted = of(sending);
  const draft = counted === 'draft' ? sending.draft : versionOf(sending);
  assertReleasable(draft, database);
  const found = await preflightOf(ctx, database, sending, counted, at);
  if (!found.sendable) throw preflightFailed(sending, found);
  const recipients = found.recipients!;
  assertRecipientCount(input.confirmRecipientCount, recipients);
  return recipients;
}

/** One that was held before its time goes back to it (`confirmHeld`), and is drawn then, whoever was drawn for an answer that a second restore took back. */
const heldEarly = ({ state, scheduledAt, releasedPlace }: SendingRow): boolean => state === 'held' && releasedPlace === 0 && scheduledAt !== null && scheduledAt.getTime() > Date.now();
const leavesAt = (sending: SendingRow): Date | null => (sending.state === 'scheduled' || heldEarly(sending) ? sending.scheduledAt : null);

/** EM-153: what was held because key sending was turned off goes on when a person says so, even once it is on again. A draft made of it could be sent, so that is an end as well; stopping it is not. */
function assertPersonEnds(principal: Principal, sending: SendingRow, what: string): void {
  if (principal.kind === 'credential' && isRestored(sending)) throw apiError('insufficient_scope', `A key cannot ${what}: this email database was restored from a backup, and only a signed-in person says whether it had left.`);
  if (principal.kind === 'credential' && sending.state === 'held' && sending.heldReason === 'key_sending_off') throw apiError('insufficient_scope', `A key cannot ${what}: it was held because key sending was turned off, and only a signed-in person lets it go on.`);
}

/** Section 11: nothing here knows whether it left after the backup, so nobody lets it go on, or makes a draft of it, without saying it. */
function assertAnswered(ctx: AppContext, database: EmailDatabaseRow, sending: SendingRow, ends: NonNullable<Rules['ends']>): void {
  const hadLeft = ends === 'answered' ? undefined : ends.hadLeft;
  if (!isRestored(sending)) {
    if (hadLeft !== undefined) throw apiError('validation_failed', `This ${wordOf(sending)} was not brought back by a backup, so nobody has to say whether it had left.`, [{ path: 'hadLeft', code: 'invalid', message: 'Leave it out.' }]);
    return;
  }
  if (isHeld(ctx, database)) throw stateConflict(sending, 'go on: this email database was restored from a backup. Release it first');
  if (ends === 'answered') throw stateConflict(sending, 'be updated until a signed-in person has said whether it had left since the backup. Confirm it or make it a draft, with `hadLeft`');
  if (hadLeft === undefined) throw apiError('confirmation_mismatch', `This ${wordOf(sending)} was brought back by a backup, and may have left since. Look at the inbox of a reader, or at what your mail provider sent, and repeat the request with \`hadLeft\`: false lets it go on, and true ends it.`, [{ path: 'hadLeft', code: 'required', message: 'Say true or false.' }]);
  assertSameAnswer(sending, hadLeft);
}

/** EM-440 of what is written, or of the version that waits, with the number that confirming it asks for: of who may receive it when it leaves. */
export async function preflightOf(ctx: AppContext, database: EmailDatabaseRow, sending: SendingRow, of: Counted, at: Date | null = leavesAt(sending)): Promise<SendingPreflight> {
  if (of === 'draft' || sending.version === null) return preflightSending(ctx, database, sending, await withNewsletter(ctx.db, sending, sending.draft), { at });
  return preflightSending(ctx, database, sending, sending.version, of === 'left' ? { left: await stillToReceive(ctx.db, database, sending) } : { at });
}
/** Of the version of a sending: a new count until it is drawn. */
export const versionCounted = ({ audienceSize }: SendingRow): Counted => (audienceSize === null ? 'version' : 'left');

function preflightFailed(sending: SendingRow, { checks }: SendingPreflight) {
  const failures = checks.flatMap(({ check, findings }) => findings.filter(({ status }) => status === 'failure').map(({ message }) => ({ path: check as string, code: 'preflight_failed', message })));
  return apiError('preflight_failed', `This ${wordOf(sending)} cannot be sent: ${failures.length === 1 ? 'a check has' : `${failures.length} checks have`} failed. ${failures[0]?.message ?? ''}`.trim(), failures);
}

/** Of one already drawn, who has not been sent theirs, whether their message is made or not, and may receive it as the cap is now (EM-151). */
export async function stillToReceive(db: Db, database: EmailDatabaseRow, sending: SendingRow): Promise<number> {
  const over = cappedSql(database, versionOf(sending), sql`a.contact_id`, new Date(), sql`m.id`);
  const { rows } = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from email_audience a left join email_messages m on m.sending_id = a.sending_id and m.contact_id = a.contact_id and m.sending_kind in ('issue', 'campaign')
    where a.sending_id = ${sending.id} and not a.held_out and not a.capped and ${stillThere(sql`a.contact_id`)} and (a.place > ${sending.stagedPlace} or m.state in ('pending', 'queued') or ${untriedSql}) and not ${over}`);
  return rows[0]!.n;
}

/** EM-471: at once. The runner draws who it is for, and holds it if they have grown since the number was confirmed. */
export const sendNow = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, input: Confirmed): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['send', 'be sent'], from: ['draft'], sends: input, confirms: { input, of: () => 'draft' }, activity: 'sending_sent' }, async (tx, sending, recipients) => ({
    row: await moveSending(tx, id, ['draft'], { ...(await freezeSending(ctx, tx, database, sending)), state: 'sending', confirmedCount: recipients, startedAt: new Date(), ...startedBy(principal) }),
    details: { recipients },
  }));

/**
 * EM-151, EM-471: at the time those clocks show. A draft is frozen as it is; one that is scheduled already, or held before anything left, is moved with the
 * version it has, and the changes beside it stay there (EM-472).
 */
export async function schedule(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, input: Confirmed & Restored & { local: string; timezone?: string | undefined }): Promise<SendingRow> {
  const { newsletterId } = await findSending(ctx.db, database.id, id);
  const [newsletter] = newsletterId === null ? [] : await ctx.db.select({ timezone: emailNewsletters.timezone }).from(emailNewsletters).where(eq(emailNewsletters.id, newsletterId));
  const timezone = canonicalTimezone(input.timezone ?? newsletter?.timezone ?? database.timezone);
  if (timezone === null) throw apiError('timezone_invalid', `${input.timezone} is not a timezone. Use a name such as Europe/Paris.`, [{ path: 'timezone', code: 'timezone_invalid', message: 'Use a name such as Europe/Paris.' }]);
  // EM-470. Somebody whose page still shows another one learns it here, and not from the hour their readers get it.
  if (newsletter && timezone !== newsletter.timezone) throw apiError('validation_failed', `An issue leaves by the clocks of its newsletter, ${newsletter.timezone}. Give the time there, or change the timezone of the newsletter.`, [{ path: 'timezone', code: 'invalid', message: `Leave it out, or give ${newsletter.timezone}.` }]);
  const { at } = instantOf(input.local, timezone);
  if (at.getTime() <= Date.now()) throw apiError('validation_failed', `${input.local.replace('T', ' ')} in ${timezone} has passed. Give a later time, or send it now.`, [{ path: 'local', code: 'invalid', message: 'Give a later time.' }]);
  return act(ctx, database, principal, id, { what: ['schedule', 'be scheduled'], from: ['draft', 'scheduled', 'held'], sends: input, confirms: { input, at, of: ({ state }) => (state === 'draft' ? 'draft' : 'version') }, ends: { hadLeft: refuseLeft(input.hadLeft), clears: true }, activity: 'sending_scheduled' }, async (tx, sending, recipients) => {
    const frozen = sending.state === 'draft' ? await freezeSending(ctx, tx, database, sending) : sending.state === 'held' ? await clearDraw(tx, sending, 'be scheduled') : {};
    const row = await moveSending(tx, id, [sending.state], { ...frozen, state: 'scheduled', scheduledAt: at, scheduledLocal: input.local, scheduledTimezone: timezone, confirmedCount: recipients, ...startedBy(principal) });
    return { row, details: { at: at.toISOString(), timezone, recipients, moved: sending.state === 'scheduled' } };
  });
}

/** EM-217, EM-472: a draft again, with what was typed. One that is held or failed too, while nothing of it has left. */
export const unschedule = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { hadLeft }: Restored = {}): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['unschedule', 'go back to being a draft'], from: ['scheduled', 'held', 'failed'], ends: { hadLeft: refuseLeft(hadLeft), clears: true }, activity: 'sending_unscheduled' }, async (tx, sending) => ({ row: await backToDraft(tx, sending) }));

/** EM-472, EM-453: what was typed since, with the brand and the sender of now, takes the place of the version that waits. Its time does not change, and one that is held stays so. */
export const updateScheduled = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, input: Confirmed): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['update', 'be updated'], from: ['scheduled', 'held'], sends: input, confirms: { input, of: () => 'draft' }, ends: 'answered', activity: 'sending_updated' }, async (tx, sending, recipients) => ({
    row: await moveSending(tx, id, [sending.state], { ...(await clearDraw(tx, sending, 'be updated')), ...(await freezeSending(ctx, tx, database, sending)), confirmedCount: recipients, ...startedBy(principal) }),
    details: { recipients },
  }));

/**
 * EM-151, EM-217: a person has read why it is held, and it goes on: at once when it was held at its time. The number is of who would receive it now, or, once
 * they are drawn, of who has not been sent theirs. Without news of its messages, the guard then judges only what leaves afterwards. One held because key sending
 * was turned off goes back to what it was: scheduled, when its time has not come; or with its next wave on hold.
 *
 * Of one that a backup brought back, they say whether it had left. It had: nothing leaves, so no number is asked for, and it ends (`restored-sendings.ts`).
 */
export const confirmHeld = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { hadLeft, ...input }: Confirmed & Restored): Promise<SendingRow> =>
  hadLeft === true ? hasGone(ctx, database, principal, id) :
  act(ctx, database, principal, id, { what: ['confirm', 'be confirmed'], from: ['held'], sends: input, confirms: { input, of: versionCounted }, ends: { hadLeft }, activity: 'sending_confirmed' }, async (tx, sending, recipients) => {
    const details = { reason: sending.heldReason, ...(hadLeft === undefined ? {} : { hadLeft }), recipients };
    if (heldEarly(sending)) return { row: await moveSending(tx, id, ['held'], { ...(await clearDraw(tx, sending, 'wait for its time')), state: 'scheduled', confirmedCount: recipients, ...startedBy(principal) }), details };
    const row = await moveSending(tx, id, ['held'], {
      ...(await keepChanges(tx, sending)), state: 'sending', startedAt: sending.startedAt ?? new Date(), ...(sending.audienceSize === null ? { confirmedCount: recipients } : {}), ...(sending.heldReason === 'events_missing' || sending.heldDetails?.eventsMissing || sending.heldDetails?.guard ? { guardSince: new Date() } : {}), ...startedBy(principal),
    });
    return { row: row && sending.heldDetails?.waveHeld ? await moveSending(tx, id, ['sending'], WAVE_HELD()) : row, details };
  }).then(goesOn(ctx));

const hasGone = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['confirm', 'be confirmed'], from: ['held'], ends: { hadLeft: true }, activity: 'sending_confirmed' }, async (tx, sending) => {
    const { rows } = await tx.execute<{ unknown: number; waiting: boolean }>(sql`select count(*) filter (where state = 'unknown')::int as unknown, coalesce(bool_or(state in ('pending', 'queued', 'sending')), false) as waiting from email_messages where sending_id = ${id}`);
    // What still waits would be canceled, which says that nobody received it.
    if (sending.stagedAt === null || rows[0]!.waiting) throw stateConflict(sending, 'end yet: some of its messages are not recorded. Repeat the request');
    return { row: await moveSending(tx, id, ['held'], { state: 'stopped' }), details: { reason: sending.heldReason, hadLeft: true, unknown: rows[0]!.unknown } };
  });
/** Of an act that makes it a draft, or sends it at another time. */
function refuseLeft(hadLeft: boolean | undefined): boolean | undefined {
  if (hadLeft === true) throw apiError('validation_failed', 'What had left is not sent at another time. Confirm it with `hadLeft: true`, which ends it.', [{ path: 'hadLeft', code: 'invalid', message: 'Confirm it instead.' }]);
  return hadLeft;
}

/** EM-229, EM-604: no attempt begins once this has committed. With an end, it is also what makes it leave again (EM-150). */
export async function pause(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { until, promotesNothing }: { until?: Date | undefined; promotesNothing?: boolean | undefined } = {}): Promise<SendingRow> {
  assertLater(until);
  return act(ctx, database, principal, id, { what: ['pause', 'be paused'], from: ['sending'], ...(until ? { sends: { promotesNothing } } : {}), activity: 'sending_paused' }, async (tx) => ({
    row: await moveSending(tx, id, ['sending'], { state: 'paused', pausedBy: 'person', pausedUntil: until ?? null, ...(until ? startedByKey(principal) : {}) }),
    details: { by: 'person', until: until?.toISOString() ?? null },
  }));
}

/** EM-229: where it stopped, waves already released included. Its number was confirmed when it started. After the guard's pause, it judges what is accepted from now on (EM-263), and a next wave that a person had put on hold stays there: they said nothing of it. */
export const resume = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { promotesNothing }: { promotesNothing?: boolean | undefined } = {}): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['resume', 'be resumed'], from: ['paused'], sends: { promotesNothing }, activity: 'sending_resumed' }, async (tx, { pausedBy, pausedFigures }) => {
    const row = await moveSending(tx, id, ['paused'], { state: 'sending', ...(pausedBy === 'guard' ? { guardSince: new Date() } : {}), ...startedBy(principal) });
    const waveHeld = pausedFigures?.waveHeld === true;
    return { row: row && waveHeld ? await moveSending(tx, id, ['sending'], WAVE_HELD()) : row, details: { by: pausedBy, ...(waveHeld ? { waveHeld } : {}) } };
  }).then(goesOn(ctx));

const WAVE_HELD = () => ({ state: 'held', heldReason: 'wave_held', heldAt: new Date(), heldDetails: {} }) as const;

/** EM-229, EM-616: for good. The runner cancels what has not left, a batch after the other; the queue passes over it from now on. */
export const stop = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['stop', 'be stopped'], from: ['sending', 'paused', 'held'], activity: 'sending_stopped' }, async (tx) => ({ row: await moveSending(tx, id, ['sending', 'paused', 'held'], { state: 'stopped' }) }));

export type Release = Pick<Confirmed, 'confirmRecipientCount' | 'promotesNothing'> & {
  /** One of the two (EM-613). */
  people?: number | undefined;
  percent?: number | undefined;
  /** The number of the wave they saw coming: another one means that it was released, by somebody else or by the same request sent before. */
  wave: number;
};

/**
 * EM-613: the next wave now, of the size a person gives, once they have said how many people that is. Whatever the plan says of it, and with no regard to what was
 * heard of the waves before, which its page shows them. One that is held for its next wave alone, or for want of news, goes on with it.
 */
export const release = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { people, percent, wave, confirmRecipientCount, promotesNothing }: Release): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['release a wave of', 'release a wave'], from: ['sending', 'held'], sends: { promotesNothing }, activity: null }, async (tx, sending) => {
    if (sending.state === 'held' && !goesOnHeld(sending)) throw stateConflict(sending, 'release a wave until it is confirmed');
    if (sending.stagedAt === null) throw stateConflict(sending, 'release a wave yet: its messages are being made. Try again in a moment');
    const next = await nextWave(tx, sending);
    if (next === null) throw stateConflict(sending, 'release a wave: everybody was released');
    if (next.waits) throw apiError('sending_state_conflict', `The others wait for the winner of the test of this ${wordOf(sending)}. Choose the version they receive, and then release the wave.`, [{ path: 'winner', code: 'sending_state_conflict', message: 'Choose a or b first.' }]);
    // Whoever presses twice, or on a page that was not read again, does not release the wave after it.
    if (wave !== next.number) throw apiError('sending_state_conflict', `The next wave is now wave ${next.number}: somebody released the one before, or the plan did. Look at it again.`, [{ path: 'wave', code: 'sending_state_conflict', message: String(next.number) }]);
    const size = waveSize(people === undefined ? { percent: percent! } : { people }, receiving(sending), next.left);
    assertRecipientCount(confirmRecipientCount, size);
    const going = await moveSending(tx, id, [sending.state], { state: 'sending', ...(sending.heldReason === 'events_missing' ? { guardSince: new Date() } : {}), ...startedBy(principal) });
    await releaseWave(tx, going!, size, principal);
    return { row: await findSending(tx, database.id, id) };
  }).then(goesOn(ctx));

/** EM-612, EM-217: its next wave waits for a person, who confirms it or releases it. What was released goes on. `wave`: the number of the one they saw coming, null when there was none; left out, whichever is next. */
export const hold = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, wave?: number | null): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['hold', 'be held'], from: ['sending'], activity: 'sending_held' }, async (tx, sending) => {
    if (sending.audienceSize !== null && sending.releasedPlace >= sending.audienceSize) throw stateConflict(sending, 'be held: everybody was released. Pause it');
    const next = wave === undefined ? null : ((await nextWave(tx, sending))?.number ?? null);
    if (wave !== undefined && wave !== next) throw apiError('sending_state_conflict', `${next === null ? 'There is no next wave yet: nobody is drawn' : `The next wave is now wave ${next}`}. Nothing was held. Look at it again, or pause it, which stops what was released too.`, [{ path: 'wave', code: 'sending_state_conflict', message: String(next) }]);
    return { row: await moveSending(tx, id, ['sending'], WAVE_HELD()), details: { reason: 'wave_held' } };
  });

/**
 * EM-618: the version that everybody outside the test receives, chosen by a person before any rule, once the whole test was released. It releases nothing that waits for a
 * person, the guard or a pause. Of one whose test was of everybody, or that is over, it is kept for its report.
 */
export const chooseVariant = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { winner, promotesNothing }: { winner: Variant; promotesNothing?: boolean | undefined }): Promise<SendingRow> =>
  act(ctx, database, principal, id, { what: ['choose the version for', 'be given a winner'], from: ['sending', 'paused', 'held', 'sent', 'stopped'], sends: { promotesNothing }, activity: 'variant_chosen' }, async (tx, sending) => {
    if (sending.testSize === 0) throw stateConflict(sending, 'be given a winner: it tests nothing');
    if (sending.releasedPlace < sending.testSize) throw stateConflict(sending, 'be given a winner yet: some people of its test were not released');
    if (sending.winner !== null) throw stateConflict(sending, `be given another winner: version ${sending.winner.toUpperCase()} was chosen`);
    return { row: await setWinner(tx, sending, { winner, by: 'person' }, startedBy(principal)), details: { winner, by: 'person' } };
  });

const goesOn = (ctx: AppContext) => (row: SendingRow): SendingRow => {
  releasedMore(ctx);
  return row;
};
