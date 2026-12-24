/**
 * What the figures of a sending mean: its rates (EM-101), the guard's verdict (EM-260), and the reputation
 * score (EM-270, Appendix B.1 of Email Delivery). Pure: the server, MCP and the interface read the same.
 */

/** Counts of messages, each counted once for every outcome it had; clicks and opens are counts of themselves. */
export type RateFigures = {
  attempted: number; accepted: number; delivered: number; bouncedHard: number; bouncedSoft: number; complained: number; unsubscribed: number; failed: number; unknown: number;
  clicks: number; opens: number; trackedDelivered: number; trackedClicked: number; trackedOpened: number;
};

export const RATE_NAMES = ['delivery', 'bounce', 'hardBounce', 'complaint', 'unsubscribe', 'failed', 'unknown', 'clicksPerDelivered', 'opensPerDelivered', 'click', 'open'] as const;
export type RateName = (typeof RATE_NAMES)[number];
/** `delivered_tracked_individually`: of the delivered messages, those whose readers agreed to it (EM-251). */
export const RATE_BASES = ['accepted', 'attempted', 'delivered', 'delivered_tracked_individually'] as const;
export type RateBasis = (typeof RATE_BASES)[number];
/**
 * `value` is `count` over `of`. Null when there is nothing to divide by, and when a share would pass the whole: an outcome counts on
 * the day it comes, so a short range may hold those of messages that left before it. `says` is the same in a sentence.
 */
export type Rate = { value: number | null; count: number; of: number; basis: RateBasis; says: string };

