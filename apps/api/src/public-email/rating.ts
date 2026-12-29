import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { DEFAULT_BRAND, wordsFor } from '@inlet/shared/email';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { AppContext } from '../context.js';
import { supportParticipants } from '../db/schema.js';
import { createAddressCeiling } from '../lib/address-ceiling.js';
import { BucketedCounters } from '../lib/buckets.js';
import { ApiError } from '../lib/errors.js';
import { isMachine } from '../services/email/machines.js';
import { refuseBlockedPerson } from '../services/support/participants.js';
import { askedAbout, commentOf, openRating, rate, RATING_PATH, type RatingInput } from '../services/support/ratings.js';
import { changing, readersOf } from '../services/support/triage.js';
import { html, send, type Page } from './page.js';
import { plainLook, readForm, takeAnyBody } from './requests.js';
import * as views from './views.js';

/**
 * `/s/r/{token}`: "Did this solve your problem?", from the foot of the email that solved a conversation (Customer Support SU-125), as every public page is (EM-046).
 *
 * **Opening it records nothing**, since programs follow the links of an email. A press is a form that names its button, from something that does not say it is a program.
 * A scanner that presses a button like a person and hides what it is cannot be told apart, without a script or a cookie: it is accepted, since an answer can be changed, and the worst of them opens a conversation for the team to look at.
 *
 * Whoever has the link may press, so the page says nothing of the conversation, nor what was answered: only the public name.
 */

/** The longest comment as a browser encodes it, three bytes a character and three letters a byte, is under it. */
const BODY_LIMIT = 16 * 1024;
/** How often in an hour one link may change its answer: each may open the conversation, and is told to the webhooks. */
const PRESSES_PER_HOUR = 10;

type TokenRequest = FastifyRequest<{ Params: { token: string } }>;
type Open = NonNullable<Awaited<ReturnType<typeof openRating>>>;

const TEXTAREA = `.field textarea{display:block;width:100%;margin-top:.375rem;padding:.5rem .75rem;font:inherit;color:var(--text);background:var(--surface);border:1px solid color-mix(in srgb,var(--text) 80%,var(--surface));border-radius:8px;resize:vertical}`;

const question = (look: views.Look): Page => {
  const { question: title, yes, no, comment } = look.words.ratingPage;
  return views.page(look, title, html`<form method="post">
<label class="field"><span>${comment}</span><textarea name="comment" rows="4" maxlength="${SUPPORT_LIMITS.ratingCommentMax}" dir="auto"></textarea></label>
<p class="end"><button type="submit" name="answer" value="yes">${yes}</button> <button type="submit" name="answer" value="no">${no}</button></p>
</form>`, { css: TEXTAREA });
};
/** The seven days run from the first answer, so it alone is told of them. */
const saved = (look: views.Look, isFirst: boolean): Page => views.page(look, look.words.subscribePage.thanksTitle, isFirst ? html`<p class="status" role="status">${look.words.ratingPage.saved}</p>` : html``);
const closed = (look: views.Look): Page => views.page(look, look.words.ratingPage.closedTitle, html`<p>${look.words.ratingPage.closedBody}</p>`);

/** What the email had, whatever the browser asks for. */
const lookOf = ({ conversation, database }: Open): views.Look => ({ ...wordsFor(conversation.language ?? database.defaultLanguage), brand: { ...DEFAULT_BRAND, name: database.publicName } });

/** False when no answer is taken: too late, another solution since, or a person who is blocked, who is not told so. */
async function press(ctx: AppContext, { conversation: { id }, database, solution }: Open, answer: RatingInput['answer'], comment: string | null): Promise<boolean> {
  try {
    return await changing(ctx, database.id, id, async (tx, conversation) => {
      const p = supportParticipants;
      const [person] = await tx.select().from(p).where(and(eq(p.conversationId, conversation.id), eq(p.isRequester, true)));
      await refuseBlockedPerson(tx, database.id, await readersOf(tx, database.id, [conversation.id]), person!.email);
      // An empty field says nothing of what was written before.
      return rate(tx, conversation, person!.id, { solution, answer, comment: comment ?? undefined, by: 'email' }, ctx.now());
    });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'support_blocked') return false;
    throw error;
  }
}

