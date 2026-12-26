import { beforeEach, describe, expect, it } from 'vitest';
import { resetSupportState } from '../../src/services/support/live.js';
import { absent, present, presenceOf } from '../../src/services/support/presence.js';

/** Who is looking at a conversation (Customer Support SU-084), in memory. */
describe('presence', () => {
  beforeEach(resetSupportState);

  it('names who looks and who writes, in each conversation apart, once each', () => {
    present('cnv_1', 'usr_a', false, 0);
    present('cnv_1', 'usr_b', true, 0);
    present('cnv_2', 'usr_a', true, 0);
    present('cnv_1', 'usr_a', true, 1_000);
    present('cnv_1', 'usr_a', false, 2_000);
    expect(presenceOf('cnv_1', 2_000)).toEqual([{ userId: 'usr_a', writing: false }, { userId: 'usr_b', writing: true }]);
    expect(presenceOf('cnv_2', 2_000)).toEqual([{ userId: 'usr_a', writing: true }]);
    expect(presenceOf('cnv_3', 2_000)).toEqual([]);
  });

  it('forgets a member 12 seconds after their last sign, and not the others', () => {
    present('cnv_1', 'usr_a', false, 0);
    present('cnv_1', 'usr_b', false, 5_000);
    expect(presenceOf('cnv_1', 11_999)).toHaveLength(2);
    expect(presenceOf('cnv_1', 12_000)).toEqual([{ userId: 'usr_b', writing: false }]);
    expect(presenceOf('cnv_1', 17_000)).toEqual([]);
  });

  it('lists nobody who left, at once', () => {
    present('cnv_1', 'usr_a', true, 0);
    present('cnv_1', 'usr_b', false, 0);
    absent('cnv_1', 'usr_a');
    absent('cnv_2', 'usr_a');
    expect(presenceOf('cnv_1', 1)).toEqual([{ userId: 'usr_b', writing: false }]);
  });

  it('is bounded: the conversation nobody looked at for longest goes first', () => {
    for (let n = 0; n <= 10_000; n += 1) present(`cnv_${n}`, 'usr_a', false, 0);
    expect(presenceOf('cnv_0', 1)).toEqual([]);
    expect(presenceOf('cnv_1', 1)).toHaveLength(1);
    expect(presenceOf('cnv_10000', 1)).toHaveLength(1);
  });

  it('is cleared with the rest of the memory', () => {
    present('cnv_1', 'usr_a', true, 0);
    resetSupportState();
    expect(presenceOf('cnv_1', 1)).toEqual([]);
  });
});
