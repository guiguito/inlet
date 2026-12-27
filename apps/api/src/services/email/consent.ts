import { eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { emailConsentRecords, emailContacts, type EmailContactRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { queueClickRemoval } from './analytics-link.js';
import { forgetTracking } from './states.js';
import { forgetUntoldClicks } from './webhook-events.js';

/** Consent records (EM-034) and the choice about individual tracking (EM-251). */

export type EmailSource = EmailContactRow['source'];
type ConsentRow = typeof emailConsentRecords.$inferInsert;

/** What a change of a subscription or a choice rests on. Never a network address or a user agent. */
export type Proof = {
  source: EmailSource;
  /** Who made the request. Both null when the person acted: what follows is then theirs, not a key's (EM-153). */
  actor: { userId: string | null; credentialId: string | null };
  /** EM-463: the words of the box for tracking that came ticked with a request to subscribe. A confirmation keeps them, and its page asks again beside them. */
  trackingWording?: string | null | undefined;
  /** EM-480: the issue whose page led to the form, for its figures. A confirmation keeps it; a consent record does not. */
  issueId?: string | null | undefined;
} & Partial<Pick<ConsentRow, 'placement' | 'wordingVersion' | 'wording' | 'language' | 'pageAddress' | 'requestedAt' | 'reason' | 'messageId' | 'importId'>>;

/** The proof of a request by a user or a key. `stated`: where the person agreed, in the caller's words (EM-033). */
export function requestProof(principal: Principal, stated?: string): Proof {
  return { source: principal.kind === 'credential' ? 'key' : 'user', actor: actorOf(principal), placement: stated ?? null };
}

export async function recordConsent(tx: Db, record: Pick<ConsentRow, 'contactId' | 'listId' | 'viaListId' | 'state'>, proof: Proof): Promise<void> {
  const { actor, pageAddress, trackingWording: _, issueId: __, ...rest } = proof;
  await tx.insert(emailConsentRecords).values({
    ...record,
    ...rest,
    pageAddress: pageAddress?.split(/[?#]/)[0] ?? null,
    actorUserId: actor.userId,
    actorCredentialId: actor.credentialId,
  });
}

/**
 * EM-251, EM-034: the choice, with its proof. The caller holds the contact's row. A refusal is the
 * person's: like an unsubscribe (EM-014, EM-032), nobody else turns it into an agreement.
 * Answers whether it changed.
 */
export async function chooseTracking(tx: Db, contact: EmailContactRow, choice: 'granted' | 'refused', proof: Proof): Promise<boolean> {
  if (contact.trackingChoice === choice) return false;
  const byRequest = proof.source === 'key' || proof.source === 'user' || proof.source === 'import' || proof.source === 'bulk';
  if (choice === 'granted' && contact.trackingChoice === 'refused' && byRequest) {
    throw apiError('contact_unsubscribed', `The contact ${contact.id} refused individual tracking. Only they can change that, in their preference centre.`);
  }
  await tx.update(emailContacts).set({ trackingChoice: choice, updatedAt: new Date() }).where(eq(emailContacts.id, contact.id));
  await recordConsent(tx, { contactId: contact.id, listId: null, state: choice }, proof);
  if (contact.trackingChoice === 'granted') await forgetIndividualTracking(tx, contact);
  return true;
}

/**
 * EM-251: what a withdrawal deletes, in its transaction: the individual opens and clicks of the contact's messages
 * and their events, and the news of a click that no webhook has taken yet. Their copies in the event store and in the linked analytics database go with records that the workers of the copies read.
 */
async function forgetIndividualTracking(tx: Db, contact: EmailContactRow): Promise<void> {
  await forgetTracking(tx, contact.id);
  await forgetUntoldClicks(tx, contact);
  if (contact.userId !== null) await queueClickRemoval(tx, contact.emailDatabaseId, contact.userId);
  await tx.execute(sql`insert into email_pending_erasures (email_database_key, kind, subject, created_at) select key, 'withdrawal', ${contact.id}, clock_timestamp() from email_databases where id = ${contact.emailDatabaseId}`);
}
