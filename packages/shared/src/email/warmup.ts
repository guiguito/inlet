/** Warm-up plans (EM-265 to EM-268, Appendix B.2 of Email Delivery). Pure. */

export const WARMUP = { firstVolumeMin: 10, targetVolumeMax: 10_000_000, daysMin: 5, daysMax: 45 } as const;

/** Whole hundreds from 1,000, fifties from 200, tens below. */
const rounded = (volume: number): number => {
  const step = volume >= 1_000 ? 100 : volume >= 200 ? 50 : 10;
  return Math.round(volume / step) * step;
};

/** B.2: a constant factor a day, rounded, never lower than the day before, between the first volume and the target. */
export function warmupVolumes(first: number, target: number, days: number): number[] {
  const volumes: number[] = [];
  for (let day = 1; day <= days; day += 1) {
    const exact = day === 1 ? first : day === days ? target : first * (target / first) ** ((day - 1) / (days - 1));
    volumes.push(Math.max(volumes.at(-1) ?? first, Math.min(target, Math.max(first, rounded(exact)))));
  }
  return volumes;
}

export type WarmupProgress = { volumes: readonly number[]; day: number; daySent: number; paused: boolean };

/** What may still leave today. */
export const warmupLeft = ({ volumes, day, daySent }: Pick<WarmupProgress, 'volumes' | 'day' | 'daySent'>): number => Math.max(0, volumes[day - 1]! - daySent);

/** EM-267: whether the next day of the plan follows this one, or this one comes again. */
export const warmupAdvances = ({ volumes, day, daySent, paused }: WarmupProgress, guardHolds: boolean): boolean => !paused && guardHolds && daySent * 2 >= volumes[day - 1]!;

/**
 * EM-266: in how many days from today the last of `waiting` messages leaves, 0 for today, if the plan advances each day and `others`, the
 * transactional messages of a day, go on taking their part of it (EM-268). Null: never while it is paused, since they take all of its day.
 * After the last day nothing is held any more.
 */
export function warmupDaysLeft(plan: WarmupProgress, waiting: number, others = 0): number | null {
  let left = waiting - warmupLeft(plan);
  if (left <= 0) return 0;
  const room = (volume: number) => Math.max(0, volume - others);
  if (plan.paused) return room(plan.volumes[plan.day - 1]!) > 0 ? Math.ceil(left / room(plan.volumes[plan.day - 1]!)) : null;
  for (let days = 1; ; days += 1) {
    const volume = plan.volumes[plan.day - 1 + days];
    if (volume === undefined || (left -= room(volume)) <= 0) return days;
  }
}
