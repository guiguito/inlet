import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { contactNameSchema, newsletterAsksSchema, newsletterPagesSchema, normalizeAddress, resolveLanguage, SIGN_UP_PLACEMENTS, wordsFor, type SignUpPlacement } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailDatabases, emailLists, emailSubscriptions } from '../db/schema.js';
import { PLATFORM_CEILING } from '../env.js';
import { createAddressCeiling } from '../lib/address-ceiling.js';
import { BucketedCounters } from '../lib/buckets.js';
import { sha256 } from '../lib/crypto.js';
import { Lru } from '../lib/lru.js';
import { loadBrand } from '../services/email/brands.js';
import { senderOfList } from '../services/email/content.js';
import { newsletterAt, publicIssues } from '../services/email/issues.js';
import { emailPublicUrl } from '../services/email/public-url.js';
import { signUp, stopSignUps, tooManySignUps } from '../services/email/sign-up.js';
import { frameHeaders } from '../services/hosted-forms.js';
import { NOBODY } from './acts.js';
import * as pages from './newsletter-views.js';
import { guarded, send } from './page.js';
import { browserLanguages, plainLook, readForm, takeAnyBody } from './requests.js';
import * as views from './views.js';

/**
 * The public addresses of a newsletter: `/n/{slug}`, its subscribe page, `/n/{slug}/embed`, the same form for a frame, and `/n/{slug}/subscribe`, which both
 * post to, as any plain form of any site may (EM-461, EM-462). A newsletter that is not there, whose page is off or whose list is private is one and the same 404.
 *
 * The answer to a form says nothing of the address: not in its words, its status or its headers, and not in its time either, since it leaves on a beat.
 */

const BODY_LIMIT = 16 * 1024;
/** EM-461. */
const LATEST = 6;
/** The number of readers of a list of a million is not counted for each visitor. */
const COUNTED_FOR_MS = 60_000;

type SlugRequest = FastifyRequest<{ Params: { slug: string }; Querystring: Record<string, unknown> }>;
const one = (value: unknown): string => (typeof value === 'string' ? value : '');

/** EM-463: whoever ticked the box of a page opened before its words were changed has not read the new ones. */
const keyOf = (wording: string): string => sha256(wording).slice(0, 16);

/** A name goes in messages: one that is a web address is somebody's advertisement, sent through this form to people they choose. */
const IS_ADDRESS = /:\/\/|www\.|[\p{L}\p{N}-]\.\p{L}{2,}/iu;
/** Of what is only looked at: characters that nobody sees, and wide forms of the others. The name is kept as it was typed. */
const plainly = (typed: string): string => typed.replace(/[\p{DI}\p{Cf}\p{Cc}]/gu, '').normalize('NFKC');
const nameIn = (typed: string): string | null => (IS_ADDRESS.test(plainly(typed)) ? null : (contactNameSchema.safeParse(typed).data ?? null));

/** Nothing is in this page, so any site may frame it. */
const ANYWHERE = { 'content-security-policy': 'frame-ancestors *' };

