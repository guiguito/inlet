import { describe, expect, it } from 'vitest';
import {
  audienceGrew, audienceSchema, firstTenth, goalSchema, groupSizes, linkParamsSchema, NEXT_SENDING_STATE, planOf, planSchema, planSteps,
  reachesGoal, releaseOfWave, RESERVED_ISSUE_SLUGS, SENDING_STATES, sendingDraftSchema, sendingPatchSchema, slugOf, testSchema, utmOf, WAVE_PLANS, withLinkParams,
} from '@inlet/shared/email';

/** The rules of sendings (Email Delivery EM-217, EM-262; Email Campaigns EM-600 to EM-619). */

const sum = (numbers: number[]) => numbers.reduce((total, one) => total + one, 0);
const [five] = WAVE_PLANS;

describe('plans (EM-611, EM-614)', () => {
  it('a plan of 5, 15, 30 and the rest gives 1,000 people 50, 150, 300 and 500', () => {
    expect(planSteps(five!, 1_000)).toEqual([50, 150, 300, 500]);
    expect(five).toMatchObject({ release: 'by_itself', everyMinutes: 240 });
  });

  it('the four offered', () => {
    expect(WAVE_PLANS).toEqual([[5, 15, 30], [10, 25], [20], [2, 8, 20, 35]].map((percents) => (
      { steps: [...percents.map((percent) => ({ percent })), { rest: true }], release: 'by_itself', everyMinutes: 240 }
    )));
  });

  it('each step is released as the plan says, unless it says otherwise (EM-612)', () => {
    const plan = planSchema.parse({ steps: [{ percent: 5 }, { percent: 15, release: 'by_hand' }, { people: 10 }, { rest: true, release: 'by_hand' }] });
    expect([1, 2, 3, 4].map((wave) => releaseOfWave(plan, wave))).toEqual(['by_itself', 'by_hand', 'by_itself', 'by_hand']);
    // Waves of a size a person chose may outnumber the steps: they are part of everyone left.
    expect(releaseOfWave(plan, 9)).toBe('by_hand');
    // Too few for every step: those dropped are the last, so each wave keeps the number of its step.
    expect(planSteps(plan, 2)).toEqual([1, 1]);
    expect(releaseOfWave(planSchema.parse({ warmup: true, release: 'by_hand' }), 3)).toBe('by_hand');
    expect(planSchema.safeParse({ steps: [{ rest: true, release: 'never' }] }).success).toBe(false);
  });

  it('every plan releases everybody once, whatever the size', () => {
    expect(WAVE_PLANS).toHaveLength(4);
    for (const plan of WAVE_PLANS) {
      for (let people = 1; people <= 2_000; people += 1) {
        const waves = planSteps(plan, people);
        expect(sum(waves)).toBe(people);
        expect(Math.min(...waves)).toBeGreaterThan(0);
      }
      expect(planSteps(plan, 0)).toEqual([]);
    }
  });

  it('three people and 5, 15, 30', () => {
    expect(planSteps(five!, 3)).toEqual([1, 1, 1]);
  });

  it('a step in people is never more than remain', () => {
    const plan = planSchema.parse({ steps: [{ people: 500 }, { people: 500 }, { rest: true }] });
    expect(planSteps(plan, 600)).toEqual([500, 100]);
  });

  it('a plan that follows the warm-up takes the days’ volumes, and the rest after the last of them', () => {
    const plan = planSchema.parse({ warmup: true });
    expect(plan).toEqual({ warmup: true, release: 'by_itself', everyMinutes: 1_440 });
    expect(planSteps(plan, 1_000, [100, 300, 900])).toEqual([100, 300, 600]);
    expect(planSteps(plan, 1_000, [100, 300])).toEqual([100, 300, 600]);
    expect(planSteps(plan, 1_000, [])).toEqual([1_000]);
    expect(() => planSteps(plan, 1_000)).toThrow();
  });

  it('a plan ends with everyone left, once', () => {
    for (const steps of [[], [{ percent: 5 }], [{ rest: true }, { percent: 5 }], [{ rest: true }, { rest: true }], [{ percent: 0 }, { rest: true }], [{ people: 1, percent: 1 }, { rest: true }]]) {
      expect(planSchema.safeParse({ steps }).success, JSON.stringify(steps)).toBe(false);
    }
    expect(planSchema.safeParse({ warmup: true, steps: [{ rest: true }] }).success).toBe(false);
  });

  it('a first tenth is of 500 at least, and only above 2,000', () => {
    expect(firstTenth(2_000)).toBeNull();
    expect(firstTenth(2_001)).toEqual({ steps: [{ people: 500 }, { rest: true }], release: 'by_itself', everyMinutes: 30 });
    expect(planSteps(firstTenth(40_000)!, 40_000)).toEqual([4_000, 36_000]);
  });

  it('no plan means at once, with the first tenth unless it is skipped', () => {
    const draft = sendingDraftSchema.parse({});
    expect(planSteps(planOf(draft, 40_000), 40_000)).toEqual([4_000, 36_000]);
    expect(planSteps(planOf({ ...draft, skipFirstTenth: true }, 40_000), 40_000)).toEqual([40_000]);
    expect(planSteps(planOf(draft, 100), 100)).toEqual([100]);
    expect(planOf({ ...draft, plan: five! }, 40_000)).toBe(five);
    // A plan that is everyone at once is at once: only skipFirstTenth opts out of the first tenth.
    const atOnce = planSchema.parse({ steps: [{ rest: true }] });
    expect(planSteps(planOf({ ...draft, plan: atOnce }, 40_000), 40_000)).toEqual([4_000, 36_000]);
    expect(planOf({ plan: atOnce, skipFirstTenth: true }, 40_000)).toBe(atOnce);
    expect(planOf({ ...draft, plan: atOnce }, 2_000)).toBe(atOnce);
  });

  it('everyone left, released by hand, stays so when it begins with a first tenth', () => {
    for (const plan of [{ steps: [{ rest: true }], release: 'by_hand' }, { steps: [{ rest: true, release: 'by_hand' }] }]) {
      const followed = planOf({ plan: planSchema.parse(plan), skipFirstTenth: false }, 40_000);
      expect(planSteps(followed, 40_000)).toEqual([4_000, 36_000]);
      expect([releaseOfWave(followed, 1), releaseOfWave(followed, 2)]).toEqual(['by_hand', 'by_hand']);
    }
    expect(releaseOfWave(planOf({ plan: planSchema.parse({ steps: [{ rest: true }] }), skipFirstTenth: false }, 40_000), 2)).toBe('by_itself');
  });
});

