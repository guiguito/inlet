import { describe, expect, it } from 'vitest';
import { compareShares, peopleNeeded } from '@inlet/shared/email';

/** Email Campaigns A.3 and EM-626. */

describe('comparing two shares', () => {
  it('Newcombe on Wilson', () => {
    const result = compareShares({ count: 56, of: 70 }, { count: 48, of: 80 })!;
    expect(result.difference).toBeCloseTo(0.2, 4);
    expect(Math.abs(result.low - 0.0524)).toBeLessThan(0.0001);
    expect(Math.abs(result.high - 0.3339)).toBeLessThan(0.0001);
    expect(result.clear).toBe(true);
    expect(compareShares({ count: 48, of: 80 }, { count: 56, of: 70 })!.clear).toBe(true);
  });

  it('below 30 there is no comparison', () => {
    expect(compareShares({ count: 20, of: 29 }, { count: 1, of: 80 })).toBeNull();
    expect(compareShares({ count: 1, of: 80 }, { count: 20, of: 29 })).toBeNull();
    expect(compareShares({ count: 0, of: 30 }, { count: 30, of: 30 })).not.toBeNull();
  });

  it('two equal shares are not clear', () => {
    expect(compareShares({ count: 10, of: 100 }, { count: 10, of: 100 })).toMatchObject({ difference: 0, clear: false });
    expect(compareShares({ count: 0, of: 100 }, { count: 0, of: 100 })!.clear).toBe(false);
  });

  it('10% becoming 12% needs about 3,800 in each group', () => {
    expect(peopleNeeded(0.1, 0.12)).toBeGreaterThanOrEqual(3_800);
    expect(peopleNeeded(0.1, 0.12)).toBeLessThanOrEqual(3_900);
    expect(peopleNeeded(0.12, 0.1)).toBe(peopleNeeded(0.1, 0.12));
    expect(peopleNeeded(0.1, 0.1)).toBe(Infinity);
  });
});
