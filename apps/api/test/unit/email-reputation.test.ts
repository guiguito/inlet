import { describe, expect, it } from 'vitest';
import { emailRates, GUARD, judgeGuard, ledgerEffect, scoreReputation, warmupAdvances, warmupDaysLeft, warmupVolumes, type ReputationFigures } from '@inlet/shared/email';

/** The pure judgements of Email Delivery: the rates (EM-101), the guard (EM-260), the score (B.1) and warm-up (B.2). */

const good: ReputationFigures = { accepted: 100_000, delivered: 100_000, bouncedHard: 0, complained: 0, undelivered: 0, marketingDelivered: 100_000, marketingUnsubscribed: 0, dns: { authenticated: true, dmarc: true } };
const score = (change: Partial<ReputationFigures>) => scoreReputation({ ...good, ...change });

describe('the reputation score (EM-270, B.1)', () => {
  it.each<[string, Partial<ReputationFigures>, number, string]>([
    ['nothing wrong', {}, 100, 'healthy'],
    ['complaints at 0.05% exactly', { complained: 50 }, 100, 'healthy'],
    ['complaints above 0.05%', { complained: 51 }, 94, 'healthy'],
    ['complaints below 0.1%', { complained: 99 }, 94, 'healthy'],
    ['complaints at 0.1%', { complained: 100 }, 78, 'watch'],
    ['complaints below 0.3%', { complained: 299 }, 78, 'watch'],
    ['complaints at 0.3%', { complained: 300 }, 55, 'at_risk'],
    ['bounces below 1%', { bouncedHard: 999 }, 100, 'healthy'],
    ['bounces at 1%', { bouncedHard: 1_000 }, 95, 'healthy'],
    ['bounces below 2%', { bouncedHard: 1_999 }, 95, 'healthy'],
    ['bounces at 2%', { bouncedHard: 2_000 }, 84, 'watch'],
    ['bounces below 5%', { bouncedHard: 4_999 }, 84, 'watch'],
    ['bounces at 5%', { bouncedHard: 5_000 }, 65, 'watch'],
    ['undelivered at 3%', { undelivered: 3_000 }, 100, 'healthy'],
    ['undelivered above 3%', { undelivered: 3_001 }, 92, 'healthy'],
    ['undelivered at 6%', { undelivered: 6_000 }, 92, 'healthy'],
    ['undelivered above 6%', { undelivered: 6_001 }, 80, 'watch'],
    ['unsubscribes below 0.5%', { marketingUnsubscribed: 499 }, 100, 'healthy'],
    ['unsubscribes at 0.5%', { marketingUnsubscribed: 500 }, 94, 'healthy'],
    ['unsubscribes below 1.5%', { marketingUnsubscribed: 1_499 }, 94, 'healthy'],
    ['unsubscribes at 1.5%', { marketingUnsubscribed: 1_500 }, 85, 'healthy'],
    ['no SPF or DKIM', { dns: { authenticated: false, dmarc: true } }, 70, 'watch'],
    ['no DMARC', { dns: { authenticated: true, dmarc: false } }, 90, 'healthy'],
    ['DNS nobody has read', { dns: { authenticated: null, dmarc: null } }, 100, 'healthy'],
    ['exactly 40', { complained: 300, marketingUnsubscribed: 1_500 }, 40, 'at_risk'],
    ['below 40', { complained: 300, bouncedHard: 2_000 }, 39, 'critical'],
    ['everything at once', { complained: 300, bouncedHard: 5_000, undelivered: 9_000, marketingUnsubscribed: 1_500, dns: { authenticated: false, dmarc: false } }, 0, 'critical'],
  ])('%s', (_, change, expected, level) => {
    expect(score(change)).toMatchObject({ score: expected, level });
  });

  it('lowers for a rate only from 3 complaints and 5 bounces, and does not call such a domain healthy', () => {
    const small = { accepted: 200, delivered: 200, marketingDelivered: 0 };
    expect(score({ ...small, complained: 2 })).toMatchObject({ score: 100, level: 'watch', causes: [{ signal: 'complaints', penalty: 0, count: 2, of: 200 }] });
    expect(score({ ...small, complained: 3 })).toMatchObject({ score: 55, causes: [{ signal: 'complaints', penalty: 45 }] });
    expect(score({ ...small, bouncedHard: 4 })).toMatchObject({ score: 100, level: 'watch', causes: [{ signal: 'hard_bounces', penalty: 0 }] });
    expect(score({ ...small, bouncedHard: 5 })).toMatchObject({ score: 84, causes: [{ signal: 'hard_bounces', penalty: 16 }] });
  });

  it('says that there is not enough mail below 200 messages, and still what DNS lacks', () => {
    expect(score({ accepted: 199, delivered: 199, dns: { authenticated: true, dmarc: false } })).toMatchObject({ score: null, level: null, messages: 199, causes: [{ signal: 'dmarc' }] });
    expect(score({ accepted: 200, delivered: 200 }).score).toBe(100);
  });

  it('gives each cause its figure and what to do', () => {
    const { causes } = score({ complained: 300, bouncedHard: 1_000 });
    expect(causes.map(({ message }) => message)).toEqual(['300 of 100,000 delivered messages were reported as spam: 0.3%.', '1,000 of 100,000 accepted messages bounced for good: 1%.']);
    for (const { todo } of causes) expect(todo.length).toBeGreaterThan(40);
  });

  it('says what each sending did to it (EM-271)', () => {
    expect([{}, { bouncedHard: 1_000 }, { undelivered: 9_000 }, { bouncedHard: 2_000 }, { complained: 100 }].map((change) => ledgerEffect({ ...good, ...change }))).toEqual(['none', 'watch', 'watch', 'harmful', 'harmful']);
  });
});

