import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { timeLimit } from '../../../lib/time-limit.js';

/** Resend's HTTP API, one call at a time: a fixed host, no redirect, no retry (EM-207, EM-225). */

export const RESEND_ORIGIN = 'https://api.resend.com';

export type Answer = { status: number; headers: IncomingHttpHeaders; body: Record<string, unknown> };

/** An answer that is not a success, with Resend's own name for it and its words. */
export class ResendError extends Error {
  readonly status: number;
  /** Every error of Resend has one. Empty: the page of a proxy, or something else that is not its API. */
  readonly code: string;
  constructor({ status, body }: Answer) {
    const code = typeof body.name === 'string' ? body.name : '';
    super(typeof body.message === 'string' && body.message !== '' ? body.message : `${code === '' ? `Something answered ${status} in place of Resend` : `Resend answered ${status}`}.`);
    this.name = 'ResendError';
    this.status = status;
    this.code = code;
  }
}

/** No answer. `unsent`: the request surely never left (EM-211). */
export class NoAnswer extends Error {
  /** `tooLarge`: it answered, with more than is read, and would again. */
  constructor(message: string, readonly unsent: boolean, readonly tooLarge = false) {
    super(message);
    this.name = 'NoAnswer';
  }
}

/** Above the largest message Resend keeps, which is the largest thing it answers. */
const ANSWER_BYTES_MOST = 50_000_000;
const BETWEEN_CALLS_MS = 500;
const CALL_LIMIT_MS = 10_000;

export class TooLarge extends Error {}

/** The body of an answer. Stops, and closes the connection, once there is more of it than `most`. */
export async function bytesOf(response: IncomingMessage, most: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > most) throw new TooLarge('The answer is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

type Reader = (path: string) => Promise<Record<string, unknown>>;

export class ResendApi {
  /** Requests a second that the last answer gave this account. */
  ratePerSecond = 10;

  constructor(private readonly origin: string, private readonly key: string) {}

  /**
   * Whatever Resend answered, a refusal included. Throws `NoAnswer`, which says whether anything was written: Node
   * writes nothing before the connection is there and its TLS handshake done, and this request alone tells when that
   * was. `fetch` does not say it: ten seconds spent on a name that does not resolve and ten on an answer end in one
   * error. Taking a request that left for one that did not would send its messages twice, so any doubt is `unsent: false`.
   */
  async ask(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, options: { signal: AbortSignal; body?: unknown; idempotencyKey?: string | null }): Promise<Answer> {
    const url = new URL(this.origin + path);
    const secure = url.protocol === 'https:';
    let written = false;
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const call = (secure ? https : http).request(
          url,
          {
            method,
            signal: options.signal,
            headers: {
              Authorization: `Bearer ${this.key}`,
              'User-Agent': 'Inlet',
              ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
              ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
            },
          },
          resolve,
        );
        call.once('socket', (socket) => {
          if (call.reusedSocket || !socket.connecting) written = true;
          else socket.once(secure ? 'secureConnect' : 'connect', () => (written = true));
        });
        call.on('error', reject);
        call.end(options.body === undefined ? undefined : JSON.stringify(options.body));
      });
      const text = (await bytesOf(response, ANSWER_BYTES_MOST)).toString('utf8');
      const limit = Number(response.headers['ratelimit-limit'] ?? Number.NaN);
      if (limit >= 1) this.ratePerSecond = limit;
      return { status: response.statusCode ?? 0, headers: response.headers, body: objectOf(text) };
    } catch (error) {
      const { code } = error as { code?: unknown };
      const tooLarge = error instanceof TooLarge;
      const what = tooLarge ? 'answered with more than Inlet reads' : options.signal.aborted ? 'did not answer in time' : `could not be reached${typeof code === 'string' ? ` (${code})` : ''}`;
      throw new NoAnswer(written ? `Resend ${what}, after the request had begun to leave.` : `Resend ${what}. Nothing was sent to it.`, !written, tooLarge);
    }
  }

  /** A success, or `ResendError`. */
  async call(...request: Parameters<ResendApi['ask']>): Promise<Record<string, unknown>> {
    const answer = await this.ask(...request);
    if (answer.status < 200 || answer.status > 299) throw new ResendError(answer);
    return answer.body;
  }

  /**
   * For long readings: two calls a second, of the ten the whole account has, so that messages and the other
   * applications of the account go on meanwhile. A refusal for the rate and no answer are waited out for two minutes,
   * since beginning again would read everything again. Each call has its ten seconds (EM-207), and `stopping` ends it all.
   */
  patiently(stopping: AbortSignal): Reader {
    return async (path) => {
      for (let wait = BETWEEN_CALLS_MS; ; wait *= 2) {
        await sleep(wait, undefined, { signal: stopping });
        try {
          return await this.call('GET', path, { signal: timeLimit(CALL_LIMIT_MS, stopping) });
        } catch (error) {
          const passes = (error instanceof NoAnswer && !error.tooLarge) || (error instanceof ResendError && (error.status === 429 || error.status >= 500));
          if (!passes || wait > 60_000) throw error;
        }
      }
    };
  }

  /** Every page of a list, as Resend orders it: the newest first. `filter` is more of the query, `&name=value`. */
  async *pages(path: string, read: Reader, filter = ''): AsyncGenerator<Record<string, unknown>[]> {
    let after = '';
    for (;;) {
      const { data, has_more: more } = await read(`${path}?limit=100${filter}${after}`);
      const items = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
      yield items;
      const last = items.at(-1)?.id;
      if (more !== true || typeof last !== 'string') return;
      after = `&after=${encodeURIComponent(last)}`;
    }
  }

  /** A list that is short, at once. */
  async all(path: string, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    for await (const page of this.pages(path, (one) => this.call('GET', one, { signal }))) items.push(...page);
    return items;
  }
}

function objectOf(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Resend writes `2026-10-06 23:47:56.678+00` in lists and ISO 8601 in events. Null when it is neither. */
export function dateOf(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const at = new Date(value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(at.getTime()) ? null : at;
}
export const textOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
export const fieldsOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
