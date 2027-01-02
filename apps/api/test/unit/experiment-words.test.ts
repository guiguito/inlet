import {
  decisionMark, experimentDefinitionSchema, isHarmed, metricKey, planSentence, sentenceOf, splitChange, verdictOf,
  type ConfigParameter, type ConfigRule, type ConfigSplitCondition, type ConfigTemplate, type ExperimentMetric, type PlanAnswer, type SentenceInput, type VerdictInput,
} from '@inlet/shared';
import { describe, expect, it } from 'vitest';

const subscribed: ExperimentMetric = { kind: 'did', event: 'subscription_started', filters: [], direction: 'up' };
const crashFree: ExperimentMetric = { kind: 'crashFree', direction: 'up' };
const created: ExperimentMetric = { kind: 'count', event: 'project_created', filters: [], direction: 'up' };
const amount: ExperimentMetric = { kind: 'sum', event: 'purchase_completed', param: 'amount', filters: [], direction: 'up' };

const base: SentenceInput = {
  verdict: 'better', unit: 'installation', variant: 'annual_first', control: 'control', metric: { metric: subscribed }, smallest: 0.2,
  interval: { low: 0.0025, high: 0.0425, relative: { low: 0.05, high: 0.85 } },
  matured: 3800, planned: 3800, window: { value: 7, unit: 'day' }, daysLeft: null,
  received: [{ key: 'control', units: 4890, weight: 5000 }, { key: 'annual_first', units: 4120, weight: 5000 }],
  harmed: [], underAWeek: false, enrolling: true,
};
const say = (over: Partial<SentenceInput>) => sentenceOf({ ...base, ...over });
const fewer = { low: -0.0425, high: -0.0025, relative: { low: -0.85, high: -0.05 } };

