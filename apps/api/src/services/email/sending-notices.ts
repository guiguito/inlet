import type { WebhookEventName } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity, type EmailActivityKind } from './activity.js';
import { announceEntry, sendingGoesOn, sendingHeld, sendingPaused, settleSending } from './notices.js';
import { countsOf } from './reports.js';
import type { SendingRow } from './sending-states.js';
import { queueWebhookEvents } from './webhook-events.js';

/**
 * What is told of an issue or a campaign that changes state (EM-120 to EM-123, EM-131): the activity, the condition that lasts, one Slack message and one webhook. Whatever moves one calls this
 * at the end of the same transaction, which holds the sending, with the row as it then is. So of two workers only the one that moved it tells, and a state passed through on the way is no news.
 */

/** Figures and settings, and nothing of a person. */
async function tell(tx: Db, sending: SendingRow, event: WebhookEventName, more: Record<string, unknown>): Promise<void> {
  const { id, kind, name, key, state, stream, listId, newsletterId, emailDatabaseId } = sending;
  await queueWebhookEvents(tx, emailDatabaseId, [{ event, occurredAt: new Date(), listId, ...(stream ? { stream } : {}), data: { sendingId: id, sendingKind: kind, name, key, newsletterId, state, stream, listId, ...more } }]);
}

const people = ({ audienceSize, heldOut }: SendingRow): number => (audienceSize ?? 0) - heldOut;

export async function sendingMoved(tx: Db, sending: SendingRow, entry: { kind: EmailActivityKind; principal: Principal | null; details?: Record<string, unknown> } | null, principal: Principal | null = entry?.principal ?? null): Promise<void> {
  const { id, emailDatabaseId: databaseId, state } = sending;
  const activity = entry && (await recordEmailActivity(tx, { databaseId, subjectId: id, ...entry }));
  const about = { databaseId, sendingId: id, name: sending.name, what: sending.kind };
  if (state === 'held') {
    const { confirmed, recipients, checks } = sending.heldDetails ?? {};
    const found = { reason: sending.heldReason, ...(confirmed === undefined ? {} : { confirmed }), ...(recipients === undefined ? {} : { recipients }) };
    const { userId, credentialId } = principal ? actorOf(principal) : { userId: null, credentialId: null };
    if (await sendingHeld(tx, about, { ...found, message: checks?.[0]?.message ?? null, openedBy: userId, credentialId })) await tell(tx, sending, 'sending.held', found);
  } else if (state === 'paused' && sending.pausedBy === 'guard') {
    const figures = sending.pausedFigures!;
    const measure = figures.bounces.crossed ? 'bounces' : 'complaints';
    const { count, of, limitPercent } = figures[measure];
    if (await sendingPaused(tx, about, { measure, count, of, limitPercent, sent: (await countsOf(tx, sending)).accepted, people: people(sending) })) await tell(tx, sending, 'sending.paused', { by: 'guard', until: null, bounces: figures.bounces, complaints: figures.complaints });
  } else if (state === 'sending' || state === 'scheduled') {
    await sendingGoesOn(tx, about, principal?.kind === 'user' ? (actorOf(principal).userId ?? undefined) : undefined);
  } else await settleSending(tx, about);
  if (entry?.kind === 'sending_paused' && sending.pausedBy === 'person') await tell(tx, sending, 'sending.paused', { by: 'person', until: sending.pausedUntil?.toISOString() ?? null });
  if (entry?.kind === 'sending_finished' || entry?.kind === 'sending_failed') {
    await announceEntry(tx, databaseId, entry.kind === 'sending_failed' ? 'email_sending_failed' : 'email_sending_finished', activity!);
    await tellEnd(tx, sending);
  }
}

/** It is over, by itself or once what a person stopped is canceled. */
export async function tellEnd(tx: Db, sending: SendingRow): Promise<void> {
  const { recipients, accepted, delivered, bouncedHard, bouncedSoft, complained, unsubscribed, failed, unknown, canceled, skipped } = await countsOf(tx, sending);
  await tell(tx, sending, sending.state === 'failed' ? 'sending.failed' : 'sending.finished', { figures: { recipients, accepted, delivered, bouncedHard, bouncedSoft, complained, unsubscribed, failed, unknown, canceled, skipped } });
}