describe('the guard (EM-260)', () => {
  const limits = { bouncePercent: 2, complaintPercent: 0.1 };
  const judge = (accepted: number, delivered: number, bouncedHard: number, complained: number, over = limits) => {
    const { bounces, complaints } = judgeGuard({ accepted, delivered, bouncedHard, complained }, over);
    return [bounces.crossed, complaints.crossed];
  };
  it('acts from 10 bounces and above 2%, from 5 complaints and above 0.1%, and not at the limit itself', () => {
    expect(judge(100, 100, 9, 4)).toEqual([false, false]);
    expect(judge(499, 4_999, 10, 5)).toEqual([true, true]);
    expect(judge(500, 5_000, 10, 5)).toEqual([false, false]);
    expect(judge(500, 5_000, 11, 6)).toEqual([true, true]);
    expect(judge(0, 0, 0, 0)).toEqual([false, false]);
    // Every whole figure at 0.07% and 0.29%, which a division in floating point puts on both sides.
    for (let thousands = 10; thousands < 400; thousands += 10) {
      for (const percent of [0.07, 0.29]) {
        const of = thousands * 1_000;
        const count = Math.round((of * percent) / 100);
        expect(judge(of, of, 0, count, { bouncePercent: 2, complaintPercent: percent })[1], `${count} of ${of}`).toBe(false);
        expect(judge(of, of, 0, count + 1, { bouncePercent: 2, complaintPercent: percent })[1]).toBe(count + 1 >= GUARD.complaints.minimum);
      }
    }
  });
});

