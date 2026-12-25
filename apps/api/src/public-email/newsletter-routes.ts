import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { contactNameSchema, newsletterAsksSchema, newsletterPagesSchema, normalizeAddress, pagePressSchema, resolveLanguage, SIGN_UP_PLACEMENTS, SUBSCRIBE_PLACEMENTS, wordsFor, type SignUpPlacement } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailDatabases, emailLists, emailSubscriptions } from '../db/schema.js';
import { PLATFORM_CEILING } from '../env.js';
import { createAddressCeiling } from '../lib/address-ceiling.js';
import { BucketedCounters } from '../lib/buckets.js';
import { sha256 } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { Lru } from '../lib/lru.js';
import { readSession, readSessionCookie } from '../lib/session.js';
import { requireEmailDatabase } from '../services/access.js';
import { loadBrand } from '../services/email/brands.js';
import { senderOfList } from '../services/email/content.js';
import { issueForMember, newsletterAt, openedBy, publicIssue, publicIssueId, publicIssues, type IssueShown } from '../services/email/issues.js';
import { isMachine } from '../services/email/machines.js';
import { notePage, referrerOf, type PageEvent, type PageFigure } from '../services/email/page-figures.js';
import { emailPublicUrl } from '../services/email/public-url.js';
import { iconImage, shareImage, type Drawing } from '../services/email/share-image.js';
import { signUp, stopSignUps, tooManySignUps } from '../services/email/sign-up.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { frameHeaders } from '../services/hosted-forms.js';
import { NOBODY } from './acts.js';
import { feed, sitemap } from './feed.js';
import * as pages from './newsletter-views.js';
import { fresh, guarded, send } from './page.js';
import { addressOf, articlesOf, editionFor, editionsOf, feedOf, inOrder, reader, type Room } from './reader.js';
import { browserLanguages, plainLook, readForm, takeAnyBody } from './requests.js';
import * as views from './views.js';

/**
 * The public addresses of a newsletter: `/n/{slug}`, its subscribe page, `/n/{slug}/embed`, the same form for a frame, and `/n/{slug}/subscribe`, which both
 * post to, as any plain form of any site may (EM-461, EM-462). A newsletter that is not there, whose page is off or whose list is private is one and the same 404.
 *
 * Then an issue, `/n/{slug}/{issue}`, the feed, the sitemap, the sharing image and the icon (EM-466 to EM-469), and `/n/{slug}/seen`, where the page of an issue
 * says what was pressed (EM-480). Who may see an issue is asked in `services/email/issues.ts`; whatever may not be seen is the 404 of what does not exist.
 *
 * The answer to a form says nothing of the address: not in its words, its status or its headers, and not in its time either, since it leaves on a beat.
 */

const BODY_LIMIT = 16 * 1024;
const SEEN_LIMIT = 1_024;
/** EM-461. */
const LATEST = 6;
/** The number of readers of a list of a million is not counted for each visitor. */
const COUNTED_FOR_MS = 60_000;

type SlugRequest = FastifyRequest<{ Params: { slug: string; issue?: string }; Querystring: Record<string, unknown> }>;
const SLUG = /^[a-z0-9-]{1,64}$/;
const one = (value: unknown): string => (typeof value === 'string' ? value : '');

/** EM-463: whoever ticked the box of a page opened before its words were changed has not read the new ones. */
const keyOf = (wording: string): string => sha256(wording).slice(0, 16);

/** A name goes in messages: one that is a web address is somebody's advertisement, sent through this form to people they choose. */
const IS_ADDRESS = /:\/\/|www\.|[\p{L}\p{N}-]\.\p{L}{2,}/iu;
/** Of what is only looked at: characters that nobody sees, and wide forms of the others. The name is kept as it was typed. */
const plainly = (typed: string): string => typed.replace(/[\p{DI}\p{Cf}\p{Cc}]/gu, '').normalize('NFKC');
const nameIn = (typed: string): string | null => (IS_ADDRESS.test(plainly(typed)) ? null : (contactNameSchema.safeParse(typed).data ?? null));

function jsonOf(body: unknown): unknown {
  try {
    return JSON.parse(Buffer.isBuffer(body) ? body.toString() : '');
  } catch {
    return null;
  }
}

/** Nothing is in this page, so any site may frame it. */
const ANYWHERE = { 'content-security-policy': 'frame-ancestors *' };