describe('the sentence of a verdict (Experiments PRD EX-053)', () => {
  it('stays one line whatever a funnel is called, with its name inside its backticks (EX-073)', () => {
    const funnel = (funnelName: string) => ({ metric: { kind: 'funnel' as const, funnelId: 'afn_1', direction: 'up' as const }, funnelName });
    const named = funnel('On`board`ing\r\n\u2028now\u0085\u2029');
    expect(say({ metric: named })).toContain('more installations finished `Onboarding now` than');
    expect(say({ harmed: [named] })).toMatch(/^Better, and it harms `Onboarding now`\. /);
    expect(say({ metric: funnel('`\n`') })).toContain('finished the funnel than');
  });

  it('better, for each kind of metric', () => {
    expect(say({})).toBe('Better. With `annual_first`, between 5% and 85% more installations did `subscription_started` than with `control`.');
    expect(say({ unit: 'user' })).toBe('Better. With `annual_first`, between 5% and 85% more people did `subscription_started` than with `control`.');
    expect(say({ metric: { metric: { kind: 'returned', event: 'app_started', filters: [], fromDay: 5, toDay: 7, direction: 'up' } } })).toBe('Better. With `annual_first`, between 5% and 85% more installations came back than with `control`.');
    expect(say({ metric: { metric: { kind: 'funnel', funnelId: 'afn_1', direction: 'up' }, funnelName: 'Onboarding' } })).toBe('Better. With `annual_first`, between 5% and 85% more installations finished `Onboarding` than with `control`.');
    expect(say({ metric: { metric: crashFree } })).toBe('Better. With `annual_first`, between 5% and 85% more installations had no crash than with `control`.');
    expect(say({ metric: { metric: created } })).toBe('Better. With `annual_first`, `project_created` happens between 5% and 85% more often than with `control`.');
    expect(say({ metric: { metric: amount } })).toBe('Better. With `annual_first`, the `amount` of `purchase_completed` is between 5% and 85% higher than with `control`.');
  });

  it('worse', () => {
    const worse = { verdict: 'worse', interval: fewer } as const;
    expect(say(worse)).toBe('Worse. With `annual_first`, between 5% and 85% fewer installations did `subscription_started` than with `control`.');
    expect(say({ ...worse, metric: { metric: created } })).toBe('Worse. With `annual_first`, `project_created` happens between 5% and 85% less often than with `control`.');
    expect(say({ ...worse, metric: { metric: amount } })).toBe('Worse. With `annual_first`, the `amount` of `purchase_completed` is between 5% and 85% lower than with `control`.');
  });

  it('says what happened, whichever way is wished for', () => {
    const metric = { metric: { ...subscribed, event: 'refund_asked', direction: 'down' } } as const;
    expect(say({ metric, interval: fewer })).toBe('Better. With `annual_first`, between 5% and 85% fewer installations did `refund_asked` than with `control`.');
    expect(say({ metric, verdict: 'worse' })).toBe('Worse. With `annual_first`, between 5% and 85% more installations did `refund_asked` than with `control`.');
  });

  it('in points, or in the metric itself, where there is no relative range', () => {
    const interval = { low: 0.0059, high: 0.0393, relative: null };
    expect(say({ interval })).toBe('Better. With `annual_first`, between 0.6 and 3.9 points more installations did `subscription_started` than with `control`.');
    expect(say({ verdict: 'worse', interval: { low: -0.0393, high: -0.0059, relative: null } })).toBe('Worse. With `annual_first`, between 0.6 and 3.9 points fewer installations did `subscription_started` than with `control`.');
    const mean = { low: 0.59, high: 3.93, relative: null };
    expect(say({ interval: mean, metric: { metric: amount } })).toBe('Better. With `annual_first`, the `amount` of `purchase_completed` is between 0.6 and 3.9 more than with `control`.');
    expect(say({ interval: mean, metric: { metric: created } })).toBe('Better. With `annual_first`, `project_created` happens between 0.6 and 3.9 more often than with `control`.');
    // B.2: near zero the two ranges may differ, and a relative one that holds zero is not said.
    expect(say({ interval: { ...interval, relative: { low: -0.01, high: 0.9 } } })).toContain('between 0.6 and 3.9 points more');
  });

  it('never rounds to nothing, nor takes away more than everything', () => {
    expect(say({ interval: { low: 0.0001, high: 0.9, relative: { low: 0.0042, high: 12.345 } } })).toContain('between 0.4% and 1,235% more');
    expect(say({ interval: { low: 0.00004, high: 0.5, relative: null } })).toContain('between 0.004 and 50 points more');
    expect(say({ verdict: 'worse', interval: { low: -0.05, high: -0.01, relative: { low: -1.04, high: -0.4 } } })).toContain('between 40% and 100% fewer');
  });

  it('no difference, too early, could not tell', () => {
    expect(say({ verdict: 'noDifference' })).toBe('No difference that matters. If there is one, it is smaller than the 20% you said would matter.');
    expect(say({ verdict: 'tooEarly', matured: 960, daysLeft: 9 })).toBe('Too early to tell. 960 of 3,800 installations with `annual_first` have been followed for 7 days. Come back in 9 days.');
    expect(say({ verdict: 'tooEarly', matured: 960, planned: null, daysLeft: null, window: { value: 1, unit: 'hour' } })).toBe('Too early to tell. 960 installations with `annual_first` have been followed for 1 hour.');
    expect(say({ verdict: 'tooEarly', matured: 3799, daysLeft: 1 })).toMatch(/Come back in 1 day\.$/);
    expect(say({ verdict: 'tooEarly', matured: 3800, daysLeft: 9 })).toBe('Too early to tell. The planned number is reached and nothing shows. If there is no difference, half as many people again will usually say it.');
    // Nobody more is enrolled: what is left is to wait for the last of them.
    expect(say({ verdict: 'tooEarly', matured: 3900, daysLeft: 4, enrolling: false })).toBe('Too early to tell. 3,900 installations with `annual_first` have been followed for 7 days. Come back in 4 days.');
    expect(say({ verdict: 'tooEarly', matured: 960, daysLeft: 4, enrolling: false })).toBe('Too early to tell. 960 of 3,800 installations with `annual_first` have been followed for 7 days. Come back in 4 days.');
    expect(say({ verdict: 'couldNotTell' })).toBe('Could not tell. Nobody is followed any more, and the range still holds zero.');
  });

  it('do not read this result, with what was received and expected', () => {
    expect(say({ verdict: 'untrusted', unit: 'user' })).toBe('Do not read this result. `annual_first` received 4,120 people and `control` 4,890, and equal shares were expected.');
    expect(say({ verdict: 'untrusted', received: [{ key: 'control', units: 9100, weight: 9000 }, { key: 'annual_first', units: 900, weight: 1000 }] })).toBe(
      'Do not read this result. `annual_first` received 900 installations and `control` 9,100, and shares of 10% and 90% were expected.',
    );
    // The one that is short may be another.
    const three = [{ key: 'control', units: 1000, weight: 1 }, { key: 'annual_first', units: 1000, weight: 1 }, { key: 'plain', units: 800, weight: 1 }];
    expect(say({ verdict: 'untrusted', received: three })).toBe('Do not read this result. `annual_first` received 1,000 installations, `plain` 800 and `control` 1,000, and equal shares were expected.');
  });

  it('below the minimums gives counts and no verdict (EX-055)', () => {
    expect(say({ verdict: null, interval: null, matured: 40, daysLeft: 9 })).toBe('No verdict yet. 40 of 3,800 installations with `annual_first` have been followed for 7 days. Come back in 9 days.');
    expect(say({ verdict: null, interval: null, matured: 3900, daysLeft: null })).toBe('No verdict yet. 3,900 installations with `annual_first` have been followed for 7 days.');
    expect(say({ verdict: null, interval: null, matured: 40, over: true })).toBe('No verdict. 40 installations with `annual_first` were followed for 7 days, and there is too little to compare.');
  });

  it('a harmed guardrail is in the first sentence', () => {
    const harmed = [{ metric: crashFree }];
    expect(say({ harmed })).toMatch(/^Better, and it harms crash-free use\. With `annual_first`, between/);
    expect(say({ harmed, verdict: 'worse', interval: fewer })).toMatch(/^Worse, but it harms crash-free use\. With/);
    expect(say({ harmed, verdict: 'noDifference' })).toMatch(/^No difference that matters, but it harms crash-free use\. If/);
    expect(say({ harmed, verdict: 'tooEarly', matured: 1 })).toMatch(/^Too early to tell, but it harms crash-free use\. 1 of/);
    expect(say({ harmed, verdict: 'couldNotTell' })).toMatch(/^Could not tell, but it harms crash-free use\. Nobody/);
    expect(say({ harmed, verdict: null, matured: 200 })).toMatch(/^No verdict yet, but it harms crash-free use\. 200 of/);
    expect(say({ harmed: [...harmed, { metric: amount }, { metric: subscribed }] })).toMatch(/^Better, and it harms crash-free use, the `amount` of `purchase_completed` and `subscription_started`\./);
    // Nothing is read in data that is not to be read.
    expect(say({ harmed, verdict: 'untrusted' })).toBe(say({ verdict: 'untrusted' }));
  });

  it('under seven days of enrolment says so after the verdict (EX-043)', () => {
    expect(say({ underAWeek: true })).toBe(`${say({})} Less than a week of people.`);
    expect(say({ underAWeek: true, verdict: 'untrusted' })).toBe(say({ verdict: 'untrusted' }));
    expect(say({ underAWeek: true, verdict: null })).toBe(say({ verdict: null }));
  });

  it('never says significant, confident or winner', () => {
    for (const verdict of ['better', 'worse', 'noDifference', 'tooEarly', 'couldNotTell', 'untrusted', null] as const) {
      for (const metric of [subscribed, created, amount, crashFree]) {
        for (const matured of [10, 5000]) expect(say({ verdict, metric: { metric }, matured, harmed: [{ metric: crashFree }], underAWeek: true })).not.toMatch(/significan|confiden|winner|winning/i);
      }
    }
  });
});

