import { and, eq } from 'drizzle-orm';
import type { FastifyReply } from 'fastify';
import { renderForWeb, type RenderedMessage } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailMessages, type EmailDatabaseRow, type EmailListRow } from '../db/schema.js';
import { messageContent } from '../services/email/outgoing.js';
import { readWebToken } from '../services/email/public-tokens.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { databaseOf, listOf } from './acts.js';
import { guarded } from './page.js';

/**
 * "View in browser" (EM-466, EM-469): the edition a message was rendered from, without anything of its reader. Its links lead
 * where their author wrote, not through `/e/l/`, so that reading here counts as no click of the message.
 * Whoever holds the message opens it, though the issue is private or the archive is off: who else may read an issue is asked in `services/email/issues.ts`.
 */

export type OpenWebVersion = {
  database: EmailDatabaseRow;
  list: EmailListRow | null;
  /** Null when its content is no longer kept. */
  shown: { message: RenderedMessage; language: string } | null;
};

/** Null for a token that is not ours, or not for this page. */
export async function openWebVersion(ctx: AppContext, token: string): Promise<OpenWebVersion | null> {
  const database = await databaseOf(ctx, token);
  const of = database && readWebToken(database, token);
  if (!database || !of) return null;
  const [row] = 'messageId' in of ? await ctx.db.select().from(emailMessages).where(and(eq(emailMessages.id, of.messageId), eq(emailMessages.emailDatabaseId, database.id))) : [];
  const listId = 'messageId' in of ? null : of.listId;
  const list = listId === null ? null : await listOf(ctx.db, database.id, listId);
  const content = 'messageId' in of ? row && (await messageContent(ctx.db, row)) : await messageContent(ctx.db, { ...of, inlineContent: null });
  if (!content) return { database, list, shown: null };
  const { template } = content;
  const named = row?.values?.['list_name'];
  const rendered = renderForWeb(template, list ? listWords(database, list, template.language).name : typeof named === 'string' ? named : undefined);
  return { database, list, shown: rendered.ok ? { message: rendered.message, language: template.language } : null };
}

/**
 * The team's own HTML, a whole document. In a sandbox it has an origin of its own, runs nothing, posts nothing and loads only
 * images: it cannot read a thing of Inlet's. What a link opens in a new window is an ordinary page again.
 */
export const sendWebVersion = (reply: FastifyReply, html: string, language: string): FastifyReply =>
  guarded(reply)
    .type('text/html; charset=utf-8')
    .header('content-security-policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox allow-popups allow-popups-to-escape-sandbox")
    .header('content-language', language)
    .send(html);
