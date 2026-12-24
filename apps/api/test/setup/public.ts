import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../src/context.js';
import { emailContacts, emailMessages, type EmailDatabaseRow } from '../../src/db/schema.js';
import { linkPath, writeLinkToken, type LinkPurpose, type LinkSubject } from '../../src/services/email/public-tokens.js';
import { addressHash } from '../../src/services/email/suppressions.js';

/** What tests of the public pages do all the time: the links of a message, and the forms a browser posts. */

/** The link a message to this address would carry, in place of whatever `more` says. */
export async function linkOf(ctx: AppContext, database: EmailDatabaseRow, purpose: LinkPurpose, address: string, more: Partial<LinkSubject> = {}): Promise<string> {
  const key = normalizeAddress(address)!.key;
  const [contact] = await ctx.db.select({ id: emailContacts.id }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressNormalized, key)));
  return linkPath(purpose, writeLinkToken(database, purpose, { contactId: contact?.id ?? null, addressHash: addressHash(database, { key }), listId: null, sendingId: null, messageId: null, test: false, ...more }));
}

export const visit = (app: FastifyInstance, url: string, headers: Record<string, string> = {}, method: 'GET' | 'HEAD' = 'GET') => app.inject({ method, url, headers });

/** As a browser posts a form, a name for each value of a list. */
export const press = (app: FastifyInstance, url: string, fields: Record<string, string | string[]> = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: new URLSearchParams(Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one): [string, string] => [name, one]))).toString() });

/** Every field of the page's forms as a browser would post them untouched, then with these changes; null unticks. */
export function fill(page: string, act: string, changes: Record<string, string | string[] | null> = {}): Record<string, string | string[]> {
  const form = [...page.matchAll(/<form[\s\S]*?<\/form>/g)].map(([one]) => one).find((one) => one.includes(`name="act" value="${act}"`));
  if (!form) throw new Error(`The page has no form to ${act}.`);
  const text = (value: string) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const fields: Record<string, string | string[]> = {};
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const [, name] = / name="([^"]*)"/.exec(tag) ?? [];
    const [, value = ''] = / value="([^"]*)"/.exec(tag) ?? [];
    if (!name || (/type="(checkbox|radio)"/.test(tag) && !/ checked/.test(tag))) continue;
    fields[name] = name in fields ? [fields[name]!].flat().concat(text(value)) : text(value);
  }
  for (const [select, name] of form.matchAll(/<select name="([^"]*)"[\s\S]*?<\/select>/g)) fields[name!] = / value="([^"]*)"[^>]* selected/.exec(select)?.[1] ?? '';
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete fields[name];
    else fields[name] = value;
  }
  return fields;
}

export const messageRows = (ctx: AppContext, databaseId: string) => ctx.db.select().from(emailMessages).where(eq(emailMessages.emailDatabaseId, databaseId)).orderBy(emailMessages.createdAt);
