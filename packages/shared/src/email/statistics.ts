/** What a difference between two shares means (Email Campaigns A.3, EM-619, EM-626). Pure. */

/** Two-sided 95%, and the point of 80% power. */
const Z = 1.959964;
const Z_POWER = 0.841621;

/** Wilson's interval of a share. */
function wilson(count: number, of: number): [number, number] {
  const share = count / of;
  const centre = share + (Z * Z) / (2 * of);
  const spread = Z * Math.sqrt((share * (1 - share)) / of + (Z * Z) / (4 * of * of));
  const scale = 1 + (Z * Z) / of;
  return [(centre - spread) / scale, (centre + spread) / scale];
}

/**
 * `a` minus `b`, with the 95% interval of Newcombe on Wilson's intervals. Both are shares of people. Null below 30
 * people in either group; `clear` false when the interval holds zero: "Not enough people to tell".
 */
export function compareShares(a: { count: number; of: number }, b: { count: number; of: number }): { difference: number; low: number; high: number; clear: boolean } | null {
  if (a.of < 30 || b.of < 30) return null;
  const [first, second] = [a.count / a.of, b.count / b.of];
  const [[lowA, highA], [lowB, highB]] = [wilson(a.count, a.of), wilson(b.count, b.of)];
  const difference = first - second;
  const low = difference - Math.hypot(first - lowA, highB - second);
  const high = difference + Math.hypot(highA - first, second - lowB);
  // A rounding error of the size of 1e-17 is not a difference.
  return { difference, low, high, clear: low > 1e-12 || high < -1e-12 };
}

/** EM-626: how many people each group needs for a change from one share to the other to be seen four times in five, at 5% two-sided. */
export function peopleNeeded(from: number, to: number): number {
  if (from === to) return Infinity;
  const mean = (from + to) / 2;
  const spread = Z * Math.sqrt(2 * mean * (1 - mean)) + Z_POWER * Math.sqrt(from * (1 - from) + to * (1 - to));
  return Math.ceil((spread / (to - from)) ** 2);
}
