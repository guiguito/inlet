/**
 * The arithmetic of experiments (Experiments PRD Appendix B.2 to B.5), pure and without an import, so that the API,
 * the page's plan and the tests run the same code. What it says in words is `experiments.ts`.
 */

/** What is known of a group: its matured units, and the sum of their values and of their squares. A share is a mean of zeros and ones. */
export type Sample = { units: number; sum: number; squares: number };
export type MetricShape = 'share' | 'mean';

/** B.3: in the place of the planned size when there is no plan. */
const UNITS_WITHOUT_PLAN = 5000;
/** EX-055. */
const MIN_UNITS = 100;
const MIN_OF_EACH = 10;

const meanOf = (of: Sample) => of.sum / of.units;
/** Rounding may leave a little less than zero where every value is the same. */
const varianceOf = (of: Sample) => Math.max(0, of.squares / of.units - meanOf(of) ** 2);

/**
 * B.2. The second standard error guards against a small group that has seen almost no conversion, whose own variance is close to
 * zero. `relative` is null unless control is more than five of its own standard errors above zero.
 */
export function difference(control: Sample, variant: Sample): { value: number; standardError: number; relative: { value: number; standardError: number } | null } {
  const [m0, m1] = [meanOf(control), meanOf(variant)];
  const [e0, e1] = [varianceOf(control) / control.units, varianceOf(variant) / variant.units];
  const together = varianceOf({ units: control.units + variant.units, sum: control.sum + variant.sum, squares: control.squares + variant.squares });
  const value = m1 - m0;
  return {
    value,
    standardError: Math.max(Math.sqrt(e0 + e1), Math.sqrt(together * (1 / control.units + 1 / variant.units))),
    relative: m0 > 5 * Math.sqrt(e0) ? { value: value / m0, standardError: Math.sqrt(e1 + (m1 / m0) ** 2 * e0) / m0 } : null,
  };
}

/** B.3: what multiplies the standard error. `units` and `planned` are of the two groups together, `a` the chance of being wrong. */
export function intervalFactor(units: number, planned: number, a: number): number {
  const r = (-2 * Math.log(a) + Math.log(1 - 2 * Math.log(a))) / planned;
  const nr = units * r;
  return Math.sqrt(((2 * (nr + 1)) / nr) * Math.log(Math.sqrt(nr + 1) / a));
}

/**
 * B.3: a range that is true at every look. Null below the minimums of EX-055. `planned` is the planned size of these two groups
 * together, not of every variant. The relative range is there only where the absolute one excludes zero.
 */
export function sequentialInterval(
  control: Sample,
  variant: Sample,
  of: { shape: MetricShape; planned: number | null; a: number },
): { value: number; low: number; high: number; relative: { value: number; low: number; high: number } | null } | null {
  const units = control.units + variant.units;
  const did = control.sum + variant.sum;
  if (control.units < MIN_UNITS || variant.units < MIN_UNITS) return null;
  if (of.shape === 'share' && (did < MIN_OF_EACH || units - did < MIN_OF_EACH)) return null;
  // A size that is none would make a range of NaN, in which a harmed guardrail is not seen.
  const planned = of.planned !== null && of.planned > 0 && of.planned < Infinity ? of.planned : UNITS_WITHOUT_PLAN;
  const factor = intervalFactor(units, planned, of.a);
  const range = ({ value, standardError }: { value: number; standardError: number }) => ({ value, low: value - factor * standardError, high: value + factor * standardError });
  const { relative, ...absolute } = difference(control, variant);
  const interval = range(absolute);
  return { ...interval, relative: relative && (interval.low > 0 || interval.high < 0) ? range(relative) : null };
}

/** The complementary error function, to 1.2e-7 of its value everywhere, far tails included (Numerical Recipes, `erfcc`), for x ≥ 0. */
function erfc(x: number): number {
  const t = 1 / (1 + 0.5 * x);
  const terms = [-1.26551223, 1.00002368, 0.37409196, 0.09678418, -0.18628806, 0.27886807, -1.13520398, 1.48851587, -0.82215223, 0.17087277];
  return t * Math.exp(-x * x + terms.reduceRight((sum, term) => sum * t + term, 0));
}

/** EX-040: a chi-squared test of the units received against the weights. Null while a variant expects fewer than five. */
export function balanceCheck(received: readonly number[], weights: readonly number[]): { chiSquared: number; probability: number } | null {
  const total = received.reduce((sum, units) => sum + units, 0);
  const weight = weights.reduce((sum, one) => sum + one, 0);
  const expected = weights.map((one) => (total * one) / weight);
  if (expected.some((units) => units < 5)) return null;
  const chiSquared = expected.reduce((sum, units, at) => sum + (received[at]! - units) ** 2 / units, 0);
  // The upper tail, from one or two degrees of freedom up by twos.
  const half = chiSquared / 2;
  const freedom = weights.length - 1;
  const odd = freedom % 2 === 1;
  let probability = odd ? erfc(Math.sqrt(half)) : Math.exp(-half);
  let term = odd ? 2 * Math.sqrt(half / Math.PI) * Math.exp(-half) : half * Math.exp(-half);
  for (let k = odd ? 3 : 4; k <= freedom; k += 2) {
    probability += term;
    term *= half / (k / 2);
  }
  return { chiSquared, probability };
}

/** B.5: the normal quantile for the 5% divided by 1, 2, 3 or 4 variants beside control, since an experiment has five at most. */
const QUANTILES = [1.96, 2.2414027, 2.3939798, 2.4977055];

/**
 * B.5: the matured units that show a relative `change` four times in five. `change` is negative where less is wished for, and with a
 * `variance` the value is a mean. `control` is its place in `weights`. Null where no number of units would: a share
 * of nobody or of everybody, or that the change takes there or past it, a mean of zero, or values that are all the same. And past what a
 * whole number holds exactly, which a change or a value near zero comes to.
 */
export function plannedSize(of: { value: number; variance?: number; change: number; weights: readonly number[]; control: number }): { total: number; perVariant: number[] } | null {
  const { value: p, variance, change, weights, control } = of;
  const q = p * (1 + change);
  if (variance === undefined && ![p, q].every((share) => share > 0 && share < 1)) return null;
  const spread = (share: number) => variance ?? share * (1 - share);
  const scale = (1.7 * (QUANTILES[weights.length - 2]! + 0.84) ** 2) / (q - p) ** 2;
  // Units for each unit of weight. A pair needs its number divided by its weights, and the largest pair decides.
  const perWeight = Math.max(...weights.flatMap((weight, at) => (at === control ? [] : [scale * (spread(p) / weights[control]! + spread(q) / weight)])));
  const perVariant = weights.map((weight) => Math.ceil(perWeight * weight));
  const total = perVariant.reduce((sum, units) => sum + units, 0);
  return total > 0 && total <= Number.MAX_SAFE_INTEGER ? { total, perVariant } : null;
}

/** EX-030: the day, counted from 1, at which `needed` units are enrolled. Past the curve the mean of its last seven days goes on. Null: never. */
export function daysToEnrol(newUnitsByDay: readonly number[], needed: number): number | null {
  if (needed <= 0) return 0;
  let enrolled = 0;
  for (const [at, units] of newUnitsByDay.entries()) {
    enrolled += units;
    if (enrolled >= needed) return at + 1;
  }
  const last = newUnitsByDay.slice(-7);
  const pace = last.reduce((sum, units) => sum + units, 0) / last.length;
  return pace > 0 && Number.isFinite(needed) ? newUnitsByDay.length + Math.ceil((needed - enrolled) / pace) : null;
}