export function ratingRoutes(ctx: AppContext): FastifyPluginAsync {
  const limited = () => !ctx.env.INLET_DISABLE_RATE_LIMITS;
  const pages = createAddressCeiling({ name: 'the rating page', limitPerMinute: ctx.env.limits.emailPublicPreferencesPerMinute, trustProxy: ctx.env.trustProxy, log: ctx.log });
  // As `failures` of routes.ts: only what is not ours is counted, whatever the proxy.
  const failures = createAddressCeiling({ name: 'failed rating links', limitPerMinute: ctx.env.limits.emailPublicFailuresPerMinute, trustProxy: true, log: ctx.log });
  const presses = new BucketedCounters(5 * 60_000, 12, 100_000);

  const tooMany = (reply: FastifyReply, look: views.Look, wait: number) => send(reply.header('retry-after', String(wait)), views.tooMany(look, wait));
  function invalid(request: FastifyRequest, reply: FastifyReply) {
    const wait = limited() ? failures.check(request.ip) : null;
    return wait === null ? send(reply, views.problem(plainLook(request), 'invalidLink', 404)) : tooMany(reply, plainLook(request), wait);
  }
  /** Seconds to wait, else null, counting it. Not by the time of day, which somebody may set back. */
  function overPresses({ conversation, solution }: Open): number | null {
    const [key, now] = [`${conversation.id} ${solution.getTime()}`, performance.now()];
    const wait = presses.waitMs(key, 1, PRESSES_PER_HOUR, now);
    if (wait > 0) return Math.ceil(wait / 1_000);
    presses.add(key, 1, now);
    return null;
  }

  /** The rules for clicks also take the names of a make of telephone and of a messenger's own browser for programs, whose people would be asked again and again. */
  const isProgram = ({ method, headers }: FastifyRequest) => isMachine(method, { ...headers, 'user-agent': headers['user-agent']?.replace(/cubot|telegram(?!bot)/gi, '') });

  return async (app: FastifyInstance) => {
    takeAnyBody(app, BODY_LIMIT);
    app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
      // Deleted while it was being answered.
      if (error instanceof ApiError && error.status === 404) return invalid(request, reply);
      const status = error instanceof ApiError ? error.status : error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
      if (status === 500) request.log.error({ err: error }, 'the rating page failed');
      return send(reply, views.problem(plainLook(request), 'failed', status));
    });
    const options = {
      bodyLimit: BODY_LIMIT, config: { rateLimit: false as const }, schema: { hide: true },
      preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
        const wait = limited() ? pages.check(request.ip) : null;
        if (wait !== null) await tooMany(reply, plainLook(request), wait);
      },
    };

    const ask = async (reply: FastifyReply, open: Open) =>
      send(reply, (await askedAbout(ctx.db, open.conversation, open.solution, ctx.now(), true)) ? question(lookOf(open)) : closed(lookOf(open)));

    app.get(`${RATING_PATH}:token`, options, async (request: TokenRequest, reply) => {
      const open = await openRating(ctx.db, request.params.token);
      return open ? ask(reply, open) : invalid(request, reply);
    });

    app.post(`${RATING_PATH}:token`, options, async (request: TokenRequest, reply) => {
      const open = await openRating(ctx.db, request.params.token);
      if (!open) return invalid(request, reply);
      const form = await readForm(request);
      const answer = (['yes', 'no'] as const).find((one) => one === form.get('answer'));
      if (!answer || isProgram(request)) return ask(reply, open);
      const wait = limited() ? overPresses(open) : null;
      if (wait !== null) return tooMany(reply, lookOf(open), wait);
      const comment = commentOf(form.get('comment') ?? '');
      const isFirst = !(await askedAbout(ctx.db, open.conversation, open.solution, ctx.now(), true))?.given;
      return send(reply, (await press(ctx, open, answer, comment && commentOf(comment.slice(0, SUPPORT_LIMITS.ratingCommentMax)))) ? saved(lookOf(open), isFirst) : closed(lookOf(open)));
    });
  };
}
