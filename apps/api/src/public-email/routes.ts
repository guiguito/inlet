import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { DEFAULT_BRAND, fillWords, wordsFor } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailLists, type EmailDatabaseRow, type EmailListRow } from '../db/schema.js';
import { createAddressCeiling } from '../lib/address-ceiling.js';
import { BucketedCounters } from '../lib/buckets.js';
import { loadBrand } from '../services/email/brands.js';
import type { Proof } from '../services/email/consent.js';
import { senderOfList } from '../services/email/content.js';
import type { UnsubscribeReason } from '../services/email/counters.js';
import { isMachine } from '../services/email/machines.js';
import { emailPublicUrl } from '../services/email/public-url.js';
import { linkPath, readTracked, splitTracked, writeLinkToken } from '../services/email/public-tokens.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { addressHash } from '../services/email/suppressions.js';
import { noteTracked } from '../services/email/tracking.js';
import { trackedLink } from '../services/email/tracked-links.js';
import {
  askAgain, asksBack, confirm, giveReason, hasLeft, leave, leaveAll, leavesList, listOf, listsConfirmed, mayReturn, NOBODY, NotAccepted, onlyLeaves, openConfirmation, openLink, savePreferences, shownLists, undoLeaving, type OpenConfirmation, type OpenLink,
} from './acts.js';
import { guarded, send } from './page.js';
import * as views from './views.js';
import { openWebVersion, sendWebVersion } from './web-version.js';

/**
 * The public addresses of messages (hub 7.1): `/e/u/` unsubscribe, `/e/p/` preference centre, `/e/c/`
 * confirmation, `/e/w/` the message as a page, `/e/l/` tracked links and `/e/o/` tracked images. No `GET` changes anything a person decides.
 *
 * Rate limits are in memory only (hub 7.1). Leaving, from either page, the page that offers it, tracked links and images are never refused, since
 * the proxies of mail companies bring many people's from a few addresses; the other pages, and what else is pressed on
 * them, are limited for each address where the deployment names its proxy; and a token that is not ours is limited
 * everywhere. What one link gives back in an hour is bounded too, or its holder could leave and return without end, a
 * consent record each time.
 */

/** A one-click `POST` holds two words, the largest form a line for each of a thousand lists. */
const BODY_LIMIT = 256 * 1024;
const CONTENT_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+\s*(;|$)/;
/** How often in an hour one link may take back an unsubscribe, join a list or agree to tracking. Leaving and refusing are never counted. */
const RETURNS_PER_HOUR = 10;
/** What the consent records say of the wording: Inlet's own words, and their edition. */
const WORDING_VERSION = 'inlet-1';

/** One transparent pixel. */
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

type TokenRequest = FastifyRequest<{ Params: { token: string } }>;

/** Both encodings of a form (EM-041), or nothing: an unsubscribe whose body cannot be read is still one. */
async function readForm(request: FastifyRequest): Promise<URLSearchParams> {
  const fields = new URLSearchParams();
  if (!Buffer.isBuffer(request.body) || request.body.length === 0) return fields;
  try {
    const form = await new Response(new Uint8Array(request.body), { headers: { 'content-type': request.headers['content-type'] ?? 'application/x-www-form-urlencoded' } }).formData();
    for (const [name, value] of form) if (typeof value === 'string') fields.append(name, value);
  } catch {
    // Not a form.
  }
  return fields;
}

const wantedLanguage = (request: FastifyRequest): string | null => request.headers['accept-language']?.split(/[,;]/)[0]?.trim().slice(0, 35) ?? null;

