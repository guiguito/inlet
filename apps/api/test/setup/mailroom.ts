import { sql } from 'drizzle-orm';
import type { AppContext } from '../../src/context.js';
import type { Db } from '../../src/db/index.js';
import { stillWaits, type InboundMail, type LostMail, type LostReason, type MailConsumer } from '../../src/services/email/inbound/mail.js';
import { ReceivingFailure, type ReceivedNotice, type ReceivingOperations, type Verdicts } from '../../src/services/email/providers/contract.js';

/** A provider that receives, and a consumer in support's place, for the tests of the ledger (SU-054). */

export const MAIL_DOMAIN = 'help.example.com';
const PASSED: Verdicts = { spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' };

export const mailFrom = (from: string, subject = 'Hello', body = 'It does not start.'): Buffer =>
  Buffer.from([`From: ${from}`, `To: hello@${MAIL_DOMAIN}`, `Subject: ${subject}`, 'Message-ID: <one@example.org>', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n'));

export const noticeOf = (providerMessageId: string, recipients: string[], more: Partial<ReceivedNotice> = {}): ReceivedNotice => ({
  providerMessageId, recipients, returnPath: 'ana@example.org', from: 'Ana <ana@example.org>', subject: 'Hello', receivedAt: new Date(), locator: { id: providerMessageId }, ...more,
});

/** As a provider that accepts the call and says nothing. */
export const hangs = (signal?: AbortSignal) => new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)));

export class Mailroom {
  /** What the provider still has. */
  copies = new Map<string, Buffer>();
  queue: ReceivedNotice[] = [];
  /** In order: `pull`, `done`, `fetch <id>`, `forget <id>`, `missed`. */
  calls: string[] = [];
  /** Throws for an operation to fail. */
  before: (call: string, signal?: AbortSignal) => Promise<void> | void = () => undefined;
  /** For a provider that posts. */
  posts: { since: Date }[] | null = null;
  untold: ReceivedNotice[] = [];

  arrives(id: string, recipients: string[], original = mailFrom('Ana <ana@example.org>'), more: Partial<ReceivedNotice> = {}): ReceivedNotice {
    const notice = noticeOf(id, recipients, more);
    this.copies.set(id, original);
    this.queue.push(notice);
    return notice;
  }

  private async call(name: string, signal?: AbortSignal): Promise<void> {
    this.calls.push(name);
    await this.before(name, signal);
  }

  operations = (): ReceivingOperations => ({
    ...(this.posts
      ? {
          missed: async (since) => {
            await this.call('missed');
            this.posts!.push({ since });
            return this.untold;
          },
        }
      : {
          pull: async () => {
            await this.call('pull');
            const notices = [...this.queue];
            return {
              notices,
              done: async () => {
                await this.call('done');
                this.queue = this.queue.filter((one) => !notices.includes(one));
              },
            };
          },
        }),
    fetch: async ({ locator }, signal) => {
      await this.call(`fetch ${locator.id}`, signal);
      const original = this.copies.get(locator.id!);
      if (!original) throw new ReceivingFailure('gone', 'It is gone.');
      return { original, verdicts: PASSED };
    },
    forget: async ({ locator }) => {
      await this.call(`forget ${locator.id}`);
      this.copies.delete(locator.id!);
    },
    setUp: () => { throw new Error('not here'); },
    tearDown: () => { throw new Error('not here'); },
    check: async () => [],
    mx: async () => ({ host: 'mx.example.net', priority: 10 }),
  });
}

/** Writes an entry as support will: once for each mail, in a transaction of its own. In the table `test_entries`, so that it outlives a process. */
export const testConsumer = (claims: (recipient: string) => boolean = (recipient) => recipient.startsWith('hello@') || recipient.startsWith('sales@')) => {
  const took: InboundMail[] = [];
  const lost: { mail: LostMail; reason: LostReason }[] = [];
  const write = (ctx: AppContext, mail: InboundMail | LostMail, words: string) => ctx.db.transaction(async (tx) => {
    if (await stillWaits(tx, mail)) await tx.execute(sql`insert into test_entries (inbound_id, words) values (${mail.id}, ${words}) on conflict do nothing`);
  });
  const consumer: MailConsumer = {
    name: 'test',
    claims: async (_, recipient) => claims(recipient),
    take: async (ctx, mail) => {
      took.push(mail);
      await write(ctx, mail, `${mail.recipient}: ${mail.read?.subject ?? 'not read'}`);
      return { outcome: 'entry', databaseId: 'sdb_test' };
    },
    lost: async (ctx, mail, reason) => {
      lost.push({ mail, reason });
      await write(ctx, mail, `${mail.recipient}: lost, ${reason.code}`);
    },
  };
  return { consumer, took, lost };
};
export const makeEntries = (db: Db) => db.execute(sql`create table if not exists test_entries (inbound_id text primary key, words text not null)`);

export async function receivingDomain(ctx: AppContext, databaseId: string, connectionId: string, name = MAIL_DOMAIN): Promise<void> {
  await ctx.db.execute(sql`insert into email_receiving_domains (id, email_database_id, connection_id, name, state, set_up_began_at, set_up_at) values (${`rcd_${name}`}, ${databaseId}, ${connectionId}, ${name}, 'found', now() - interval '2 minutes', now() - interval '1 minute')`);
}
