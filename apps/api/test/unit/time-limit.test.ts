import { getEventListeners } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { timeLimit } from '../../src/lib/time-limit.js';

describe('a time limit', () => {
  it('ends by its time, and leaves nothing on what outlives it', async () => {
    const stopping = new AbortController();
    const limits = Array.from({ length: 50 }, () => timeLimit(20, stopping.signal));
    expect(getEventListeners(stopping.signal, 'abort')).toHaveLength(50);
    await sleep(60);
    for (const limit of [...limits, await sleep(0, timeLimit(1))]) await expect.poll(() => (limit.reason as Error | undefined)?.name).toBe('TimeoutError');
    expect(getEventListeners(stopping.signal, 'abort')).toEqual([]);
  });

  it('ends with what it depends on, for the same reason, also when that had ended before', () => {
    const stopping = new AbortController();
    const limit = timeLimit(60_000, stopping.signal);
    expect(limit.aborted).toBe(false);
    const why = new Error('The server stops.');
    stopping.abort(why);
    expect([limit.reason, timeLimit(60_000, stopping.signal).reason]).toEqual([why, why]);
  });

  /** A request that ends soon may be waited for with `AbortSignal.any`; what the workers hand down (`stopping`) may not. */
  it('is what stands wherever a worker calls a provider', () => {
    const src = path.join(import.meta.dirname, '../../src/services/email');
    const found = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && readFileSync(path.join(src, file), 'utf8').includes('AbortSignal.any('));
    expect(found).toEqual([]);
  });
});
