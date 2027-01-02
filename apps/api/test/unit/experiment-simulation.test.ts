import { plannedSize, sequentialInterval, verdictOf, type Sample } from '@inlet/shared';
import { describe, expect, it } from 'vitest';

/** Experiments PRD section 12 and Appendix B.4: what the interval promises, tried. The generator is seeded, so that a run never fails by chance. */

/** mulberry32. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** How many of `units` do something that each does with probability `p`, drawn at once from the exact distribution. */
function binomial(units: number, p: number, random: () => number): () => number {
  // The first term of the other way would be too small for a number.
  if (p > 0.5) {
    const rest = binomial(units, 1 - p, random);
    return () => units - rest();
  }
  const upTo: number[] = [];
  let [term, sum] = [(1 - p) ** units, 0];
  for (let k = 0; k <= units; k += 1) {
    sum += term;
    upTo.push(sum);
    term *= ((units - k) / (k + 1)) * (p / (1 - p));
  }
  return () => {
    const at = random();
    let [low, high] = [0, units];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (upTo[middle]! > at) high = middle;
      else low = middle + 1;
    }
    return low;
  };
}

type Arrivals = (into: Sample) => void;
const shareOf = (p: number) => (units: number, random: () => number): Arrivals => {
  const did = binomial(units, p, random);
  return (into) => {
    const more = did();
    into.units += units;
    into.sum += more;
    into.squares += more;
  };
};
/** A twentieth of the units have a log-normal value. */
const skewed = (units: number, random: () => number): Arrivals => {
  const some = binomial(units, 0.05, random);
  return (into) => {
    into.units += units;
    for (let left = some(); left > 0; left -= 1) {
      const value = Math.exp(3 + Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));
      into.sum += value;
      into.squares += value * value;
    }
  };
};

const LOOKS = 60;
const RUNS = 2000;

/** The share of experiments that, at one look at least, say that a variant is better, or worse. The first group is control. */
function everSaid(groups: Arrivals[], shape: 'share' | 'mean', planned: number): { better: number; either: number } {
  const a = 0.05 / (groups.length - 1);
  let [better, either] = [0, 0];
  for (let run = 0; run < RUNS; run += 1) {
    const samples = groups.map(() => ({ units: 0, sum: 0, squares: 0 }));
    let [up, down] = [false, false];
    for (let look = 0; look < LOOKS && !(up && down); look += 1) {
      groups.forEach((arrive, at) => arrive(samples[at]!));
      for (const variant of samples.slice(1)) {
        const interval = sequentialInterval(samples[0]!, variant, { shape, planned, a });
        const control = samples[0]!.sum / samples[0]!.units;
        const verdict = verdictOf({ balance: null, interval, control, smallest: 0.2, direction: 'up', maturing: true });
        if (verdict === 'better') up = true;
        if (verdict === 'worse') down = true;
      }
    }
    if (up) better += 1;
    if (up || down) either += 1;
  }
  return { better: better / RUNS, either: either / RUNS };
}

/** 24,000 units in all, 400 at each look. */
const WEIGHTS = [[200, 200], [320, 80], [360, 40], [380, 20]] as const;
const KINDS = [['a share of 1%', 'share', shareOf(0.01)], ['a share of 5%', 'share', shareOf(0.05)], ['a share of 30%', 'share', shareOf(0.3)], ['a share of 99%', 'share', shareOf(0.99)], ['a skewed sum', 'mean', skewed]] as const;

describe('without a difference, looked at 60 times', () => {
  describe.each(KINDS)('%s', (_, shape, kind) => {
    it.each(WEIGHTS)('at %i to %i, at most one in twenty ever says Better or Worse', (control, variant) => {
      const random = generator(control + variant * 1000);
      const planned = (control + variant) * LOOKS;
      expect(everSaid([kind(control, random), kind(variant, random)], shape, planned).either).toBeLessThanOrEqual(0.05);
    });
  });

  it('with five variants, at most one in twenty names any', () => {
    const random = generator(5);
    expect(everSaid(Array.from({ length: 5 }, () => shareOf(0.05)(100, random)), 'share', 200 * LOOKS).either).toBeLessThanOrEqual(0.05);
  });

  it('and the same look at an ordinary interval would be wrong far more often, so that this tries something', () => {
    const random = generator(1);
    const [control, variant] = [shareOf(0.05)(200, random), shareOf(0.05)(200, random)];
    let wrong = 0;
    for (let run = 0; run < RUNS; run += 1) {
      const [c, v] = [{ units: 0, sum: 0, squares: 0 }, { units: 0, sum: 0, squares: 0 }];
      for (let look = 0; look < LOOKS; look += 1) {
        control(c);
        variant(v);
        const p = (c.sum + v.sum) / (c.units + v.units);
        if (c.units >= 100 && Math.abs(v.sum / v.units - c.sum / c.units) > 1.96 * Math.sqrt(p * (1 - p) * (1 / c.units + 1 / v.units))) {
          wrong += 1;
          break;
        }
      }
    }
    expect(wrong / RUNS).toBeGreaterThan(0.25);
  });
});

describe('with a true difference equal to the smallest that matters', () => {
  it.each([[0.05, 0.2, 5000, 5000], [0.3, 0.1, 5000, 5000], [0.05, 0.4, 8000, 2000], [0.05, 0.4, 9000, 1000]])('of %d, and %d of it more, at %i to %i, at least 78 in a hundred say Better by the planned size', (value, change, ...weights) => {
    const random = generator(7);
    const { perVariant } = plannedSize({ value, change, weights, control: 0 })!;
    const [control, variant] = perVariant.map((units) => Math.round(units / LOOKS)) as [number, number];
    const groups = [shareOf(value)(control, random), shareOf(value * (1 + change))(variant, random)];
    expect(everSaid(groups, 'share', perVariant[0]! + perVariant[1]!).better).toBeGreaterThanOrEqual(0.78);
  });
});
