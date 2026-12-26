import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationKey, forgetDatabaseAnswers, isCurrent, listKey, personSees, remember, resetSupportState, type Owner } from '../../src/services/support/live.js';

/** The answers remembered so that a poll with nothing new reads no database (Customer Support SU-040, section 9.4). */
describe('remembered answers', () => {
  const owner: Owner = { databaseId: 'sup_1', kind: 'device', id: 'dev_1' };
  const key = conversationKey(owner, 'cnv_1');
  const answer = (cursor: string) => async () => ({ cursor, value: 1 });
  /** A read that ends when it is told to. */
  const slowly = (of: string, cursor: string) => {
    let finish!: () => void;
    const done = remember(of, () => new Promise<{ cursor: string; value: number }>((resolve) => (finish = () => resolve({ cursor, value: 1 }))));
    return { done, finish: () => finish() };
  };

  beforeEach(resetSupportState);
  afterEach(() => void vi.useRealTimers());

  // A change whose signal never came, because its commit was taken for a failure, is found by then.
  it('believes an answer for ten minutes from the start of its read, and no longer', async () => {
    vi.useFakeTimers();
    const reading = slowly(key, 'a');
    vi.advanceTimersByTime(60_000);
    reading.finish();
    await reading.done;
    vi.advanceTimersByTime(9 * 60_000 - 1);
    expect(isCurrent(key, 'a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isCurrent(key, 'a')).toBe(false);
    await remember(key, answer('a'));
    expect(isCurrent(key, 'a')).toBe(true);
  });

  // Review Focus 3.
  it('does not remember an answer that a write made old while it was read', async () => {
    const reading = slowly(key, 'old');
    personSees([owner], 'cnv_1');
    reading.finish();
    expect(await reading.done).toEqual({ cursor: 'old', value: 1 });
    expect(isCurrent(key, 'old')).toBe(false);
  });

  it('nor when another read has begun since, whose answer stands', async () => {
    const reading = slowly(key, 'old');
    personSees([owner], 'cnv_1');
    await remember(key, answer('new'));
    reading.finish();
    await reading.done;
    expect(isCurrent(key, 'old')).toBe(false);
    expect(isCurrent(key, 'new')).toBe(true);
  });

  it('answers from memory after a read, and not after a change', async () => {
    expect(isCurrent(key, 'a')).toBe(false);
    expect(await remember(key, answer('a'))).toEqual({ cursor: 'a', value: 1 });
    await remember(listKey(owner), answer('l'));
    expect([isCurrent(key, 'a'), isCurrent(key, 'b'), isCurrent(listKey(owner), 'l')]).toEqual([true, false, true]);
    personSees([owner], 'cnv_1');
    expect([isCurrent(key, 'a'), isCurrent(listKey(owner), 'l')]).toEqual([false, false]);
  });

  it('forgets every owner named, and nobody else', async () => {
    const user: Owner = { ...owner, kind: 'user' };
    const stranger: Owner = { ...owner, id: 'dev_2' };
    const keys = [key, conversationKey(user, 'cnv_1'), conversationKey(stranger, 'cnv_1'), conversationKey(owner, 'cnv_2')];
    for (const one of keys) await remember(one, answer('a'));
    personSees([owner, user], 'cnv_1');
    expect(keys.map((one) => isCurrent(one, 'a'))).toEqual([false, false, true, true]);
  });

  it('forgets a database whole, a read under way included', async () => {
    const elsewhere = listKey({ ...owner, databaseId: 'sup_11' });
    await remember(listKey(owner), answer('a'));
    await remember(elsewhere, answer('a'));
    const reading = slowly(key, 'a');
    forgetDatabaseAnswers('sup_1');
    reading.finish();
    await reading.done;
    expect([isCurrent(listKey(owner), 'a'), isCurrent(key, 'a'), isCurrent(elsewhere, 'a')]).toEqual([false, false, true]);
  });

  it('is bounded, and a key pushed out while it is read comes back with nothing old', async () => {
    const reading = slowly(key, 'old');
    // The memory holds 200,000 keys: these push the first one out, and the change finds nothing to forget.
    for (let n = 0; n < 200_000; n++) await remember(`other ${n}`, answer('x'));
    personSees([owner], 'cnv_1');
    const again = slowly(key, 'new');
    reading.finish();
    await reading.done;
    expect(isCurrent(key, 'old')).toBe(false);
    again.finish();
    await again.done;
    expect([isCurrent(key, 'old'), isCurrent(key, 'new')]).toEqual([false, true]);
    expect(isCurrent('other 0', 'x')).toBe(false);
  });

  it('remembers nothing of a read that fails', async () => {
    await expect(remember(key, () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(isCurrent(key, 'a')).toBe(false);
  });
});