describe('the mark of a decision (Experiments PRD EX-060)', () => {
  const mark = (decision: 'ship' | 'control' | 'none', ...verdicts: VerdictOrNone[]) => decisionMark(decision, decision === 'ship' ? 'v0' : null, verdicts.map((verdict, at) => ({ variant: `v${at}`, verdict })));
  type VerdictOrNone = ReturnType<typeof verdictOf>;
  it('says what went against the verdict, or came before one', () => {
    const [early, against, before, unread] = ['Decided while it was too early to tell.', 'Decided against the verdict.', 'Decided before there was a verdict.', 'Decided on a result that is not to be read.'];
    expect([mark('ship', 'better'), mark('control', 'worse'), mark('ship', 'noDifference'), mark('none', 'couldNotTell'), mark('none', 'untrusted')]).toEqual([null, null, null, null, null]);
    expect([mark('ship', 'tooEarly'), mark('ship', 'worse'), mark('control', 'better'), mark('none', 'better'), mark('ship', null), mark('control', 'untrusted')]).toEqual([early, against, against, against, before, unread]);
    // Of several, the one that is shipped; for control, any.
    expect([mark('ship', 'better', 'worse'), mark('control', 'worse', 'tooEarly'), mark('control', 'tooEarly', 'better')]).toEqual([null, early, against]);
  });
});