export function publicEmailRoutes(ctx: AppContext): FastifyPluginAsync {
  const limits = !ctx.env.INLET_DISABLE_RATE_LIMITS;
  const pages = createAddressCeiling({ name: 'the public email pages', limitPerMinute: ctx.env.limits.emailPublicPreferencesPerMinute, trustProxy: ctx.env.trustProxy, log: ctx.log });
  // Whatever the proxy: only what is not ours is counted here, and nobody's link is refused for it.
  const failures = createAddressCeiling({ name: 'failed email links', limitPerMinute: ctx.env.limits.emailPublicFailuresPerMinute, trustProxy: true, log: ctx.log });

  const returns = new BucketedCounters(5 * 60_000, 12, 100_000);
  /** Counts something a link gives back, or answers the seconds to wait. The links of one message count together. */
  function mayGiveBack({ database, link }: OpenLink): number | null {
    if (!limits || link.test) return null;
    // Not the time of day, which somebody may set back.
    const [key, now] = [`${database.id} ${link.messageId} ${link.addressHash}`, performance.now()];
    const wait = returns.waitMs(key, 1, RETURNS_PER_HOUR, now);
    if (wait > 0) return Math.ceil(wait / 1000);
    returns.add(key, 1, now);
    return null;
  }

  /** Inlet's look and the reader's browser, while nobody is known. */
  const plainLook = (request: FastifyRequest): views.Look => ({ ...wordsFor(wantedLanguage(request)), brand: { ...DEFAULT_BRAND, name: 'Email' } });

  const tooMany = (request: FastifyRequest, reply: FastifyReply, wait: number, look: views.Look = plainLook(request)) => send(reply.header('retry-after', String(wait)), views.tooMany(look, wait));

  /** EM-040, EM-453: the contact's language, and the brand of who writes to them as it is now. */
  async function lookOf(request: FastifyRequest, database: EmailDatabaseRow, language: string | null, list: EmailListRow | null): Promise<views.Look & { sender: string }> {
    const sender = await senderOfList(ctx.db, database.id, list?.senderId);
    return { ...wordsFor(language ?? wantedLanguage(request) ?? database.defaultLanguage), brand: await loadBrand(ctx, ctx.db, database, null, sender?.brandId ?? null), sender: sender?.fromName ?? database.name };
  }

  function invalid(request: FastifyRequest, reply: FastifyReply) {
    const wait = limits ? failures.check(request.ip) : null;
    if (wait !== null) return tooMany(request, reply, wait);
    return send(reply, views.problem(plainLook(request), 'invalidLink', 404));
  }

  /** The pages of hub 7.1 that are limited for each address, and what is pressed on them but to leave: the seconds to wait. */
  const over = (request: FastifyRequest): number | null => (limits ? pages.check(request.ip) : null);
  const limited = async (request: FastifyRequest, reply: FastifyReply) => {
    const wait = over(request);
    if (wait !== null) await tooMany(request, reply, wait);
  };

  const preferencesLink = ({ database, link }: OpenLink) => emailPublicUrl(ctx, database, linkPath('preferences', writeLinkToken(database, 'preferences', link)));
  /** Without its token, which acts for a person. */
  const proofOf = (open: Pick<OpenLink, 'database' | 'link'>, language: string, path: string, more: Partial<Proof> = {}): Proof => ({
    source: 'public_page', actor: NOBODY, language, pageAddress: emailPublicUrl(ctx, open.database, path), ...(open.link.messageId ? { messageId: open.link.messageId } : {}), ...more,
  });

  // --- Unsubscribing -----------------------------------------------------------------

  async function unsubscribePage(request: FastifyRequest, reply: FastifyReply, open: OpenLink, shown: { done: boolean; thanked?: boolean }) {
    const { database, link, contact, former } = open;
    const list = link.listId === null ? null : await listOf(ctx.db, database.id, link.listId);
    const look = await lookOf(request, database, contact?.language ?? null, list);
    const name = list && listWords(database, list, look.language).name;
    // A test has no list of its own, and a list since deleted is left already (EM-037).
    const everything = link.listId === null && !link.test;
    if (!shown.done) return send(reply, views.askToLeave(look, everything ? null : (name ?? (await firstListName(database, look.language)))));
    const canUndo = link.test || (!former && (contact ? list !== null && (await mayReturn(ctx.db, contact, list)) : everything || list !== null));
    return send(reply, views.hasLeft(look, { list: name ?? null, everything, thanked: shown.thanked ?? false, canUndo, preferences: preferencesLink(open) }));
  }

  const firstListName = async (database: EmailDatabaseRow, language: string): Promise<string> => {
    const [list] = await ctx.db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, database.id)).orderBy(emailLists.createdAt).limit(1);
    return list ? listWords(database, list, language).name : database.name;
  };

  const deletedList = async ({ database, link }: OpenLink): Promise<boolean> => link.listId !== null && (await listOf(ctx.db, database.id, link.listId)) === null;

  const REASONS: readonly UnsubscribeReason[] = ['too_many', 'not_relevant', 'never_signed_up', 'other'];

  return async (app: FastifyInstance) => {
    // Any body is taken as it comes: a mail client may send either encoding of a form, or name none (EM-041).
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (_request, body, done) => done(null, body));
    // Fastify refuses a type it cannot read before any parser sees it.
    app.addHook('onRequest', async ({ raw: { headers } }) => {
      if (headers['content-type'] !== undefined && !CONTENT_TYPE.test(headers['content-type'])) delete headers['content-type'];
    });
    app.setErrorHandler((error: Error & { statusCode?: number; code?: unknown }, request, reply) => {
      if (error.code === 'email_database_not_found') return invalid(request, reply);
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
      if (status === 500) request.log.error({ err: error }, 'a public email page failed');
      return send(reply, views.problem(plainLook(request), 'failed', status));
    });
    const free = { bodyLimit: BODY_LIMIT, config: { rateLimit: false as const }, schema: { hide: true } };
    const counted = { ...free, preHandler: limited };

    app.get('/e/u/:token', free, async (request: TokenRequest, reply) => {
      const open = await openLink(ctx, 'unsubscribe', request.params.token);
      if (!open) return invalid(request, reply);
      return unsubscribePage(request, reply, open, { done: !open.link.test && ((await hasLeft(ctx, open)) || (await deletedList(open))) });
    });

    app.post('/e/u/:token', free, async (request: TokenRequest, reply) => {
      const open = await openLink(ctx, 'unsubscribe', request.params.token);
      if (!open) return invalid(request, reply);
      const { database, link, contact } = open;
      const form = await readForm(request);
      const language = wordsFor(contact?.language ?? database.defaultLanguage).language;
      const reason = REASONS.find((one) => one === form.get('reason'));
      // Leaving is never refused, and is alone in that: an undo or a reason comes from the page.
      if (form.get('act') === 'undo' || form.get('act') === 'reason') {
        await limited(request, reply);
        if (reply.sent) return reply;
      }
      if (form.get('act') === 'undo') {
        const list = link.listId === null ? null : await listOf(ctx.db, database.id, link.listId);
        const wait = mayGiveBack(open);
        if (wait !== null) return tooMany(request, reply, wait, await lookOf(request, database, contact?.language ?? null, list));
        const undone = await undoLeaving(ctx, open, link.listId === null ? { everything: [] } : { listId: link.listId }, proofOf(open, language, '/e/u', { placement: 'undo' }));
        if (!undone) return unsubscribePage(request, reply, open, { done: true });
        const look = await lookOf(request, database, contact?.language ?? null, list);
        const name = link.test ? await firstListName(database, look.language) : contact && list ? listWords(database, list, look.language).name : null;
        return send(reply, views.undone(look, name, preferencesLink(open)));
      }
      if (form.get('act') === 'reason') {
        if (reason) await giveReason(ctx, open, reason);
        return unsubscribePage(request, reply, open, { done: true, thanked: reason !== undefined });
      }
      // Whatever else is posted here leaves: it is what the address is for (RFC 8058).
      const byButton = form.get('act') === 'leave';
      await leave(ctx, open, proofOf(open, language, '/e/u', byButton ? { placement: 'unsubscribe' } : { source: 'mail_client' }));
      return unsubscribePage(request, reply, open, { done: true });
    });

    // --- The preference centre --------------------------------------------------------

    async function preferencesPage(request: FastifyRequest, reply: FastifyReply, token: string, more: { saved?: boolean; failed?: boolean; wait?: number } = {}) {
      // Read again: the page shows what is true now, in the language that was just chosen.
      const open = await openLink(ctx, 'preferences', token);
      if (!open) return invalid(request, reply);
      const { database, link, contact } = open;
      const list = link.listId === null ? null : await listOf(ctx.db, database.id, link.listId);
      const look = await lookOf(request, database, contact?.language ?? null, list);
      const page = views.preferences(look, { database, contact, lists: contact ? await shownLists(ctx.db, database, contact) : [], sender: look.sender, ...more });
      if (more.wait) reply.header('retry-after', String(more.wait));
      return send(reply, more.failed || more.wait ? { ...page, status: more.failed ? 400 : 429 } : page);
    }

    app.get('/e/p/:token', counted, async (request: TokenRequest, reply) => preferencesPage(request, reply, request.params.token));

    app.post('/e/p/:token', free, async (request: TokenRequest, reply) => {
      const { token } = request.params;
      const open = await openLink(ctx, 'preferences', token);
      if (!open) return invalid(request, reply);
      const { database, link, contact } = open;
      const form = await readForm(request);
      // Leaving is never refused, nor counted: everything, or a list among what else a form saves, which then waits.
      const saves = form.get('act') === 'save';
      const crowded = form.get('act') === 'leave' || (saves && onlyLeaves(form)) ? null : over(request);
      if (crowded !== null && !(saves && leavesList(form))) return tooMany(request, reply, crowded);
      const list = link.listId === null ? null : await listOf(ctx.db, database.id, link.listId);
      const look = await lookOf(request, database, contact?.language ?? null, list);
      const proof = (placement: string, wording?: string) => proofOf(open, look.language, '/e/p', { placement, ...(wording ? { wording, wordingVersion: WORDING_VERSION } : {}) });
      const left = (ended: readonly string[], thanked: boolean) =>
        send(reply, views.hasLeft(look, { list: null, everything: true, thanked, canUndo: contact !== null || link.test, ended, preferences: null }));
      const ended = form.getAll('ended').slice(0, 1_000);

      switch (form.get('act')) {
        case 'leave':
          return left(await leaveAll(ctx, open, proof('preferences')), false);
        case 'reason': {
          const reason = REASONS.find((one) => one === form.get('reason'));
          if (reason) await giveReason(ctx, open, reason);
          return left(ended, reason !== undefined);
        }
        case 'undo': {
          const wait = mayGiveBack(open);
          if (wait !== null) return tooMany(request, reply, wait, look);
          await undoLeaving(ctx, open, { everything: ended }, proof('undo'));
          return preferencesPage(request, reply, token, { saved: true });
        }
        case 'save': {
          const wait = crowded ?? (asksBack(form) ? mayGiveBack(open) : null);
          try {
            await savePreferences(ctx, open, form, crowded !== null ? 'leaving' : wait !== null ? 'taking' : 'all', (wording) => proof('preferences', wording), fillWords(look.words.preferencesPage.trackingQuestion, { sender: look.sender }));
          } catch (error) {
            if (error instanceof NotAccepted) return preferencesPage(request, reply, token, { failed: true });
            throw error;
          }
          // What was saved of it stands on the page.
          return preferencesPage(request, reply, token, wait === null ? { saved: true } : { wait });
        }
        default:
          return preferencesPage(request, reply, token, { failed: true });
      }
    });

    // --- Confirming ---------------------------------------------------------------------

    /** The page of a test message, which changes nothing (EM-442), or null when the token is not one. */
    async function confirmationOfTest(request: TokenRequest, reply: FastifyReply, pressed: boolean) {
      const open = await openLink(ctx, 'confirm', request.params.token);
      if (!open?.link.test) return invalid(request, reply);
      const look = await lookOf(request, open.database, open.contact?.language ?? null, null);
      return send(reply, views.confirming(look, pressed ? 'confirmed' : 'open', await firstListName(open.database, look.language), null));
    }

    async function confirmationPage(request: FastifyRequest, reply: FastifyReply, open: OpenConfirmation, state: Parameters<typeof views.confirming>[1]) {
      const { database, contact, list } = open;
      const look = await lookOf(request, database, contact.language ?? open.confirmation.language, list);
      const subject = { contactId: contact.id, addressHash: addressHash(database, { key: contact.addressNormalized }), listId: list.id, sendingId: list.id, messageId: open.confirmation.messageId, test: false };
      const preferences = state === 'confirmed' ? emailPublicUrl(ctx, database, linkPath('preferences', writeLinkToken(database, 'preferences', subject))) : null;
      return send(reply, views.confirming(look, state, views.namesOf(await listsConfirmed(ctx.db, open, state === 'confirmed'), database, look.language), preferences));
    }

    app.get('/e/c/:token', counted, async (request: TokenRequest, reply) => {
      const { token } = request.params;
      if (token.includes('.')) return confirmationOfTest(request, reply, false);
      const open = await openConfirmation(ctx, token);
      return open ? confirmationPage(request, reply, open, open.state) : invalid(request, reply);
    });

    app.post('/e/c/:token', counted, async (request: TokenRequest, reply) => {
      const { token } = request.params;
      if (token.includes('.')) return confirmationOfTest(request, reply, true);
      const open = await openConfirmation(ctx, token);
      if (!open) return invalid(request, reply);
      const { database, contact } = open;
      if ((await readForm(request)).get('act') === 'again') {
        await askAgain(ctx, open, token);
        return confirmationPage(request, reply, open, open.state === 'expired' ? 'asked' : open.state);
      }
      const { language, words } = wordsFor(contact.language ?? open.confirmation.language ?? database.defaultLanguage);
      const wording = fillWords(words.confirmationPage.body, { list: views.namesOf(await listsConfirmed(ctx.db, open, false), database, language) });
      return confirmationPage(request, reply, open, await confirm(ctx, open, token, { wording, language, pageAddress: emailPublicUrl(ctx, database, '/e/c') }));
    });

    // --- The message as a page (EM-466, EM-469) --------------------------------------------

    app.get('/e/w/:token', counted, async (request: TokenRequest, reply) => {
      const open = await openWebVersion(ctx, request.params.token);
      if (!open) return invalid(request, reply);
      const { database, list, shown } = open;
      if (shown?.message.html) return sendWebVersion(reply, shown.message.html, shown.language);
      const look = await lookOf(request, database, shown?.language ?? null, list);
      return send(reply, shown ? views.plainMessage(look, shown.message, shown.language) : views.problem(look, 'notFound', 410));
    });

    // --- Tracked links and images (EM-250 to EM-255) --------------------------------------

    async function tracked(request: TokenRequest, kind: 'link' | 'image') {
      const parts = splitTracked(request.params.token);
      const link = parts && (await trackedLink(ctx, parts.linkId));
      if (!link || (link.url === null) !== (kind === 'image')) return null;
      const by = readTracked(link, link.id, parts.tail);
      return by && { link, by };
    }

    app.get('/e/l/:token', free, async (request: TokenRequest, reply) => {
      const found = await tracked(request, 'link');
      if (!found) return invalid(request, reply);
      noteTracked(ctx, found.link, { ...found.by, machine: isMachine(request.method, request.headers) });
      return guarded(reply).code(302).header('location', found.link.url!).send();
    });

    app.get('/e/o/:token', free, async (request: TokenRequest, reply) => {
      const found = await tracked(request, 'image');
      if (!found) return invalid(request, reply);
      noteTracked(ctx, found.link, { ...found.by, machine: isMachine(request.method, request.headers) });
      return guarded(reply).type('image/gif').header('cross-origin-resource-policy', 'cross-origin').send(PIXEL);
    });
  };
}
