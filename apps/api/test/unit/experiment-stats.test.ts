import { balanceCheck, daysToEnrol, difference, intervalFactor, plannedSize, sequentialInterval, type Sample } from '@inlet/shared';
import { describe, expect, it } from 'vitest';

/** Experiments PRD Appendix B. The numbers come from an independent program (Python, `statistics.NormalDist`), not from the code. */
const share = (units: number, did: number): Sample => ({ units, sum: did, squares: did });
const C = share(3800, 190);

describe('the difference and its interval', () => {
  it('takes the larger of the two standard errors (B.2)', () => {
    const [control, variant] = [share(9000, 90), share(1000, 1)];
    expect(difference(control, variant).standardError).toBeCloseTo(0.0031653, 7);
    const interval = sequentialInterval(control, variant, { shape: 'share', planned: 10_000, a: 0.05 })!;
    expect(interval.low).toBeCloseTo(-0.0186073, 7);
    expect(interval.high).toBeCloseTo(0.0006073, 7);
  });

  it('gives the interval of B.3', () => {
    const better = sequentialInterval(C, share(3800, 276), { shape: 'share', planned: 7600, a: 0.05 })!;
    expect(better.value).toBeCloseTo(0.0226316, 7);
    expect(better.low).toBeCloseTo(0.0059261, 7);
    expect(better.high).toBeCloseTo(0.039337, 7);
    expect(better.relative!.value).toBeCloseTo(0.4526, 4);
    expect(better.relative!.low).toBeCloseTo(0.0495, 4);
    expect(better.relative!.high).toBeCloseTo(0.8558, 4);

    const none = sequentialInterval(C, share(3800, 200), { shape: 'share', planned: 7600, a: 0.05 })!;
    expect(none.low).toBeCloseTo(-0.0127322, 7);
    expect(none.high).toBeCloseTo(0.0179954, 7);
    expect(none.relative).toBeNull();

    const five = sequentialInterval(share(1000, 300), share(1000, 350), { shape: 'share', planned: 2000, a: 0.0125 })!;
    expect(five.low).toBeCloseTo(-0.0233766, 7);
    expect(five.high).toBeCloseTo(0.1233766, 7);

    const sums = sequentialInterval({ units: 2000, sum: 3000, squares: 90_000 }, { units: 2000, sum: 3900, squares: 130_000 }, { shape: 'mean', planned: 4000, a: 0.05 })!;
    expect(sums.value).toBeCloseTo(0.45, 10);
    expect(sums.low).toBeCloseTo(-0.2422963, 7);
    expect(sums.high).toBeCloseTo(1.1422963, 7);
  });

  it('has no relative range where control is within five of its own standard errors of zero', () => {
    // 20 of 2,000: 1% is 4.5 of its standard errors.
    const interval = sequentialInterval(share(2000, 20), share(2000, 100), { shape: 'share', planned: 4000, a: 0.05 })!;
    expect(interval.low).toBeGreaterThan(0);
    expect(interval.relative).toBeNull();
    expect(difference({ units: 1000, sum: -5000, squares: 30_000 }, { units: 1000, sum: -4000, squares: 20_000 }).relative).toBeNull();
  });

  it('has the factor of B.3', () => {
    expect(intervalFactor(8000, 8000, 0.05)).toBeCloseTo(3.0352, 4);
    expect(intervalFactor(2000, 8000, 0.05)).toBeCloseTo(3.2643, 4);
    expect(intervalFactor(32_000, 8000, 0.05)).toBeCloseTo(3.1271, 4);
    expect(intervalFactor(8000, 8000, 0.0125)).toBeCloseTo(3.5031, 4);
  });

  it('takes 5,000 units where there is no plan', () => {
    const of = { shape: 'share', a: 0.05 } as const;
    const without = sequentialInterval(C, C, { ...of, planned: 5000 })!;
    expect(Number.isFinite(without.low) && Number.isFinite(without.high)).toBe(true);
    for (const planned of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(sequentialInterval(C, C, { ...of, planned })).toEqual(without);
  });

  it('gives nothing below the minimums (EX-055)', () => {
    const of = { shape: 'share', planned: null, a: 0.05 } as const;
    expect(sequentialInterval(share(100, 50), share(100, 50), of)).not.toBeNull();
    expect(sequentialInterval(share(100, 50), share(99, 50), of)).toBeNull();
    expect(sequentialInterval(share(99, 50), share(100, 50), of)).toBeNull();
    // Nine that did, then ten, in the two together; then nine and ten that did not.
    expect(sequentialInterval(share(500, 4), share(500, 5), of)).toBeNull();
    expect(sequentialInterval(share(500, 4), share(500, 6), of)).not.toBeNull();
    expect(sequentialInterval(share(500, 496), share(500, 495), of)).toBeNull();
    expect(sequentialInterval(share(500, 496), share(500, 494), of)).not.toBeNull();
    // Only a share has the second one.
    expect(sequentialInterval({ units: 100, sum: 3, squares: 9 }, { units: 100, sum: 0, squares: 0 }, { ...of, shape: 'mean' })).not.toBeNull();
    expect(sequentialInterval({ units: 0, sum: 0, squares: 0 }, { units: 0, sum: 0, squares: 0 }, { ...of, shape: 'mean' })).toBeNull();
  });
});

describe('the balance', () => {
  it('checks the balance', () => {
    const bad = balanceCheck([4890, 4120], [5000, 5000])!;
    expect(bad.chiSquared).toBeCloseTo(65.8, 1);
    expect(bad.probability).toBeLessThan(1e-15);
    expect(bad.probability).toBeGreaterThan(0);
    const good = balanceCheck([5020, 4980], [1, 1])!;
    expect(good.chiSquared).toBeCloseTo(0.16, 10);
    expect(good.probability).toBeCloseTo(0.6892, 4);
    const five = balanceCheck([1000, 1010, 900, 1040, 1050], [1, 1, 1, 1, 1])!;
    expect(five.chiSquared).toBeCloseTo(14.2, 10);
    expect(five.probability).toBeCloseTo(0.00668, 5);
    const unequal = balanceCheck([9100, 900], [9000, 1000])!;
    expect(unequal.chiSquared).toBeCloseTo(11.11, 2);
    expect(unequal.probability).toBeCloseTo(0.000858, 6);
    // Two and three degrees of freedom.
    expect(balanceCheck([120, 80, 100], [1, 1, 1])).toEqual({ chiSquared: 8, probability: expect.closeTo(Math.exp(-4), 10) });
    expect(balanceCheck([120, 100, 100, 80], [1, 1, 1, 1])).toEqual({ chiSquared: 8, probability: expect.closeTo(0.0460117, 6) });
  });

  it('says nothing while a variant expects fewer than five', () => {
    expect(balanceCheck([0, 0], [1, 1])).toBeNull();
    expect(balanceCheck([49, 0], [9000, 1000])).toBeNull();
    expect(balanceCheck([50, 0], [9000, 1000])).not.toBeNull();
  });
});

describe('the plan', () => {
  it('plans as B.5', () => {
    const each = (value: number, change: number, weights = [5000, 5000]) => plannedSize({ value, change, weights, control: 0 })!.perVariant;
    expect(each(0.05, 0.2)).toEqual([13_848, 13_848]);
    expect(each(0.05, 0.4)).toEqual([3752, 3752]);
    expect(each(0.05, 0.1)).toEqual([53_033, 53_033]);
    expect(each(0.3, 0.1)).toEqual([6385, 6385]);
    expect(each(0.05, 0.2, [9000, 1000])).toEqual([73_984, 8221]);
    expect(each(0.05, 0.2, [2000, 2000, 2000, 2000, 2000])).toEqual([19_678, 19_678, 19_678, 19_678, 19_678]);
    expect(plannedSize({ value: 0.05, change: 0.2, weights: [1, 1], control: 0 })!.total).toBe(27_696);
    // A mean: both variances are the one measured.
    expect(plannedSize({ value: 4, variance: 50, change: 0.2, weights: [1, 1], control: 0 })!.perVariant).toEqual([2083, 2083]);
    // Control need not come first.
    expect(each(0.05, 0.2, [1000, 9000])).not.toEqual([8221, 73_984]);
    expect(plannedSize({ value: 0.05, change: 0.2, weights: [1000, 9000], control: 1 })!.perVariant).toEqual([8221, 73_984]);
  });

  it('has no plan where none can exist', () => {
    const of = (value: number, change: number, variance?: number) => plannedSize({ value, change, variance, weights: [5000, 5000], control: 0 });
    for (const change of [0.2, -0.2]) for (const value of [0, 1, Number.NaN]) expect(of(value, change)).toBeNull();
    // Past everybody, everybody, nobody.
    expect(of(0.95, 0.2)).toBeNull();
    expect(of(0.5, 1)).toBeNull();
    expect(of(0.5, -1)).toBeNull();
    expect(of(0.95, -0.2)).not.toBeNull();
    expect(of(4, 0.2, 0)).toBeNull();
    expect(of(0, 0.2, 50)).toBeNull();
    // A mean is no share: it may pass one, or be below zero.
    expect(of(0.95, 0.2, 50)).not.toBeNull();
    expect(of(-4, 0.2, 50)).toEqual(of(4, 0.2, 50));
  });

  it('has no plan past what a whole number holds, which a tiny difference or a mean near zero would take', () => {
    const of = (value: number, change: number, variance?: number) => plannedSize({ value, change, variance, weights: [5000, 5000], control: 0 });
    for (const size of [of(0.05, 1e-7), of(0.05, 1e-300), of(1e-9, 0.2, 50), of(1e-16, 0.2)]) expect(size).toBeNull();
    const { total, perVariant } = of(0.05, 1e-6)!;
    expect(total).toBeGreaterThan(1e14);
    for (const units of [total, ...perVariant]) expect(Number.isSafeInteger(units)).toBe(true);
  });

  it('says in how many days that many are enrolled, and null when it never is', () => {
    expect(daysToEnrol([100, 50, 25], 100)).toBe(1);
    expect(daysToEnrol([100, 50, 25], 151)).toBe(3);
    expect(daysToEnrol([100, 50, 25], 0)).toBe(0);
    // 800 in the curve, then the mean of its last seven days, 10 a day.
    const curve = [730, 10, 10, 10, 10, 10, 10, 10];
    expect(daysToEnrol(curve, 800)).toBe(8);
    expect(daysToEnrol(curve, 801)).toBe(9);
    expect(daysToEnrol(curve, 825)).toBe(11);
    expect(daysToEnrol([500, 0, 0, 0, 0, 0, 0, 0], 501)).toBeNull();
    expect(daysToEnrol([], 1)).toBeNull();
    expect(daysToEnrol([100], Number.POSITIVE_INFINITY)).toBeNull();
  });
});