describe('the verdict (B.6)', () => {
  const of = (over: Partial<VerdictInput>) => verdictOf({ balance: 0.5, interval: { low: -0.005, high: 0.02 }, control: 0.05, smallest: 0.2, direction: 'up', maturing: true, ...over });

  it('balance first, then the minimums', () => {
    expect(of({ balance: 0.0009, interval: null })).toBe('untrusted');
    expect(of({ balance: 0.0009, interval: { low: 0.1, high: 0.2 } })).toBe('untrusted');
    expect(of({ balance: 0.001, interval: { low: 0.1, high: 0.2 } })).toBe('better');
    expect(of({ balance: null, interval: { low: 0.1, high: 0.2 } })).toBe('better');
    expect(of({ interval: null })).toBeNull();
    expect(of({ interval: null, maturing: false })).toBeNull();
  });

  it('then the range, in the direction wished for', () => {
    expect(of({ interval: { low: 0.001, high: 0.002 } })).toBe('better');
    expect(of({ interval: { low: -0.002, high: -0.001 } })).toBe('worse');
    expect(of({ direction: 'down', interval: { low: 0.001, high: 0.002 } })).toBe('worse');
    expect(of({ direction: 'down', interval: { low: -0.002, high: -0.001 } })).toBe('better');
    // A fifth of 5% is one point.
    expect(of({ interval: { low: -0.0099, high: 0.0099 } })).toBe('noDifference');
    expect(of({ interval: { low: -0.0099, high: 0.0099 }, maturing: false })).toBe('noDifference');
    expect(of({ interval: { low: -0.0101, high: 0.0099 } })).toBe('tooEarly');
    expect(of({ interval: { low: -0.0099, high: 0.0101 }, direction: 'down' })).toBe('tooEarly');
    expect(of({ interval: { low: -0.0101, high: 0.0099 }, maturing: false })).toBe('couldNotTell');
    // A range that touches zero holds it.
    expect(of({ interval: { low: 0, high: 0.02 } })).toBe('tooEarly');
  });

  it('a guardrail is harmed when its range is wholly on the wrong side (EX-054)', () => {
    expect(isHarmed({ low: -0.02, high: -0.01 }, 'up')).toBe(true);
    expect(isHarmed({ low: -0.02, high: 0.01 }, 'up')).toBe(false);
    expect(isHarmed({ low: 0.01, high: 0.02 }, 'down')).toBe(true);
    expect(isHarmed({ low: 0.01, high: 0.02 }, 'up')).toBe(false);
    expect(isHarmed(null, 'up')).toBe(false);
  });
});