export function newsletterRoutes(ctx: AppContext): FastifyPluginAsync {
  const limits = !ctx.env.INLET_DISABLE_RATE_LIMITS;
  const { trustProxy, limits: { emailPublicPreferencesPerMinute, emailPublicSubscribePerMinute } } = ctx.env;
  const opened = createAddressCeiling({ name: 'the pages of newsletters', limitPerMinute: emailPublicPreferencesPerMinute, trustProxy, log: ctx.log });
  const filled = createAddressCeiling({ name: 'the subscribe forms of newsletters', limitPerMinute: emailPublicSubscribePerMinute, trustProxy, log: ctx.log });
  /** Where no proxy is named, nobody's address is known, and a form has one limit for all (hub 7.1). */
  const forms = new BucketedCounters(10_000, 6, 10_000);
  const formWait = (address: string): number | null => {
    if (trustProxy !== false) return null;
    // A copy: a piece of the address of the request would keep all of it in memory.
    const [slug, now] = [Buffer.from(address.slice(0, 64)).toString(), Date.now()];
    const wait = forms.waitMs(slug, 1, PLATFORM_CEILING, now);
    if (wait > 0) return Math.ceil(wait / 1000);
    forms.add(slug, 1, now);
    return null;
  };
  /** Before anything is read of the newsletter. */
  const tooMany = (request: SlugRequest, reply: FastifyReply, wait: number, framed: boolean) => {
    const plain = plainLook(request);
    const look = one(request.query.language) ? { ...plain, ...wordsFor(one(request.query.language)) } : plain;
    return send(reply.header('retry-after', String(wait)), { ...views.tooMany(look, wait), ...(framed ? { frame: ANYWHERE } : {}) });
  };

  const counts = new Lru<string, { at: number; readers: Promise<number> }>(1_000);
  /** The promise is kept, so that a thousand visitors at once count once. */
  function readersOf(listId: string): Promise<number> {
    const known = counts.get(listId);
    if (known && performance.now() - known.at < COUNTED_FOR_MS) return known.readers;
    const readers = ctx.db.$count(emailSubscriptions, and(eq(emailSubscriptions.listId, listId), eq(emailSubscriptions.state, 'subscribed'))).then(Number);
    counts.set(listId, { at: performance.now(), readers });
    readers.catch(() => counts.delete(listId));
    return readers;
  }

  /** What the page of an address shows, or null when there is none for anybody. `moved`: it is at another address now (EM-460). */
  async function open(request: SlugRequest): Promise<{ shown: pages.Shown; moved: boolean } | null> {
    const { slug } = request.params;
    const found = /^[a-z0-9-]{1,64}$/.test(slug) ? await newsletterAt(ctx.db, slug) : null;
    if (!found) return null;
    const { newsletter, moved } = found;
    const on = newsletterPagesSchema.parse(newsletter.pages);
    if (!on.subscribe) return null;
    const [row] = await ctx.db.select({ list: emailLists, database: emailDatabases }).from(emailLists).innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId)).where(eq(emailLists.id, newsletter.listId));
    if (!row?.list.public) return null;
    const { list, database } = row;
    const brought = list.alsoSubscribeTo.length === 0 ? [] : await ctx.db.select().from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, list.alsoSubscribeTo))).orderBy(emailLists.createdAt, emailLists.id);
    const language = [one(request.query.language), ...browserLanguages(request)].map((wanted) => resolveLanguage(wanted, newsletter.languages, '')).find(Boolean) ?? newsletter.defaultLanguage;
    const sender = await senderOfList(ctx.db, database.id, newsletter.senderId);
    const look = { ...wordsFor(language), brand: await loadBrand(ctx, ctx.db, database, newsletter.brandId, sender?.brandId ?? null) };
    return { moved, shown: { look, language, database, newsletter, pages: on, asks: newsletterAsksSchema.parse(newsletter.asks), lists: [list, ...brought], sender: sender?.fromName ?? database.name } };
  }

  const missing = (request: FastifyRequest, reply: FastifyReply) => send(reply, views.problem(plainLook(request), 'notFound', 404));
  const frameOf = ({ newsletter: { embedding, embedOrigins } }: pages.Shown) => frameHeaders({ embedding, allowedOrigins: embedOrigins });

  async function show(request: SlugRequest, reply: FastifyReply, embed: boolean) {
    const wait = limits ? opened.check(request.ip) : null;
    if (wait !== null) return tooMany(request, reply, wait, embed);
    const found = await open(request);
    if (!found) return missing(request, reply);
    const { shown, moved } = found;
    const { newsletter } = shown;
    if (moved) {
      const query = request.url.indexOf('?');
      return guarded(reply).code(302).header('location', `/n/${newsletter.slug}${embed ? '/embed' : ''}${query < 0 ? '' : request.url.slice(query)}`).send();
    }
    const trackingKey = keyOf(pages.wordingOf(shown).tracking);
    if (embed) return send(reply, pages.subscribe(shown, { placement: 'embed', trackingKey, frame: frameOf(shown) }));
    return send(reply, pages.subscribe(shown, {
      placement: 'subscribe_page', trackingKey, readers: shown.pages.readerCount ? await readersOf(newsletter.listId) : null, issues: shown.pages.latestIssues ? await publicIssues(ctx.db, newsletter, { limit: LATEST }) : [],
    }));
  }

  async function subscribe(request: SlugRequest, reply: FastifyReply) {
    const placement: SignUpPlacement = SIGN_UP_PLACEMENTS.find((known) => known === request.query.from) ?? 'form';
    const wait = limits ? (filled.check(request.ip) ?? formWait(request.params.slug)) : null;
    if (wait !== null) return tooMany(request, reply, wait, placement === 'embed');
    const found = await open(request);
    if (!found) return missing(request, reply);
    // One that was open at a former address is taken as it is: a redirect could lose what was typed (EM-460).
    const { shown } = found;
    const { look, language, database, newsletter, asks } = shown;
    const frame = placement === 'embed' ? frameOf(shown) : undefined;
    const form = await readForm(request);
    const wording = pages.wordingOf(shown);
    const typed: pages.Typed = { email: one(form.get('email')).slice(0, 320), firstName: one(form.get('first_name')).slice(0, 200), language: one(form.get('language')), tracking: form.get('tracking') === '1' };
    const again = (status: number, problem: string) => send(reply, pages.subscribe(shown, { placement: placement === 'form' ? 'subscribe_page' : placement, trackingKey: keyOf(wording.tracking), frame, typed, problem, status }));
    // Whatever was typed, so before it is looked at.
    if (tooManySignUps()) {
      reply.header('retry-after', '60');
      return again(503, `${look.words.errors.tooManyTitle} ${views.waiting(look, 60)}`);
    }
    const address = normalizeAddress(typed.email);
    if (!address) return again(400, look.words.subscribePage.invalidAddress);

    // What a form says of itself is not believed: what it asks for, where it stands and in which words come from here.
    const inletShowed = placement !== 'form';
    const agreed = asks.trackingConsent && typed.tracking && inletShowed && form.get('tracking_words') === keyOf(wording.tracking);
    const chosen = newsletter.languages.length > 1 ? (asks.language && newsletter.languages.includes(typed.language) ? typed.language : language) : null;
    const byProgram = one(form.get('homepage')) !== '';
    const written = await signUp(ctx, database, newsletter, byProgram ? null : {
      address, language: chosen, firstName: asks.firstName ? nameIn(typed.firstName) : null, trackingWording: agreed ? wording.tracking : null,
      proof: {
        source: 'public_page', actor: NOBODY, placement, language,
        ...(inletShowed ? { wording: wording.subscription, wordingVersion: `newsletter-${newsletter.revision}`, pageAddress: emailPublicUrl(ctx, database, `/n/${newsletter.slug}${frame ? '/embed' : ''}`) } : {}),
      },
    });
    if (!written) return send(reply, { ...views.problem(look, 'failed', 500), ...(frame ? { frame } : {}) });
    return send(reply, pages.subscribed(shown, frame));
  }

  return async (app: FastifyInstance) => {
    takeAnyBody(app, BODY_LIMIT);
    app.addHook('onClose', async () => stopSignUps(ctx));
    app.setErrorHandler((error: Error & { statusCode?: number; code?: unknown }, request, reply) => {
      if (error.code === 'not_found' || error.code === 'email_database_not_found') return missing(request, reply);
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
      if (status === 500) request.log.error({ err: error }, 'a page of a newsletter failed');
      return send(reply, views.problem(plainLook(request), 'failed', status));
    });
    // Limited here: the platform's ceiling would count everybody behind a proxy that nobody named as one.
    const free = { bodyLimit: BODY_LIMIT, config: { rateLimit: false as const }, schema: { hide: true } };
    app.get('/n/:slug', free, (request: SlugRequest, reply) => show(request, reply, false));
    app.get('/n/:slug/embed', free, (request: SlugRequest, reply) => show(request, reply, true));
    app.post('/n/:slug/subscribe', free, (request: SlugRequest, reply) => subscribe(request, reply));
    // Whatever else is asked for here is a page of a reader, and never the interface.
    app.get('/n/*', { schema: { hide: true } }, (request, reply) => missing(request, reply));
  };
}