describe('groups (EM-618, EM-626)', () => {
  it('are exact counts, and a group that rounds to nobody is empty', () => {
    expect(groupSizes(1_000, { holdoutPercent: 10, sharePercent: 20, splitPercent: 50 })).toEqual({ heldOut: 100, test: 180, a: 90, b: 90 });
    expect(groupSizes(3, { holdoutPercent: 10, sharePercent: 10, splitPercent: 50 })).toEqual({ heldOut: 0, test: 0, a: 0, b: 0 });
    expect(groupSizes(0, { holdoutPercent: 50, sharePercent: 100, splitPercent: 90 })).toEqual({ heldOut: 0, test: 0, a: 0, b: 0 });
    // EM-617, EM-618: a share of those who can take part, whatever the number of the others.
    expect(groupSizes(1_000, { holdoutPercent: 10, sharePercent: 20, splitPercent: 50, canTakePart: 450 })).toEqual({ heldOut: 100, test: 90, a: 45, b: 45 });
    expect(groupSizes(1_000, { holdoutPercent: 10, sharePercent: 100, splitPercent: 50, canTakePart: 0 })).toEqual({ heldOut: 100, test: 0, a: 0, b: 0 });
  });

  it('never hold more than the people', () => {
    for (let people = 0; people <= 60; people += 1) {
      for (const holdoutPercent of [0, 1, 25, 50]) {
        for (const sharePercent of [0, 1, 50, 100]) {
          for (const splitPercent of [10, 50, 90]) {
            const groups = groupSizes(people, { holdoutPercent, sharePercent, splitPercent });
            expect(groups.heldOut + groups.test).toBeLessThanOrEqual(people);
            expect(groups.a + groups.b).toBe(groups.test);
            expect(Math.min(groups.heldOut, groups.a, groups.b)).toBeGreaterThanOrEqual(0);
          }
        }
      }
    }
  });
});

describe('what a person confirmed (EM-151)', () => {
  it('an audience grew by more than a tenth or ten people, the larger', () => {
    expect(audienceGrew(100, 110)).toBe(false);
    expect(audienceGrew(100, 111)).toBe(true);
    expect(audienceGrew(20, 30)).toBe(false);
    expect(audienceGrew(20, 31)).toBe(true);
    expect(audienceGrew(100, 0)).toBe(false);
  });
});