describe('the plan in words (EX-030 to EX-032)', () => {
  const plan: PlanAnswer = {
    unit: 'installation', metric: { metric: subscribed }, change: 0.2, variants: [{ key: 'control', weight: 5000 }, { key: 'annual_first', weight: 5000 }], control: 'control',
    measured: { value: 0.05, variance: null, newUnitsByDay: [900, 380], from: 'variant' }, guess: false,
    chosen: { change: 0.2, total: 27_696, perVariant: [13_848, 13_848], days: 53 }, choices: [], longestDays: 80, sums: [], knownBefore: null, cautions: [],
  };
  const words = (over: Partial<PlanAnswer>) => planSentence({ ...plan, ...over });

  it('says the pace, the present value, the number and the days', () => {
    expect(words({})).toBe("At the last 28 days' pace, 640 installations a day would be enrolled, and 5% did `subscription_started`. You need 13,900 in each variant: about 53 days.");
    expect(words({ variants: [{ key: 'control', weight: 9000 }, { key: 'annual_first', weight: 1000 }], chosen: { ...plan.chosen!, perVariant: [73_984, 8221], days: 1 } })).toContain('You need 74,000 with `control` and 8,300 with `annual_first`: about 1 day.');
    expect(words({ metric: { metric: created }, measured: { ...plan.measured, value: 1.234 } })).toContain('and `project_created` happened 1.2 times for each.');
    expect(words({ metric: { metric: amount }, measured: { ...plan.measured, value: 4.5 } })).toContain('and the `amount` of `purchase_completed` was 4.5 for each.');
  });

  it('says when it cannot answer, and what could', () => {
    const could = 'The experiment cannot answer this question. A larger difference, a metric that more installations reach, fewer variants or a wider population could.';
    expect(words({ chosen: { ...plan.chosen!, days: 90 } })).not.toContain(could);
    expect(words({ chosen: { ...plan.chosen!, days: 91 } })).toBe(`At the last 28 days' pace, 640 installations a day would be enrolled, and 5% did \`subscription_started\`. You need 13,900 in each variant: about 91 days. ${could}`);
    expect(words({ chosen: { ...plan.chosen!, days: null } })).toContain(`You need 13,900 in each variant, which that pace never reaches. ${could}`);
  });

  it('says why there is no plan', () => {
    const none = (value: number, over: Partial<PlanAnswer> = {}) => words({ chosen: null, measured: { ...plan.measured, value }, ...over });
    expect(none(0.95)).toBe('No plan: 95% of installations already did `subscription_started`, so a fifth more is not possible. Choose a smaller difference.');
    expect(none(0.95, { unit: 'user', change: 0.1, metric: { metric: { kind: 'funnel', funnelId: 'afn_1', direction: 'up' }, funnelName: 'Onboarding' } })).toBe('No plan: 95% of people already finished `Onboarding`, so a tenth more is not possible. Choose a smaller difference.');
    expect(none(0.8, { change: 0.4, metric: { metric: crashFree } })).toContain('80% of installations already had no crash, so two fifths more is not possible.');
    expect(none(0.8, { change: 0.3 })).toContain('so 30% more is not possible.');
    const nothing = 'No plan: nothing measured so far says how many installations it would take.';
    // At nobody and at everybody a smaller difference changes nothing.
    for (const value of [0, 1]) expect(none(value)).toBe(nothing);
    expect(none(0, { unit: 'user' })).toBe('No plan: nothing measured so far says how many people it would take.');
    for (const metric of [created, amount]) expect(none(0.95, { metric: { metric } })).toBe(nothing);
  });

  it('says that so small a difference has no number', () => {
    const small = 'No plan: so small a difference would take more installations than there can be. Choose a larger one.';
    expect(words({ chosen: null, change: 1e-7 })).toBe(small);
    expect(words({ chosen: null, metric: { metric: amount }, measured: { ...plan.measured, value: 1e-9, variance: 50 } })).toBe(small);
  });

  it('marks a guess, and asks for the figures where nothing was measured', () => {
    expect(words({ guess: true, measured: { ...plan.measured, from: 'given' } })).toBe('By the figures you gave, 640 installations a day would be enrolled, and 5% did `subscription_started`. You need 13,900 in each variant: about 53 days. This plan is a guess.');
    expect(words({ chosen: null, measured: { value: null, variance: null, newUnitsByDay: [], from: 'everybody' } })).toBe('There is no past data to plan from. Give the present value and how many installations would be enrolled each day.');
  });
});