describe('the rates (EM-101)', () => {
  const figures = { attempted: 5_000, accepted: 4_800, delivered: 4_020, bouncedHard: 40, bouncedSoft: 8, complained: 4, unsubscribed: 20, failed: 150, unknown: 50, clicks: 312, opens: 0, trackedDelivered: 0, trackedClicked: 0, trackedOpened: 0 };
  it('each have their basis', () => {
    const rates = emailRates(figures);
    expect(Object.fromEntries(Object.entries(rates).map(([name, { count, of, basis }]) => [name, [count, of, basis]]))).toEqual({
      delivery: [4_020, 4_800, 'accepted'], bounce: [48, 4_800, 'accepted'], hardBounce: [40, 4_800, 'accepted'], complaint: [4, 4_020, 'delivered'], unsubscribe: [20, 4_020, 'delivered'],
      failed: [150, 5_000, 'attempted'], unknown: [50, 5_000, 'attempted'], clicksPerDelivered: [312, 4_020, 'delivered'], opensPerDelivered: [0, 4_020, 'delivered'],
      click: [0, 0, 'delivered_tracked_individually'], open: [0, 0, 'delivered_tracked_individually'],
    });
    expect(rates.clicksPerDelivered.says).toBe('312 clicks from 4,020 delivered. Clicks are counted, not people, because tracking is in total.');
    expect(rates.bounce).toMatchObject({ value: 0.01, says: '48 of 4,800 accepted messages bounced: 1%.' });
    expect(rates.click.value).toBeNull();
    expect(emailRates({ ...figures, delivered: 0, complained: 0 }).complaint).toMatchObject({ value: null, says: 'There are no delivered messages to judge by.' });
  });
  it('say nothing false of one, of nearly none and of nearly all, and give no share above the whole', () => {
    const says = (change: Partial<typeof figures>) => emailRates({ ...figures, ...change });
    expect(says({ delivered: 1_000_000, complained: 1 }).complaint.says).toBe('1 of 1,000,000 delivered messages was reported as spam: less than 0.01%.');
    expect(says({ accepted: 1_000_000, delivered: 999_999 }).delivery.says).toBe('999,999 of 1,000,000 accepted messages were delivered: more than 99.99%.');
    expect(says({ accepted: 10, delivered: 10 }).delivery).toMatchObject({ value: 1, says: '10 of 10 accepted messages were delivered: 100%.' });
    expect(says({ clicks: 1 }).clicksPerDelivered.says).toMatch(/^1 click from 4,020 delivered/);
    expect(says({ delivered: 1, unsubscribed: 2 }).unsubscribe).toMatchObject({ value: null, count: 2, of: 1, says: '2 were unsubscribed from, and only 1 delivered message is counted here, so there is no share to give. An outcome counts on the day it comes.' });
    expect(says({ delivered: 2, clicks: 5 }).clicksPerDelivered.value).toBe(2.5);
  });
});

describe('warm-up (EM-265 to EM-267, B.2)', () => {
  it('gives the volumes of the PRD', () => {
    expect(warmupVolumes(50, 5_000, 14)).toEqual([50, 70, 100, 140, 200, 300, 400, 600, 850, 1_200, 1_700, 2_500, 3_500, 5_000]);
  });
  it('never falls, never passes the target, and ends at it, rounded', () => {
    for (const [first, target, days] of [[10, 10, 5], [10, 12, 45], [55, 1_250, 7], [12, 999, 20], [199, 201, 5], [10, 10_000_000, 45], [940, 1_010, 30]] as const) {
      const volumes = warmupVolumes(first, target, days);
      expect(volumes).toHaveLength(days);
      volumes.forEach((volume, at) => expect(volume, `${first} to ${target}, day ${at + 1}`).toBeGreaterThanOrEqual(volumes[at - 1] ?? first));
      expect(Math.max(...volumes)).toBeLessThanOrEqual(target);
      // The target as B.2 rounds it.
      expect(volumes.at(-1)!).toBeGreaterThanOrEqual(target * 0.8);
    }
  });
  const plan = { volumes: [50, 70, 100], day: 1, daySent: 0, paused: false };
  it('advances from half of the volume, and not when paused or when the guard objects', () => {
    expect([24, 25].map((daySent) => warmupAdvances({ ...plan, daySent }, true))).toEqual([false, true]);
    expect([warmupAdvances({ ...plan, daySent: 50 }, false), warmupAdvances({ ...plan, daySent: 50, paused: true }, true)]).toEqual([false, false]);
  });
  it('says when the last message leaves', () => {
    expect([0, 50, 51, 120, 121, 220, 221, 100_000].map((waiting) => warmupDaysLeft(plan, waiting))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(warmupDaysLeft({ ...plan, daySent: 40 }, 11)).toBe(1);
    expect(warmupDaysLeft({ ...plan, paused: true }, 200)).toBe(3);
    // Sixty receipts a day: 50 today, then 10, then 40, and the plan is over.
    expect([50, 60, 61, 100, 101].map((waiting) => warmupDaysLeft(plan, waiting, 60))).toEqual([0, 1, 2, 2, 3]);
    expect([warmupDaysLeft({ ...plan, paused: true }, 200, 40), warmupDaysLeft({ ...plan, paused: true }, 200, 50)]).toEqual([15, null]);
  });
});
