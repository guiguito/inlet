import type { Db } from '../../db/index.js';
import type { EmailContactRow, EmailDatabaseRow, EmailListRow } from '../../db/schema.js';
import type { Proof } from './consent.js';

export type ConfirmationRequest = {
  database: EmailDatabaseRow;
  /** Its row is locked, and its address is the one to confirm. */
  contact: EmailContactRow;
  list: EmailListRow;
  /** What the record of the confirmation will say; `actor.credentialId` is the key that asked (EM-032, EM-079). */
  proof: Proof;
  /** The person had left the list, or everything: at most once in 30 days when somebody else asks (EM-032). */
  returning: boolean;
};

/**
 * EM-033, EM-035: the one place that asks a person to confirm, in the transaction that made the
 * subscription `pending`. Piece 10 fills it: the row of `email_confirmations`, the message, and
 * the limits. Those of EM-035 (one an hour, three a day per address) send nothing and say nothing;
 * that of EM-032 throws `contact_unsubscribed`, from `email_subscriptions.reconfirmation_at`.
 * Until then nothing is sent, and a `pending` subscription waits.
 *
 * The caller has checked that no suppression stops the message (EM-051).
 */
export async function requestConfirmation(_tx: Db, _request: ConfirmationRequest): Promise<void> {}