describe('states (EM-217)', () => {
  it('are the table’s', () => {
    expect(Object.keys(NEXT_SENDING_STATE)).toEqual([...SENDING_STATES]);
    expect(NEXT_SENDING_STATE).toEqual({
      draft: ['scheduled', 'sending'],
      scheduled: ['draft', 'scheduled', 'sending', 'held'],
      held: ['sending', 'scheduled', 'draft', 'stopped'],
      sending: ['paused', 'held', 'sent', 'stopped', 'failed'],
      paused: ['sending', 'stopped', 'held'],
      sent: [],
      stopped: [],
      failed: ['draft'],
    });
  });
});

describe('the draft of a sending', () => {
  it('an empty one parses, with every default', () => {
    expect(sendingDraftSchema.parse({})).toEqual({
      name: '', content: {}, test: null, stream: 'marketing', listId: null, senderId: null, senderName: null, brandId: null,
      audience: { tags: [], exclude: { lists: [], segments: [], tags: [], sendings: [], imports: [], domains: [] } },
      plan: null, skipFirstTenth: false, holdoutPercent: 0, goal: null, tracking: null, guard: null,
      links: { on: true, source: 'inlet', medium: 'email', campaign: null }, capExempt: false, public: true,
    });
  });

  it('a patch holds only what it was given', () => {
    expect(sendingPatchSchema.parse({})).toEqual({});
    expect(sendingPatchSchema.parse({ holdoutPercent: 10 })).toEqual({ holdoutPercent: 10 });
    expect(sendingPatchSchema.safeParse({ holdOut: 10 }).success).toBe(false);
  });

  it('refuses what is out of bounds', () => {
    for (const patch of [{ holdoutPercent: 51 }, { guard: { bouncePercent: 6, complaintPercent: null } }, { guard: { bouncePercent: null, complaintPercent: 0.4 } }, { tracking: { clicks: 'yes', opens: null } }]) {
      expect(sendingPatchSchema.safeParse(patch).success, JSON.stringify(patch)).toBe(false);
    }
    expect(audienceSchema.safeParse({ segmentId: 'seg_1', rules: { groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] } }).success).toBe(false);
    expect(audienceSchema.safeParse({ segment: 'seg_1' }).success).toBe(false);
  });

  it('holds no character the database refuses', () => {
    expect(linkParamsSchema.safeParse({ source: '\u0000\u0000' }).success).toBe(false);
    expect(audienceSchema.parse({ segmentId: 'seg\u0000_1', exclude: { lists: ['lst\u0000_1'] } })).toMatchObject({ segmentId: 'seg_1', exclude: { lists: ['lst_1'] } });
    expect(audienceSchema.safeParse({ segmentId: '\u0000' }).success).toBe(false);
    expect(goalSchema.parse({ source: 'custom', event: 'paid', param: { key: 'plan', operator: 'equals', value: 'p\u0000ro' } }).param!.value).toBe('pro');
  });

  it('a test of two versions (EM-617, EM-618)', () => {
    expect(testSchema.parse({ what: 'subject' })).toEqual({ what: 'subject', b: { subjects: {} }, sharePercent: 20, splitPercent: 50, choose: 'person' });
    expect(testSchema.safeParse({ what: 'content', b: { senderName: 'Ada' } }).success).toBe(false);
    for (const bad of [{ splitPercent: 9 }, { splitPercent: 91 }, { sharePercent: 0 }, { choose: { by: 'opens', afterHours: 4 } }, { choose: { by: 'clicks', afterHours: 169 } }]) {
      expect(testSchema.safeParse({ what: 'subject', ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('a goal (EM-624)', () => {
    expect(goalSchema.parse({ source: 'custom', event: 'order_paid' }).windowHours).toBe(168);
    expect(goalSchema.safeParse({ source: 'analytics', event: 'Order.Paid', param: { key: 'plan.name', operator: 'equals', value: 'pro' } }).success).toBe(true);
    for (const bad of [
      { source: 'custom', event: 'Order Paid' }, { source: 'custom', event: 'order_paid', windowHours: 2_161 },
      { source: 'custom', event: 'order_paid', param: { key: 'total', operator: 'greater', value: '10' } },
      { source: 'custom', event: 'order_paid', param: { key: 'plan', operator: 'contains', value: 3 } }, { source: 'custom', event: 'inlet_order' },
    ]) expect(goalSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it.each([
    ['equals', 'Pro', { plan: 'PRO' }, true], ['equals', 'é', { plan: 'E\u0301' }, true], ['equals', 3, { plan: '3' }, false], ['equals', true, { plan: true }, true], ['equals', 'pro', {}, false],
    ['not_equals', 'pro', { plan: 'Pro' }, false], ['not_equals', 'pro', {}, true], ['not_equals', 3, { plan: '3' }, true],
    ['contains', 'RO', { plan: 'pro' }, true], ['contains', '3', { plan: 3 }, false], ['contains', 'x', {}, false],
    ['greater', 3, { plan: 3.1 }, true], ['greater', 3, { plan: 3 }, false], ['greater', 3, { plan: '4' }, false], ['less', 3, { plan: 2 }, true], ['less', 3, {}, false],
  ] as const)('a goal whose parameter %s %j, and an event with %j: %j', (operator, value, params, reached) => {
    const goal = goalSchema.parse({ source: 'custom', event: 'order_paid', param: { key: 'plan', operator, value } });
    expect(reachesGoal(goal, { name: 'order_paid', params })).toBe(reached);
    expect(reachesGoal(goal, { name: 'order_lost', params })).toBe(false);
  });
});

describe('link parameters (EM-606)', () => {
  const utm = utmOf(linkParamsSchema.parse({}), 'winter tides')!;
  const query = 'utm_source=inlet&utm_medium=email&utm_campaign=winter%20tides';

  it('are the sending’s key unless another is written, and none when off', () => {
    expect(utm).toEqual({ utm_source: 'inlet', utm_medium: 'email', utm_campaign: 'winter tides' });
    expect(utmOf(linkParamsSchema.parse({ campaign: 'spring' }), 'key')!.utm_campaign).toBe('spring');
    expect(utmOf(linkParamsSchema.parse({ on: false }), 'key')).toBeUndefined();
  });

  it.each([
    ['https://a.com', `https://a.com?${query}`],
    ['https://a.com/p?', `https://a.com/p?${query}`],
    ['https://a.com/p?a={{attr.x}}&b=2', `https://a.com/p?a={{attr.x}}&b=2&${query}`],
    ['https://a.com/p#part', `https://a.com/p?${query}#part`],
    ['https://a.com/p?a=%20é#part?x', `https://a.com/p?a=%20é&${query}#part?x`],
    ['https://a.com/{{attr.page | "#?"}}', `https://a.com/{{attr.page | "#?"}}?${query}`],
  ])('%s', (address, expected) => expect(withLinkParams(address, utm)).toBe(expected));

  it.each([
    ['https://a.com/?a=1&#38;b=2', `https://a.com/?a=1&#38;b=2&${query}`],
    ['https://a.com/?a=1&#x26;b=2#part', `https://a.com/?a=1&#x26;b=2&${query}#part`],
    ['https://a.com/?a=1&#38;', `https://a.com/?a=1&#38;${query}`],
  ])('reads a numeric entity as the & it is: %s', (address, expected) => expect(withLinkParams(address, utm)).toBe(expected));

  it.each(['https://a.com/?a=1&#38;utm_source=x', 'https://a.com/?utm_source=x', 'https://a.com/?a=1&amp;utm_campaign=x', 'mailto:ada@a.com', 'tel:+33100000000', '{{unsubscribe_url}}', '{{attr.url | "https://a.com"}}', ''])(
    'leaves %s',
    (address) => expect(withLinkParams(address, utm)).toBe(address),
  );
});

describe('the address of an issue', () => {
  it('slugOf', () => {
    expect(slugOf('Winter tides!', 'issue')).toBe('winter-tides');
    expect(slugOf('Été à Brest', 'issue')).toBe('ete-a-brest');
    expect(slugOf('Œuvre à la Straße', 'issue')).toBe('oeuvre-a-la-strasse');
    expect(slugOf('Ærø, Łódź, Đà', 'issue')).toBe('aero-lodz-da');
    expect(slugOf('冬の潮', 'issue-3')).toBe('issue-3');
    expect(slugOf('a'.repeat(63) + ' b', 'issue')).toBe('a'.repeat(63));
    for (const word of RESERVED_ISSUE_SLUGS) expect(RESERVED_ISSUE_SLUGS).not.toContain(slugOf(word, 'issue'));
    expect(slugOf('Embed', 'issue')).toBe('embed-issue');
  });
});
