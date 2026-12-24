import type { Db } from '../../db/index.js';

/**
 * The two places where a warm-up plan meets the queue (EM-265 to EM-268). Piece 11 fills them from
 * `email_warmups`; until then no plan runs.
 */

/**
 * EM-266: how many marketing and service messages may still leave today from a domain, and when the next
 * day of the plan begins, in the database's timezone. Null: no plan holds them. Asked by the bulk lane
 * for each domain of what it claimed; those beyond wait until then with the reason `warmup`.
 */
export async function warmupRoom(_tx: Db, _databaseId: string, _senderDomain: string): Promise<{ messages: number; until: Date } | null> {
  return null;
}

/** EM-268: messages of any stream were attempted from this domain. In the transaction that records the attempt. */
export async function countTowardWarmup(_tx: Db, _databaseId: string, _senderDomain: string, _messages: number): Promise<void> {}
