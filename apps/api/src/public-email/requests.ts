import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DEFAULT_BRAND, wordsFor } from '@inlet/shared/email';
import type { Look } from './views.js';

/** What the public pages read of a request: a form in either encoding, and the language of a browser. */

const CONTENT_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+\s*(;|$)/;

/** Any body is taken as it comes: a mail client may send either encoding of a form, or name none (EM-041). */
export function takeAnyBody(app: FastifyInstance, bodyLimit: number): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit }, (_request, body, done) => done(null, body));
  // Fastify refuses a type it cannot read before any parser sees it.
  app.addHook('onRequest', async ({ raw: { headers } }) => {
    if (headers['content-type'] !== undefined && !CONTENT_TYPE.test(headers['content-type'])) delete headers['content-type'];
  });
}

/** Both encodings of a form (EM-041), or nothing: an unsubscribe whose body cannot be read is still one. */
export async function readForm(request: FastifyRequest): Promise<URLSearchParams> {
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

/** The languages of the browser, the one it prefers first. */
export const browserLanguages = (request: FastifyRequest): string[] => (request.headers['accept-language'] ?? '').split(',').slice(0, 10).map((one) => one.split(';')[0]!.trim().slice(0, 35)).filter(Boolean);
export const wantedLanguage = (request: FastifyRequest): string | null => browserLanguages(request)[0] ?? null;

/** Inlet's look and the reader's browser, while nobody is known. */
export const plainLook = (request: FastifyRequest): Look => ({ ...wordsFor(wantedLanguage(request)), brand: { ...DEFAULT_BRAND, name: 'Email' } });