const RATES: Record<RateName, { count: (one: RateFigures) => number; basis: RateBasis; verb: string }> = {
  delivery: { count: (one) => one.delivered, basis: 'accepted', verb: 'were delivered' },
  bounce: { count: (one) => one.bouncedHard + one.bouncedSoft, basis: 'accepted', verb: 'bounced' },
  hardBounce: { count: (one) => one.bouncedHard, basis: 'accepted', verb: 'bounced for good' },
  complaint: { count: (one) => one.complained, basis: 'delivered', verb: 'were reported as spam' },
  unsubscribe: { count: (one) => one.unsubscribed, basis: 'delivered', verb: 'were unsubscribed from' },
  failed: { count: (one) => one.failed, basis: 'attempted', verb: 'failed' },
  unknown: { count: (one) => one.unknown, basis: 'attempted', verb: 'have an unknown outcome' },
  clicksPerDelivered: { count: (one) => one.clicks, basis: 'delivered', verb: 'clicks' },
  opensPerDelivered: { count: (one) => one.opens, basis: 'delivered', verb: 'opens' },
  click: { count: (one) => one.trackedClicked, basis: 'delivered_tracked_individually', verb: 'were clicked' },
  open: { count: (one) => one.trackedOpened, basis: 'delivered_tracked_individually', verb: 'were opened' },
};
const BASIS_WORDS: Record<RateBasis, string> = {
  accepted: 'accepted messages', attempted: 'attempted messages', delivered: 'delivered messages', delivered_tracked_individually: 'delivered messages whose readers accept individual tracking',
};
const whole = (n: number): string => n.toLocaleString('en-US');
/** Never `0%` of something, nor `100%` of less than all. */
export const percentText = (share: number): string => {
  if (share > 0 && share < 0.00005) return 'less than 0.01%';
  if (share < 1 && share >= 0.99995) return 'more than 99.99%';
  return `${(share * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
};
const agreeing = (count: number, verb: string): string => (count === 1 ? verb.replace(/^were /, 'was ').replace(/^have /, 'has ') : verb);

/** EM-101: every rate, defined here alone, with its basis. Machines are in none (EM-102): they are not among these figures. */
export function emailRates(figures: RateFigures): Record<RateName, Rate> {
  const basis: Record<RateBasis, number> = { accepted: figures.accepted, attempted: figures.attempted, delivered: figures.delivered, delivered_tracked_individually: figures.trackedDelivered };
  return Object.fromEntries(
    RATE_NAMES.map((name) => {
      const { count: read, basis: on, verb } = RATES[name];
      const [count, of] = [read(figures), basis[on]];
      const counted = name === 'clicksPerDelivered' || name === 'opensPerDelivered';
      const value = of > 0 && (counted || count <= of) ? count / of : null;
      const says = counted
        ? `${whole(count)} ${count === 1 ? verb.slice(0, -1) : verb} from ${whole(of)} delivered. ${name === 'clicksPerDelivered' ? 'Clicks' : 'Opens'} are counted, not people${figures.trackedDelivered === 0 ? ', because tracking is in total' : ''}.`
        : value !== null ? `${whole(count)} of ${whole(of)} ${BASIS_WORDS[on]} ${agreeing(count, verb)}: ${percentText(value)}.`
          : count === 0 ? `There are no ${BASIS_WORDS[on]} to judge by.`
            : `${whole(count)} ${agreeing(count, verb)}, and only ${whole(of)} ${of === 1 ? `${BASIS_WORDS[on].replace('messages', 'message')} is` : `${BASIS_WORDS[on]} are`} counted here, so there is no share to give. An outcome counts on the day it comes.`;
      return [name, { value, count, of, basis: on, says }];
    }),
  ) as Record<RateName, Rate>;
}

/** Whole numbers, so that a figure exactly at a limit is at it, whatever a division would round to. `percent` has six decimals at most. */
const atLeast = (count: number, of: number, percent: number): boolean => of > 0 && count * 1e8 >= Math.round(percent * 1e6) * of;
const above = (count: number, of: number, percent: number): boolean => of > 0 && count * 1e8 > Math.round(percent * 1e6) * of;

// --- The guard (EM-260, EM-261) ------------------------------------------------------

export const GUARD = {
  bounces: { minimum: 10, defaultPercent: 2, maxPercent: 5 },
  complaints: { minimum: 5, defaultPercent: 0.1, maxPercent: 0.3 },
  /** EM-261: over how many days a flow and the transactional stream are judged. */
  windowDays: 7,
} as const;
export const GUARD_MEASURES = ['bounces', 'complaints'] as const;
export type GuardMeasure = (typeof GUARD_MEASURES)[number];
export type GuardLimits = { bouncePercent: number; complaintPercent: number };
export type GuardFigures = Pick<RateFigures, 'accepted' | 'delivered' | 'bouncedHard' | 'complained'>;
export type GuardVerdict = Record<GuardMeasure, { crossed: boolean; count: number; of: number; minimum: number; limitPercent: number }>;

/**
 * EM-260: hard bounces are at least 10 and more than the limit of what was accepted, or complaints at least 5 and
 * more than theirs of what was delivered. Whoever asks says which messages: a sending's, those since it was resumed
 * (EM-263), or a stream's of seven days. The figures hold no refusal by a provider's list, no test and no failure of
 * configuration (EM-264).
 */
export function judgeGuard(figures: GuardFigures, limits: GuardLimits): GuardVerdict {
  const judge = (measure: GuardMeasure, count: number, of: number, limitPercent: number) => ({ crossed: count >= GUARD[measure].minimum && above(count, of, limitPercent), count, of, minimum: GUARD[measure].minimum, limitPercent });
  return { bounces: judge('bounces', figures.bouncedHard, figures.accepted, limits.bouncePercent), complaints: judge('complaints', figures.complained, figures.delivered, limits.complaintPercent) };
}

// --- The score (EM-270, B.1) ------------------------------------------------------------

export const REPUTATION = { days: 30, minimumMessages: 200, minimumComplaints: 3, minimumBounces: 5 } as const;
export type ReputationFigures = {
  /** Accepted an hour ago or more, of every stream. */
  accepted: number;
  delivered: number;
  bouncedHard: number;
  complained: number;
  /** Accepted an hour ago or more, neither delivered nor bounced. */
  undelivered: number;
  marketingDelivered: number;
  marketingUnsubscribed: number;
  /** What public DNS says of the domain. Null: nobody knows, and nothing is subtracted. */
  dns: { authenticated: boolean | null; dmarc: boolean | null };
};
export const REPUTATION_SIGNALS = ['complaints', 'hard_bounces', 'undelivered', 'unsubscribes', 'authentication', 'dmarc'] as const;
export type ReputationSignal = (typeof REPUTATION_SIGNALS)[number];
export const REPUTATION_LEVELS = ['healthy', 'watch', 'at_risk', 'critical'] as const;
export type ReputationLevel = (typeof REPUTATION_LEVELS)[number];
/** `penalty` 0: too few to lower the score, and enough for the level to be "watch" and not "healthy". */
export type ReputationCause = { signal: ReputationSignal; penalty: number; count: number | null; of: number | null; message: string; todo: string };
/** `score` and `level` null: "Not enough mail to judge". */
export type Reputation = { score: number | null; level: ReputationLevel | null; messages: number; causes: ReputationCause[] };

const TODO: Record<ReputationSignal, string> = {
  complaints: 'Write only to people who asked for it, say in each message why they receive it, and make leaving easy. Look first at the latest sending and at the last list you imported.',
  hard_bounces: 'Most of these addresses do not exist. Inlet no longer writes to them; find where they came from, often an old import or a form without a confirmation, and turn double opt-in on.',
  undelivered: 'Receivers put this mail off or refused it later, or its events do not arrive. Check the connection first. If events arrive, read in the log what the receivers answered; from a new domain, send less a day, with a warm-up plan.',
  unsubscribes: 'People leave faster than usual. Write less often, or to a segment that wants this subject.',
  authentication: 'Create or correct the SPF and DKIM records of the domain, as Domains and senders shows them, then check it again.',
  dmarc: 'Add a DMARC record. The page of the domain proposes one.',
};

/** B.1. Each signal counts once, at its worst step. */
export function scoreReputation(figures: ReputationFigures): Reputation {
  const { accepted, delivered, bouncedHard, complained, undelivered, marketingDelivered, marketingUnsubscribed, dns } = figures;
  const causes: ReputationCause[] = [];
  const rate = (signal: ReputationSignal, penalty: number, count: number, of: number, what: string) => {
    if (penalty > 0) causes.push({ signal, penalty, count, of, message: `${whole(count)} of ${whole(of)} ${what}: ${percentText(count / of)}.`, todo: TODO[signal] });
  };
  const complaints = complained < REPUTATION.minimumComplaints ? 0 : atLeast(complained, delivered, 0.3) ? 45 : atLeast(complained, delivered, 0.1) ? 22 : above(complained, delivered, 0.05) ? 6 : 0;
  rate('complaints', complaints, complained, delivered, 'delivered messages were reported as spam');
  const bounces = bouncedHard < REPUTATION.minimumBounces ? 0 : atLeast(bouncedHard, accepted, 5) ? 35 : atLeast(bouncedHard, accepted, 2) ? 16 : atLeast(bouncedHard, accepted, 1) ? 5 : 0;
  rate('hard_bounces', bounces, bouncedHard, accepted, 'accepted messages bounced for good');
  rate('undelivered', above(undelivered, accepted, 6) ? 20 : above(undelivered, accepted, 3) ? 8 : 0, undelivered, accepted, 'accepted messages were not reported delivered an hour later');
  rate('unsubscribes', atLeast(marketingUnsubscribed, marketingDelivered, 1.5) ? 15 : atLeast(marketingUnsubscribed, marketingDelivered, 0.5) ? 6 : 0, marketingUnsubscribed, marketingDelivered, 'delivered marketing messages were unsubscribed from');
  if (dns.authenticated === false) causes.push({ signal: 'authentication', penalty: 30, count: null, of: null, message: 'SPF or DKIM does not pass.', todo: TODO.authentication });
  if (dns.dmarc === false) causes.push({ signal: 'dmarc', penalty: 10, count: null, of: null, message: 'There is no valid DMARC record.', todo: TODO.dmarc });
  if (accepted < REPUTATION.minimumMessages) return { score: null, level: null, messages: accepted, causes };

  const score = Math.max(0, causes.reduce((left, { penalty }) => left - penalty, 100));
  // Below the minimums a rate lowers no score, and yet 85 and above is healthy only while both are low.
  const few: [ReputationSignal, boolean, number, number, string][] = [
    ['complaints', complaints === 0 && atLeast(complained, delivered, 0.1), complained, delivered, `delivered messages ${complained === 1 ? 'was' : 'were'} reported as spam`],
    ['hard_bounces', bounces === 0 && atLeast(bouncedHard, accepted, 2), bouncedHard, accepted, 'accepted messages bounced for good'],
  ];
  for (const [signal, holds, count, of, what] of few) if (holds) causes.push({ signal, penalty: 0, count, of, message: `${whole(count)} of ${whole(of)} ${what}. That is too few to lower the score, and enough to watch.`, todo: TODO[signal] });
  const watched = causes.some(({ penalty }) => penalty === 0);
  return { score, level: score >= 85 && !watched ? 'healthy' : score >= 65 ? 'watch' : score >= 40 ? 'at_risk' : 'critical', messages: accepted, causes };
}

/** EM-271: what a sending did to the score. */
export type LedgerEffect = 'none' | 'watch' | 'harmful';
/** `harmful` from the rates at which the score itself leaves "healthy": 0.1% of complaints, 2% of hard bounces. */
export function ledgerEffect(figures: Omit<ReputationFigures, 'dns'>): LedgerEffect {
  const { causes } = scoreReputation({ ...figures, dns: { authenticated: null, dmarc: null } });
  return causes.some(({ signal, penalty }) => (signal === 'complaints' && penalty >= 22) || (signal === 'hard_bounces' && penalty >= 16)) ? 'harmful' : causes.length > 0 ? 'watch' : 'none';
}

/** EM-272. */
export const GMAIL_NOTICE = 'Gmail tells senders nothing about complaints, so they are missing here. Google Postmaster Tools shows the share of your messages that its users report, for a domain you verify there: keep it below 0.1%.';
export const GMAIL_POSTMASTER_URL = 'https://postmaster.google.com/';