describe('the definition (section 9.1)', () => {
  const example = {
    name: 'Paywall copy', hypothesis: 'Putting the annual plan first brings more subscriptions.',
    source: { kind: 'split', configDatabase: 'cfg_0123456789ab', condition: 'cnd_9r3v8w2n6h5j' }, control: 'control', unit: 'installation',
    activation: { event: 'paywall_viewed' }, window: { value: 7, unit: 'day' }, filters: [],
    primary: { kind: 'did', event: 'subscription_started', filters: [], direction: 'up', smallest: 0.4 },
    secondary: [{ kind: 'sum', event: 'purchase_completed', param: 'amount', cap: 200, direction: 'up' }],
    guardrails: [{ kind: 'crashFree', direction: 'up' }], longestDays: 60,
  };
  const app = { kind: 'app', key: 'checkout', variants: [{ key: 'a', weight: 5000 }, { key: 'b', weight: 5000 }] };
  const refused = (over: object) => {
    const answer = experimentDefinitionSchema.safeParse({ ...example, ...over });
    return answer.success ? [] : answer.error.issues.map((issue) => issue.path.join('.'));
  };

  it('takes the example, and fills in the rest', () => {
    expect(experimentDefinitionSchema.parse(example)).toMatchObject({ ...example, newInstallations: false, secondary: [{ ...example.secondary[0], filters: [] }] });
    const { hypothesis: _h, window: _w, filters: _f, secondary: _s, guardrails: _g, activation: _a, longestDays: _l, ...least } = example;
    expect(experimentDefinitionSchema.parse(least)).toMatchObject({ hypothesis: '', window: { value: 7, unit: 'day' }, filters: [], newInstallations: false, secondary: [], guardrails: [] });
    expect(refused({ source: app, control: 'a' })).toEqual([]);
  });

  it('refuses, at its path, what sections 6.1 to 6.3 do not allow', () => {
    expect(refused({ name: ' ' })).toEqual(['name']);
    expect(refused({ hypothesis: 'x'.repeat(501) })).toEqual(['hypothesis']);
    expect(refused({ longestDays: 91 })).toEqual(['longestDays']);
    for (const window of [{ value: 29, unit: 'day' }, { value: 673, unit: 'hour' }]) expect(refused({ window })).toEqual(['window.value']);
    expect(refused({ window: { value: 0, unit: 'hour' } })).toEqual(['window.value']);
    expect(refused({ source: app })).toEqual(['control']);
    expect(refused({ source: { ...app, variants: [app.variants[0]] }, control: 'a' })).toEqual(['source.variants']);
    expect(refused({ source: { ...app, variants: [...app.variants, { key: 'a', weight: 1 }] }, control: 'a' })).toEqual(['source.variants.2.key']);
    expect(refused({ source: { ...app, variants: [app.variants[0], { key: 'b', weight: 0 }] }, control: 'a' })).toEqual(['source.variants.1.weight']);
    for (const key of ['b`', 'b\n', 'b\u2028c', 'b\u2029c']) expect(refused({ source: { ...app, variants: [app.variants[0], { key, weight: 1 }] }, control: 'a' })).toEqual(['source.variants.1.key']);
    expect(refused({ source: { ...app, key: 'constructor' }, control: 'a' })).toEqual(['source.key']);
    for (const field of ['platform', 'platformVersion', 'appVersion', 'country', 'installAttribution']) expect(refused({ filters: [{ field, op: 'isSet' }] })).toEqual([]);
    for (const field of ['app', 'attribution', 'userId', 'locale']) expect(refused({ filters: [{ field, op: 'isSet' }] })).toEqual(['filters.0.field']);
    expect(refused({ unit: 'user', newInstallations: true })).toEqual(['newInstallations']);
    expect(refused({ unit: 'user', filters: [{ field: 'installAttribution', op: 'isSet' }] })).toEqual(['filters.0.field']);
    expect(refused({ primary: { ...example.primary, smallest: 0 } })).toEqual(['primary.smallest']);
    // Nothing goes down by all of it or more.
    for (const kind of [{ kind: 'did', event: 'e' }, { kind: 'count', event: 'e' }, { kind: 'sum', event: 'e', param: 'p' }, { kind: 'funnel', funnelId: 'afn_1' }, { kind: 'returned', fromDay: 2, toDay: 3 }]) {
      expect(refused({ primary: { ...kind, direction: 'down', smallest: 1 } })).toEqual(['primary.smallest']);
      expect(refused({ primary: { ...kind, direction: 'down', smallest: 0.99 } })).toEqual([]);
      expect(refused({ primary: { ...kind, direction: 'up', smallest: 1 } })).toEqual([]);
    }
    expect(refused({ guardrails: [{ kind: 'crashFree', direction: 'down' }] })).toEqual(['guardrails.0.direction']);
    const secondary = Array.from({ length: 6 }, (_, at) => ({ kind: 'count', event: `e${at}`, direction: 'up' }));
    expect(refused({ secondary })).toEqual(['secondary']);
  });

  it('lets Came back start on day 2, inside a window of two days or more', () => {
    const back = (fromDay: number, toDay: number, window = { value: 7, unit: 'day' }) => refused({ window, guardrails: [{ kind: 'returned', fromDay, toDay, direction: 'up' }] });
    expect(back(2, 7)).toEqual([]);
    expect(back(2, 2, { value: 48, unit: 'hour' })).toEqual([]);
    expect(back(1, 7)).toEqual(['guardrails.0.fromDay']);
    expect(back(5, 4)).toEqual(['guardrails.0.toDay']);
    expect(back(5, 8)).toEqual(['guardrails.0.toDay']);
    expect(back(2, 2, { value: 47, unit: 'hour' })).toEqual(['guardrails.0.toDay']);
  });

  it('measures a thing once', () => {
    expect(refused({ secondary: [{ kind: 'did', event: 'subscription_started', direction: 'down' }] })).toEqual(['secondary.0']);
    expect(refused({ secondary: [{ kind: 'did', event: 'subscription_started', direction: 'up', filters: [{ field: 'platform', op: 'is', values: ['ios'] }] }] })).toEqual([]);
  });
});

