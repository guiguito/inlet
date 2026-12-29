import { eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportBlocks } from '../../db/schema.js';
import type { OperatorLimits } from '../../env.js';
import { MAILBOX_PROVIDERS } from '../email/counters.js';
import { blockValues } from './proof.js';
import type { FilteredReason } from './triage.js';

/** What is not to be trusted, or not now, of a message that came by email (SU-062 to SU-064). It writes nothing. */

/** SU-064: anybody may have an address there, so to block the domain would silence people who have nothing to do with one another. */
export const PUBLIC_MAILBOX_DOMAINS: ReadonlySet<string> = new Set([
  ...MAILBOX_PROVIDERS,
  'outlook.fr', 'outlook.de', 'outlook.es', 'hotmail.fr', 'hotmail.co.uk', 'hotmail.de', 'hotmail.es', 'hotmail.it', 'live.fr', 'live.co.uk', 'live.nl', 'passport.com',
  'yahoo.fr', 'yahoo.co.uk', 'yahoo.de', 'yahoo.es', 'yahoo.it', 'yahoo.ca', 'yahoo.co.in', 'yahoo.co.jp', 'yahoo.com.br', 'yahoo.com.au', 'ymail.com', 'rocketmail.com', 'myyahoo.com', 'aim.com',
  'mac.com', 'protonmail.com', 'protonmail.ch', 'pm.me', 'gmx.net', 'gmx.com', 'gmx.at', 'gmx.ch', 'gmx.fr', 't-online.de', 'freenet.de', 'arcor.de', 'posteo.de', 'mailbox.org', 'tutanota.com', 'tutanota.de', 'tuta.io', 'tuta.com',
  'wanadoo.fr', 'sfr.fr', 'neuf.fr', 'laposte.net', 'bbox.fr', 'numericable.fr', 'libero.it', 'virgilio.it', 'tiscali.it', 'tim.it', 'alice.it', 'telefonica.net', 'terra.es',
  'btinternet.com', 'sky.com', 'virginmedia.com', 'ntlworld.com', 'talktalk.net', 'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'shaw.ca', 'rogers.com', 'sympatico.ca',
  'bigpond.com', 'optusnet.com.au', 'xtra.co.nz', 'ziggo.nl', 'kpnmail.nl', 'telenet.be', 'skynet.be', 'bluewin.ch', 'telia.com', 'wp.pl', 'o2.pl', 'onet.pl', 'interia.pl', 'seznam.cz',
  'mail.ru', 'bk.ru', 'inbox.ru', 'list.ru', 'yandex.ru', 'yandex.com', 'ya.ru', 'rambler.ru', 'ukr.net', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com', 'foxmail.com', 'naver.com', 'daum.net', 'hanmail.net', 'docomo.ne.jp', 'ezweb.ne.jp', 'softbank.ne.jp',
  'uol.com.br', 'bol.com.br', 'terra.com.br', 'rediffmail.com', 'zoho.com', 'zohomail.com', 'mail.com', 'email.com', 'fastmail.com', 'fastmail.fm', 'hey.com', 'duck.com', 'hushmail.com', 'privaterelay.appleid.com', 'mozmail.com', 'simplelogin.com',
]);

export const domainOf = (key: string): string => key.slice(key.lastIndexOf('@') + 1);

/** By the address or its domain, as the message gives it, proven or not. `key`: normalised. An address that was erased is found by its hash. */
export async function isSenderBlocked(tx: Db, databaseId: string, key: string): Promise<boolean> {
  const values = await blockValues(tx, databaseId, key);
  const b = supportBlocks;
  return (await tx.$count(b, sql`${eq(b.supportDatabaseId, databaseId)} and ((${b.kind} = 'address' and ${b.value} = any(${sql.param(values)}::text[])) or (${b.kind} = 'domain' and ${b.value} = ${domainOf(key)}))`)) > 0;
}

/** What the ledger keeps of a mail from a blocked sender. */
export const BLOCKED = 'blocked';

/** Of all that arrived for this support database, by the ledger, the message at hand not counted, nor what nobody waits for: spam and blocked senders would otherwise close the inbox to everybody. */
export async function isTooMuch(tx: Db, databaseId: string, limits: OperatorLimits): Promise<boolean> {
  const { rows } = await tx.execute<{ messages: number; bytes: number }>(sql`
    select (count(*) filter (where created_at > now() - interval '1 hour'))::int as messages, coalesce(sum(bytes), 0)::float8 as bytes
      from email_inbound_mail where consumer_database_id = ${databaseId} and created_at > now() - interval '1 day'
       and outcome is distinct from ${BLOCKED} and verdicts ->> 'spam' is distinct from 'fail' and verdicts ->> 'virus' is distinct from 'fail'`);
  const { messages, bytes } = rows[0]!;
  return messages >= limits.supportMailPerHour || bytes >= limits.supportMailMegabytesPerDay * 1_000_000;
}

/**
 * SU-063: an address that opened that many conversations within the hour, those in Filtered included. What was verified is counted apart,
 * or somebody who writes under an address would send its holder's own mail to Filtered. All whose sender nobody knows are one address. `source`: submissions are counted apart from mail.
 */
export async function opensTooMany(tx: Db, databaseId: string, key: string | null, verified: boolean, limits: OperatorLimits, source: 'email' | 'submission' = 'email'): Promise<boolean> {
  const { rows } = await tx.execute<{ opened: number }>(sql`
    select count(*)::int as opened from support_participants p join support_conversations c on c.id = p.conversation_id
     where p.support_database_id = ${databaseId} and p.is_requester and c.source = ${source} and c.created_at > now() - interval '1 hour'
       and ${key === null ? sql`p.email is null` : sql`lower(p.email) = ${key} and p.email_certainty ${verified ? sql`=` : sql`<>`} 'verified'`}`);
  return rows[0]!.opened >= limits.supportMailOpensPerAddressPerHour;
}

export type Arriving = { key: string | null; verified: boolean; automatic: boolean; blocked: boolean; spam: boolean; tooMuch: boolean };

/** SU-062, SU-063: why a message that opens a conversation opens it in Filtered. Null: in the inbox. `expected`: automatic mail is looked for at this address now. */
export async function filteredFor(tx: Db, databaseId: string, { key, verified, automatic, blocked, spam, tooMuch }: Arriving, expected: boolean, limits: OperatorLimits): Promise<FilteredReason | null> {
  if (blocked) return 'blocked';
  if (spam) return 'spam';
  if (automatic && !expected) return 'automatic';
  if (await opensTooMany(tx, databaseId, key, verified, limits)) return 'too_many';
  return tooMuch ? 'too_much_mail' : null;
}