export function newsletterRoutes(ctx: AppContext): FastifyPluginAsync {
  const limits = !ctx.env.INLET_DISABLE_RATE_LIMITS;
  const { trustProxy, limits: { emailPublicPreferencesPerMinute, emailPublicSubscribePerMinute } } = ctx.env;
  const opened = createAddressCeiling({ name: 'the pages of newsletters', limitPerMinute: emailPublicPreferencesPerMinute, trustProxy, log: ctx.log });
  const filled = createAddressCeiling({ name: 'the subscribe forms of newsletters', limitPerMinute: emailPublicSubscribePerMinute, trustProxy, log: ctx.log });
  const pressed = createAddressCeiling({ name: 'what is pressed on the pages of newsletters', limitPerMinute: emailPublicPreferencesPerMinute, trustProxy, log: ctx.log });
  const limitOfAll = () => {
    const counted = new BucketedCounters(10_000, 6, 10_000);
    return (address: string): number | null => {
      // A copy: a piece of the address of the request would keep all of it in memory.
      const [slug, now] = [Buffer.from(address.slice(0, 64)).toString(), Date.now()];
      const wait = counted.waitMs(slug, 1, PLATFORM_CEILING, now);
      if (wait > 0) return Math.ceil(wait / 1000);
      counted.add(slug, 1, now);
      return null;
    };
  };
  /** Where no proxy is named, nobody's address is known, and a form has one limit for all (hub 7.1). What is pressed has it in any case (EM-480). */
  const [formsOfAll, pressesOfAll] = [limitOfAll(), limitOfAll()];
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

  /** The newsletter at an address, whatever is on. `moved`: it is at another one now (EM-460). */
  async function enter({ params: { slug } }: SlugRequest): Promise<(Room & { moved: boolean }) | null> {
    const found = SLUG.test(slug) ? await newsletterAt(ctx.db, slug) : null;
    if (!found) return null;
    const { newsletter, moved } = found;
    const [row] = await ctx.db.select({ list: emailLists, database: emailDatabases }).from(emailLists).innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId)).where(eq(emailLists.id, newsletter.listId));
    if (!row) return null;
    const sender = await senderOfList(ctx.db, row.database.id, newsletter.senderId);
    return { ...row, newsletter, moved, sender, pages: newsletterPagesSchema.parse(newsletter.pages), brand: await loadBrand(ctx, ctx.db, row.database, newsletter.brandId, sender?.brandId ?? null) };
  }
  const subscribable = ({ pages: on, list }: Room): boolean => on.subscribe && list.public;

  /** What its subscribe page shows, or null when there is none for anybody. */
  async function open(request: SlugRequest): Promise<{ shown: pages.Shown; room: Room; moved: boolean } | null> {
    const room = await enter(request);
    if (!room || !subscribable(room)) return null;
    const { newsletter, list, database, sender, brand, moved } = room;
    const brought = list.alsoSubscribeTo.length === 0 ? [] : await ctx.db.select().from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, list.alsoSubscribeTo))).orderBy(emailLists.createdAt, emailLists.id);
    const language = [one(request.query.language), ...browserLanguages(request)].map((wanted) => resolveLanguage(wanted, newsletter.languages, '')).find(Boolean) ?? newsletter.defaultLanguage;
    return { moved, room, shown: { look: { ...wordsFor(language), brand }, language, database, newsletter, pages: room.pages, asks: newsletterAsksSchema.parse(newsletter.asks), lists: [list, ...brought], sender: sender?.fromName ?? database.name } };
  }

  const missing = (request: FastifyRequest, reply: FastifyReply) => send(reply, views.problem(plainLook(request), 'notFound', 404));
  const frameOf = ({ newsletter: { embedding, embedOrigins } }: pages.Shown) => frameHeaders({ embedding, allowedOrigins: embedOrigins });

  /** What is counted of a visit, unless a program made it (EM-480). */
  const note = (request: SlugRequest, { database }: Room, event: Omit<PageEvent, 'referrer'>, figure: PageFigure, referrer = '') => {
    if (!isMachine(request.method, request.headers)) notePage(ctx, database, { ...event, referrer }, figure);
  };
  /** The same page of the newsletter at the address it has now. */
  const redirect = (request: SlugRequest, reply: FastifyReply, { newsletter }: Room) => {
    const [path, query] = request.url.split(/\?(.*)/s, 2) as [string, string | undefined];
    return guarded(reply).code(302).header('location', `/n/${[newsletter.slug, ...path.split('/').slice(3)].join('/')}${query ? `?${query}` : ''}`).send();
  };
  /** The issue that led to the form, when anybody may read it. */
  const issueLed = async (request: SlugRequest, { newsletter }: Room): Promise<{ id: string; slug: string } | null> => {
    const slug = one(request.query.issue);
    const id = SLUG.test(slug) ? await publicIssueId(ctx.db, newsletter, slug) : null;
    return id === null ? null : { id, slug };
  };
  const placementIn = (request: SlugRequest) => SIGN_UP_PLACEMENTS.find((known) => known === request.query.from);

  async function show(request: SlugRequest, reply: FastifyReply, embed: boolean) {
    const wait = limits ? opened.check(request.ip) : null;
    if (wait !== null) return tooMany(request, reply, wait, embed);
    const found = await open(request);
    if (!found) return missing(request, reply);
    const { shown, room, moved } = found;
    const { newsletter, language } = shown;
    if (moved) return redirect(request, reply, room);
    const referrer = referrerOf(ctx, room.database, request, request.query.ref);
    note(request, room, { newsletterId: newsletter.id, language, placement: embed ? 'embed' : 'subscribe_page' }, 'views', referrer);
    const trackingKey = keyOf(pages.wordingOf(shown).tracking);
    if (embed) return send(reply, pages.subscribe(shown, { placement: 'embed', trackingKey, frame: frameOf(shown), trail: trailOf(null, referrer) }));
    const from = SUBSCRIBE_PLACEMENTS.find((known) => known === request.query.from);
    return send(reply, pages.subscribe(shown, {
      placement: from ?? 'subscribe_page', trackingKey, trail: trailOf(from ? await issueLed(request, room) : null, referrer), head: headOf(room, language), readers: shown.pages.readerCount ? await readersOf(newsletter.listId) : null, issues: shown.pages.latestIssues ? await publicIssues(ctx.db, newsletter, { limit: LATEST }) : [],
    }));
  }

  const trailOf = (issue: { slug: string } | null, ref: string): string => `${issue ? `&issue=${issue.slug}` : ''}${ref ? `&ref=${ref}` : ''}`;
  const headOf = (room: Room, language: string) => {
    const { newsletter, database, list, brand } = room;
    const [own, words] = [newsletter.words[language], listWords(database, list, language)];
    return pages.metaOf({
      title: own?.headline || words.name, description: own?.description || words.description, site: brand.name, canonical: addressOf(ctx, room, '', language), image: addressOf(ctx, room, '/image', language),
      languages: inOrder(newsletter.languages, newsletter).map((one) => [one, addressOf(ctx, room, '', one)] as const), feed: feedOf(ctx, room, language),
    });
  };

  async function subscribe(request: SlugRequest, reply: FastifyReply) {
    const placement: SignUpPlacement = placementIn(request) ?? 'form';
    const wait = limits ? (filled.check(request.ip) ?? (trustProxy === false ? formsOfAll(request.params.slug) : null)) : null;
    if (wait !== null) return tooMany(request, reply, wait, placement === 'embed');
    const found = await open(request);
    if (!found) return missing(request, reply);
    // One that was open at a former address is taken as it is: a redirect could lose what was typed (EM-460).
    const { shown, room } = found;
    const { look, language, database, newsletter, asks } = shown;
    const frame = placement === 'embed' ? frameOf(shown) : undefined;
    const form = await readForm(request);
    const wording = pages.wordingOf(shown);
    const typed: pages.Typed = { email: one(form.get('email')).slice(0, 320), firstName: one(form.get('first_name')).slice(0, 200), language: one(form.get('language')), tracking: form.get('tracking') === '1' };
    const issue = placement === 'form' || placement === 'embed' ? null : await issueLed(request, room);
    const ref = referrerOf(ctx, room.database, request, request.query.ref);
    const again = (status: number, problem: string) => send(reply, pages.subscribe(shown, { placement: placement === 'form' ? 'subscribe_page' : placement, trackingKey: keyOf(wording.tracking), frame, typed, problem, status, trail: trailOf(issue, ref) }));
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
        source: 'public_page', actor: NOBODY, placement, language, issueId: issue?.id ?? null,
        ...(inletShowed ? { wording: wording.subscription, wordingVersion: `newsletter-${newsletter.revision}`, pageAddress: emailPublicUrl(ctx, database, `/n/${newsletter.slug}${frame ? '/embed' : ''}`) } : {}),
      },
    });
    // In memory, and the same for every address: nothing of it is in the time of the answer.
    if (written && !byProgram) note(request, room, { newsletterId: newsletter.id, issueId: issue?.id, language, placement }, 'signUps', ref);
    if (!written) return send(reply, { ...views.problem(look, 'failed', 500), ...(frame ? { frame } : {}) });
    return send(reply, pages.subscribed(shown, frame));
  }

  // --- An issue, and what goes with it --------------------------------------------------

  /** EM-467: a person of the team, signed in on this host, who may see this email database. */
  async function isMember(request: FastifyRequest, databaseId: string): Promise<boolean> {
    const token = readSessionCookie(request);
    const user = token ? await readSession(ctx.db, token) : null;
    if (!user) return false;
    try {
      await requireEmailDatabase(ctx.db, { kind: 'user', userId: user.id, email: user.email }, databaseId, 'viewer');
      return true;
    } catch (error) {
      if (error instanceof ApiError) return false;
      throw error;
    }
  }

  /** The issue at an address: as anybody sees it, else as a preview for a member, else null. */
  async function issueAt(request: SlugRequest, { newsletter, database }: Room, slug: string): Promise<{ issue: IssueShown; preview: boolean } | null> {
    if (!SLUG.test(slug)) return null;
    const issue = await publicIssue(ctx.db, newsletter, slug);
    if (issue && editionsOf(issue).length > 0) return { issue, preview: false };
    const own = (await isMember(request, database.id)) ? await issueForMember(ctx.db, newsletter, slug) : null;
    return own && { issue: own, preview: true };
  }

  /** What a `GET` shows of a newsletter, within the limits. `find` says how to answer, or null when there is nothing for whoever asks: a former address then leads nowhere either (EM-460). */
  const reading = (find: (request: SlugRequest, room: Room) => Promise<((reply: FastifyReply) => FastifyReply | Promise<FastifyReply>) | null>) => async (request: SlugRequest, reply: FastifyReply) => {
    const wait = limits ? opened.check(request.ip) : null;
    if (wait !== null) return tooMany(request, reply, wait, false);
    const room = await enter(request);
    const answer = room && (await find(request, room));
    if (!answer) return missing(request, reply);
    return room.moved ? redirect(request, reply, room) : answer(reply);
  };

  const showIssue = reading(async (request, room) => {
    const { newsletter } = room;
    const found = await issueAt(request, room, request.params.issue!);
    const language = found && editionFor(editionsOf(found.issue, found.preview), [one(request.query.language), ...browserLanguages(request)], newsletter);
    if (!found || !language) return null;
    const { issue, preview } = found;
    const [article] = await articlesOf(ctx, room, [{ edition: issue.content[language]!, language }]);
    // It was checked when it was published.
    if (!article && !preview) return null;
    return async (reply) => {
      const referrer = referrerOf(ctx, room.database, request, request.query.ref);
      if (!preview) note(request, room, { newsletterId: newsletter.id, issueId: issue.id, language, placement: 'reader' }, 'views', referrer);
      const more = (await publicIssues(ctx.db, newsletter, { limit: LATEST + 1 })).filter(({ id }) => id !== issue.id).slice(0, LATEST);
      return send(reply, reader(ctx, room, { issue, language, article: article ?? null, preview, more, subscribable: subscribable(room), referrer }));
    };
  });

  /** Something that is no page: a file for programs, which anybody may keep as they may a page. */
  function file(reply: FastifyReply, { pages: { noindex } }: Room, type: string, hash: string, body: string | Buffer | null, preview = false) {
    guarded(reply).type(type).header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    const known = !preview && fresh(reply, hash);
    if (!noindex && !preview) reply.removeHeader('x-robots-tag');
    return known ? reply.code(304).send() : reply.send(body);
  }

  const showFeed = reading(async (request, room) => {
    // Not the browser's: whoever follows a feed asks for it from a server.
    const { newsletter } = room;
    const text = await feed(ctx, room, resolveLanguage(one(request.query.language), newsletter.languages, newsletter.defaultLanguage));
    return text === null ? null : (reply) => file(reply, room, 'application/rss+xml; charset=utf-8', sha256(text), text);
  });

  const showSitemap = reading(async (_request, room) => {
    const text = await sitemap(ctx, room);
    return text === null ? null : (reply) => file(reply, room, 'application/xml; charset=utf-8', sha256(text), text);
  });

  async function sendDrawing(request: SlugRequest, reply: FastifyReply, room: Room, { hash, png }: Drawing, preview = false) {
    // One that the asker has is not drawn again.
    const known = !preview && fresh(reply, hash);
    const image = known ? null : await png();
    if (!known && image === null) return tooMany(request, reply, 5, false);
    return file(reply, room, 'image/png', hash, image, preview).header('cross-origin-resource-policy', 'cross-origin');
  }

  /** `?issue=` that of an issue, in the language of one of its editions; without it, that of the newsletter. */
  const showImage = reading(async (request, room) => {
    const { newsletter, database, list, brand } = room;
    const asked = one(request.query.language);
    if (request.query.issue === undefined) {
      if (!subscribable(room)) return null;
      const language = resolveLanguage(asked, newsletter.languages, newsletter.defaultLanguage);
      return (reply) => sendDrawing(request, reply, room, shareImage(ctx, brand, newsletter.words[language]?.headline || listWords(database, list, language).name));
    }
    const found = await issueAt(request, room, one(request.query.issue));
    const language = found && editionFor(editionsOf(found.issue, found.preview), [asked], newsletter);
    if (!found || !language) return null;
    return (reply) => sendDrawing(request, reply, room, shareImage(ctx, brand, pages.titleIn(found.issue, language, newsletter).text), found.preview);
  });

  /** Where the brand has none of its own. While there is any page to stand on. */
  const showIcon = reading(async (request, room) => {
    if (!subscribable(room) && !openedBy(room.newsletter).archive) return null;
    const { icon } = room.brand;
    if (icon) return (reply) => guarded(reply).code(302).header('location', icon).send();
    return (reply) => sendDrawing(request, reply, room, iconImage(room.brand));
  });

  /** EM-480: what was pressed on an issue, from its own page. */
  async function seen(request: SlugRequest, reply: FastifyReply) {
    const wait = limits ? (pressed.check(request.ip) ?? pressesOfAll(request.params.slug)) : null;
    if (wait !== null) return tooMany(request, reply, wait, false);
    const room = await enter(request);
    if (!room) return missing(request, reply);
    const { newsletter } = room;
    if (!openedBy(newsletter).reader) return missing(request, reply);
    const said = pagePressSchema.safeParse(jsonOf(request.body));
    if (!said.success) return guarded(reply).code(400).type('text/plain; charset=utf-8').send('That is not something a page of a newsletter tells.\n');
    const press = said.data;
    const issueId = press.issue === undefined ? null : SLUG.test(press.issue) ? await publicIssueId(ctx.db, newsletter, press.issue) : null;
    if (press.issue !== undefined && issueId === null) return missing(request, reply);
    // A browser says when another site asks: whatever it is, nobody pressed anything here.
    const elsewhere = !['same-origin', undefined].includes(request.headers['sec-fetch-site'] as string | undefined);
    const language = resolveLanguage(one(request.query.language), newsletter.languages, newsletter.defaultLanguage);
    const placement = press.placement === 'share_bar' ? `share_${press.channel}` : press.placement;
    if (!elsewhere) note(request, room, { newsletterId: newsletter.id, issueId, language, placement }, press.placement === 'share_bar' ? 'shares' : press.placement === 'own_button' ? 'buttonPresses' : 'presses');
    return guarded(reply).code(204).send();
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
    app.post('/n/:slug/seen', { ...free, bodyLimit: SEEN_LIMIT }, (request: SlugRequest, reply) => seen(request, reply));
    app.get('/n/:slug/feed.xml', free, showFeed);
    app.get('/n/:slug/sitemap.xml', free, showSitemap);
    app.get('/n/:slug/image', free, showImage);
    app.get('/n/:slug/icon', free, showIcon);
    app.get('/n/:slug/:issue', free, showIssue);
    // Whatever else is asked for here is a page of a reader, and never the interface.
    app.get('/n/*', { schema: { hide: true } }, (request, reply) => missing(request, reply));
  };
}