describe('the key of a metric', () => {
  it('is that of what it measures, and not of what is wished for', () => {
    expect(metricKey(subscribed)).toMatch(/^[0-9a-f]{12}$/);
    const primary = { ...subscribed, smallest: 0.4 };
    expect(metricKey(primary)).toBe(metricKey(subscribed));
    expect(metricKey({ ...subscribed, direction: 'down' })).toBe(metricKey(subscribed));
    expect(metricKey({ direction: 'up', filters: [], event: 'subscription_started', kind: 'did' })).toBe(metricKey(subscribed));
    expect(metricKey({ ...amount, cap: 200 })).not.toBe(metricKey(amount));
    expect(metricKey({ ...created, event: 'subscription_started' })).not.toBe(metricKey(subscribed));
  });

  it('is another once the steps of its funnel are others, and not for a label or a view', () => {
    const metric: ExperimentMetric = { kind: 'funnel', funnelId: 'afn_1', direction: 'up' };
    const funnel = { steps: [{ event: 'a', filters: [] }, { event: 'b', filters: [] }], mode: 'closed', window: { value: 7, unit: 'day' }, unit: 'installation', filters: [], defaultRange: { preset: 'last30Days' }, defaultView: { kind: 'steps' } } as const;
    const key = metricKey(metric, { ...funnel, steps: [...funnel.steps] } as never);
    expect(metricKey(metric, { ...funnel, steps: [{ ...funnel.steps[0], label: 'First' }, funnel.steps[1]], defaultRange: { preset: 'last7Days' } } as never)).toBe(key);
    expect(metricKey(metric, { ...funnel, steps: [funnel.steps[1], funnel.steps[0]] } as never)).not.toBe(key);
  });
});

describe('what a publication changes of a split (EX-041)', () => {
  const split: ConfigSplitCondition = {
    id: 'cnd_split', name: 'Paywall copy', kind: 'split', salt: 'abcdefgh12345678', experiment: 'paywall', unit: 'installation', rules: [],
    variants: [{ key: 'control', weight: 5000 }, { key: 'annual_first', weight: 5000 }],
  };
  const ios: ConfigRule = { attribute: 'platform', operator: 'in', value: ['ios'] };
  const match = (id: string, rules = [ios]) => ({ id, name: id, kind: 'match' as const, salt: '1234567812345678', rules });
  const title = (over: Partial<ConfigParameter> = {}): ConfigParameter => ({
    key: 'title', type: 'string', live: false, default: 'Plans', conditional: [{ condition: 'cnd_split', variant: 'annual_first', value: 'Pay yearly' }], ...over,
  });
  const other: ConfigParameter = { key: 'other', type: 'string', live: false, default: 'a', conditional: [{ condition: 'cnd_above', value: 'b' }] };
  const before: ConfigTemplate = { conditions: [match('cnd_above'), split, match('cnd_below')], parameters: [title(), other] };
  const change = (next: Partial<ConfigTemplate> | null, previous: ConfigTemplate | null = before) => splitChange(previous, next && { ...before, ...next }, 'cnd_split');
  const withSplit = (over: Partial<ConfigSplitCondition>) => change({ conditions: [before.conditions[0]!, { ...split, ...over }, before.conditions[2]!] });

  it('none: what does not touch it', () => {
    expect(change({})).toBe('none');
    expect(withSplit({ name: 'Another name' })).toBe('none');
    expect(change({ parameters: [other, title({ description: 'Shown on top', live: true })] })).toBe('none');
    expect(change({ parameters: [title(), { ...other, default: 'z', conditional: [] }] })).toBe('none');
    // Conditions that value none of its parameters.
    expect(change({ conditions: [split] })).toBe('none');
    expect(change({ conditions: [match('cnd_above', []), match('cnd_below'), split] })).toBe('none');
    // It was not there before, so nobody was drawn by it.
    expect(change({}, null)).toBe('none');
    expect(change({}, { conditions: [], parameters: [] })).toBe('none');
  });

  it('removed: the split, or the whole config', () => {
    expect(change(null)).toBe('removed');
    expect(change({ conditions: [] })).toBe('removed');
    expect(change({ conditions: [match('cnd_split')] })).toBe('removed');
  });

  it('draw: weights, variants, their order, the unit, the salt, the key', () => {
    const [control, annual] = split.variants as [{ key: string; weight: number }, { key: string; weight: number }];
    expect(withSplit({ variants: [{ ...control, weight: 6000 }, { ...annual, weight: 4000 }] })).toBe('draw');
    expect(withSplit({ variants: [annual, control] })).toBe('draw');
    expect(withSplit({ variants: [control, { ...annual, key: 'yearly' }] })).toBe('draw');
    expect(withSplit({ unit: 'user' })).toBe('draw');
    expect(withSplit({ salt: '8765432112345678' })).toBe('draw');
    expect(withSplit({ experiment: 'paywall-2' })).toBe('draw');
    // It ends the run, whatever else changed.
    expect(withSplit({ salt: '8765432112345678', rules: [ios] })).toBe('draw');
  });

  it('population: who is drawn', () => {
    expect(withSplit({ rules: [ios] })).toBe('population');
  });

  it('values: what a variant gives', () => {
    const conditional = (...more: ConfigParameter['conditional']) => change({ parameters: [title({ conditional: [...title().conditional, ...more] }), other] });
    expect(change({ parameters: [title({ conditional: [{ condition: 'cnd_split', variant: 'annual_first', value: 'Yearly' }] }), other] })).toBe('values');
    expect(conditional({ condition: 'cnd_split', variant: 'control', value: 'Plans' })).toBe('values');
    // Control falls through to the default, or to a condition below.
    expect(change({ parameters: [title({ default: 'Our plans' }), other] })).toBe('values');
    expect(conditional({ condition: 'cnd_below', value: 'Below' })).toBe('values');
    // One above takes its value from every variant.
    expect(conditional({ condition: 'cnd_above', value: 'Above' })).toBe('values');
    // A parameter more, or one less, or both the population and a value.
    expect(change({ parameters: [title(), { ...other, conditional: [{ condition: 'cnd_split', variant: 'annual_first', value: 'c' }] }] })).toBe('values');
    expect(change({ parameters: [other] })).toBe('values');
    expect(change({ parameters: [title({ default: 'Our plans' }), other], conditions: [match('cnd_above'), { ...split, rules: [ios] }, match('cnd_below')] })).toBe('values');
  });

  it('values: a condition that values one of its parameters and is another now, or changes sides', () => {
    const valued = (condition: string): ConfigTemplate => ({ ...before, parameters: [title({ conditional: [...title().conditional, { condition, value: 'x' }] })] });
    for (const id of ['cnd_above', 'cnd_below']) {
      const from = valued(id);
      const others = from.conditions.map((one) => (one.id === id ? match(id, []) : one));
      expect(splitChange(from, { ...from, conditions: others }, 'cnd_split')).toBe('values');
      expect(splitChange(from, { ...from, conditions: from.conditions.toReversed() }, 'cnd_split')).toBe('values');
      expect(splitChange(from, { ...from, conditions: from.conditions.map((one) => (one.id === id ? { ...one, name: 'Renamed' } : one)) }, 'cnd_split')).toBe('none');
    }
  });

  it('none: the default and what is below, where every variant has a value of its own', () => {
    const own = [{ condition: 'cnd_split', variant: 'control', value: 'A' }, { condition: 'cnd_split', variant: 'annual_first', value: 'B' }];
    const from = { ...before, parameters: [title({ conditional: own })] };
    expect(splitChange(from, { ...before, parameters: [title({ default: 'z', conditional: [{ condition: 'cnd_below', value: 'y' }, ...own.toReversed()] })] }, 'cnd_split')).toBe('none');
    expect(splitChange(from, { ...before, parameters: [title({ conditional: [{ condition: 'cnd_above', value: 'y' }, ...own] })] }, 'cnd_split')).toBe('values');
  });
});
