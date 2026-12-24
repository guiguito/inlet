import { and, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { emailCounters, type EmailMessageRow } from '../../db/schema.js';
import { Lru } from '../../lib/lru.js';

/**
 * The counters behind every report (hub 9.1, EM-101 to EM-103). What a message counts for is a
 * function of its row, `figuresOf`, and a change of the row adds the difference. So the counters
 * equal the messages whatever the order, the repeats and the delays of what changed them, and no
 * caller adds or subtracts anything itself.
 */

const { emailDatabaseId, sendingId, dimension, value, day, step, wave, variant, stream, sendingKind, onTestConnection, ...figureColumns } = getTableColumns(emailCounters);
const KEY = { emailDatabaseId, sendingId, dimension, value, day, step, wave, variant, stream, sendingKind, onTestConnection };
export type Figure = keyof typeof figureColumns;
type Dimension = (typeof emailCounters.$inferSelect)['dimension'];

/** The columns of a message its counters are read from. */
export type Counted = Pick<
  EmailMessageRow,
  | 'id' | 'emailDatabaseId' | 'sendingId' | 'sendingKind' | 'step' | 'wave' | 'variant' | 'stream' | 'onTestConnection' | 'language' | 'recipientDomain' | 'senderDomain' | 'labels'
  | 'state' | 'stateReason' | 'stateAt' | 'createdAt' | 'acceptedAt' | 'deliveredAt' | 'bouncedAt' | 'bounceClass' | 'complainedAt' | 'firstOpenedAt' | 'firstClickedAt' | 'unsubscribedAt' | 'goalReachedAt' | 'trackedIndividually'
>;

/** `state_reason` of a message the provider's own list refused (EM-230), which stays out of the bounce rate. */
export const REFUSED_BY_LIST = 'provider_list';

const SKIPPED: Record<string, Figure> = {
  suppressed: 'skippedSuppressed',
  not_subscribed: 'skippedNotSubscribed',
  marketing_paused: 'skippedMarketingPaused',
  frequency_cap: 'skippedFrequencyCap',
  held_out: 'skippedHeldOut',
  contact_deleted: 'skippedContactDeleted',
};

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/**
 * What one message counts for, each on the day (UTC) it happened. Every outcome it had counts
 * (EM-101): a late bounce or a complaint takes nothing from `delivered`. `failed` and `unknown` are
 * where it stands now, so a message sent again or settled by an event leaves them. `attempted` is
 * every message that was accepted, failed or is unknown: the basis of those two rates.
 */
export function figuresOf(message: Counted): { figure: Figure; day: string }[] {
  const { state } = message;
  const found: { figure: Figure; day: string }[] = [];
  const count = (figure: Figure, at: Date | null) => {
    if (at) found.push({ figure, day: dayOf(at) });
  };
  const now = (figure: Figure, holds: boolean) => count(figure, holds ? message.stateAt : null);
  count('recipients', message.createdAt);
  count('attempted', message.acceptedAt ?? (state === 'failed' || state === 'unknown' ? message.stateAt : null));
  count('accepted', message.acceptedAt);
  count('delivered', message.deliveredAt);
  count(message.stateReason === REFUSED_BY_LIST ? 'bouncedSuppressed' : message.bounceClass === 'hard' ? 'bouncedHard' : 'bouncedSoft', message.bouncedAt);
  count('complained', message.complainedAt);
  count('unsubscribed', message.unsubscribedAt);
  count('goalReached', message.goalReachedAt);
  if (message.trackedIndividually) {
    count('trackedDelivered', message.deliveredAt);
    count('trackedOpened', message.firstOpenedAt);
    count('trackedClicked', message.firstClickedAt);
  }
  now('failed', state === 'failed');
  now('unknown', state === 'unknown');
  now('canceled', state === 'canceled');
  if (state === 'skipped') now(SKIPPED[message.stateReason ?? ''] ?? 'skippedSuppressed', true);
  return found;
}

// --- Bounding what is told apart --------------------------------------------

/**
 * EM-100 asks for figures by recipient domain, and people have tens of thousands of domains. The large
 * mailbox providers are always told apart, then the first 100 other domains of each sending; the rest
 * count together under an empty value. So a sending adds at most 117 rows a day for its domains, where
 * one for each domain would outgrow the messages. Labels are bounded the same way, since a label can be
 * an order number, but for the whole email database: a report by label (EM-081) adds up its templates, so
 * a label is told apart in all of them or in none. A name keeps its row for good: what was counted under
 * it goes on being so.
 */
const MAILBOX_PROVIDERS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'aol.com', 'icloud.com', 'me.com', 'proton.me', 'gmx.de', 'web.de', 'orange.fr', 'free.fr', 'qq.com',
]);
const NAMED_VALUES_MAX = { domain: 100, label: 200 } as const;

/**
 * ponytail: the names in use are read once for each sending and kept in memory, so a second instance
 * could pass the bound by as many names as it met first.
 */
const names = new Lru<string, Set<string>>(2_000);

async function named(tx: Db, databaseId: string, sending: string, which: 'domain' | 'label', wanted: string): Promise<string> {
  if (which === 'domain' && MAILBOX_PROVIDERS.has(wanted)) return wanted;
  const key = which === 'label' ? `${databaseId} label` : `${databaseId} ${sending} domain`;
  let known = names.get(key);
  if (!known) {
    const rows = await tx.selectDistinct({ value: emailCounters.value }).from(emailCounters).where(and(eq(emailCounters.emailDatabaseId, databaseId), which === 'label' ? undefined : eq(emailCounters.sendingId, sending), eq(emailCounters.dimension, which)));
    known = names.get(key) ?? new Set(rows.map((row) => row.value).filter((one) => one !== '' && !(which === 'domain' && MAILBOX_PROVIDERS.has(one))));
    names.set(key, known);
  }
  if (!known.has(wanted)) {
    if (known.size >= NAMED_VALUES_MAX[which]) return '';
    known.add(wanted);
  }
  return wanted;
}

// --- Writing ----------------------------------------------------------------

type Row = Record<string, string | number | boolean>;

/**
 * Moves the counters by what changed: `before` null for a message that is new, `after` null for one
 * that no longer counts. Call it last in a transaction: other senders wait for these rows. Tests and
 * diagnostics count nowhere (EM-442), and the test connection counts apart (EM-202).
 */
export async function moveCounters(tx: Db, changes: readonly { before: Counted | null; after: Counted | null }[]): Promise<void> {
  const rows = new Map<string, { key: Row; figures: Map<Figure, number> }>();
  const add = async (message: Counted, sign: 1 | -1, moved: readonly { figure: Figure; day: string }[]) => {
    const sending = message.sendingId ?? '';
    const dimensions: [Dimension, string][] = [
      ['total', ''],
      ['language', message.language ?? ''],
      ['domain', await named(tx, message.emailDatabaseId, sending, 'domain', message.recipientDomain)],
      ['sender_domain', message.senderDomain],
    ];
    const labels = new Set<string>();
    for (const label of message.labels) labels.add(await named(tx, message.emailDatabaseId, sending, 'label', label));
    for (const label of labels) dimensions.push(['label', label]);
    for (const { figure, day: on } of moved) {
      for (const [dimensionName, dimensionValue] of dimensions) {
        const key: Row = {
          email_database_id: message.emailDatabaseId, sending_id: sending, dimension: dimensionName, value: dimensionValue, day: on, step: message.step ?? '',
          wave: message.wave ?? 0, variant: message.variant ?? '', stream: message.stream, sending_kind: message.sendingKind, on_test_connection: message.onTestConnection,
        };
        const id = JSON.stringify(Object.values(key));
        const row = rows.get(id) ?? { key, figures: new Map<Figure, number>() };
        row.figures.set(figure, (row.figures.get(figure) ?? 0) + sign);
        rows.set(id, row);
      }
    }
  };

  const same = (a: Counted, b: Counted) => a.onTestConnection === b.onTestConnection && a.recipientDomain === b.recipientDomain && a.language === b.language;
  for (const { before, after } of changes) {
    const one = (after ?? before)!;
    if (one.sendingKind === 'test' || one.sendingKind === 'diagnostic') continue;
    let [gone, come] = [before ? figuresOf(before) : [], after ? figuresOf(after) : []];
    if (before && after && same(before, after)) {
      const has = (list: typeof gone, entry: (typeof gone)[number]) => list.some((other) => other.figure === entry.figure && other.day === entry.day);
      [gone, come] = [gone.filter((entry) => !has(come, entry)), come.filter((entry) => !has(gone, entry))];
    }
    if (before && gone.length > 0) await add(before, -1, gone);
    if (after && come.length > 0) await add(after, 1, come);
  }

  const written = [...rows.values()].map(({ key, figures }) => ({ key, figures: [...figures].filter(([, n]) => n !== 0) })).filter(({ figures }) => figures.length > 0);
  if (written.length === 0) return;
  const used = [...new Set(written.flatMap(({ figures }) => figures.map(([figure]) => figure)))];
  const values = written.map(({ key, figures }) => ({ ...key, ...Object.fromEntries(figures.map(([figure, n]) => [figureColumns[figure].name, n])) }));
  const list = (columns: readonly string[], as: (name: string) => SQL) => sql.join(columns.map(as), sql`, `);
  const keys = Object.values(KEY).map((column) => column.name);
  const figures = used.map((figure) => figureColumns[figure].name);
  // In primary-key order, as PostgreSQL compares it, so that two transactions never wait for each other.
  await tx.execute(sql`
    insert into email_counters (${list([...keys, ...figures], (name) => sql`${sql.identifier(name)}`)})
    select ${list(keys, (name) => sql`n.${sql.identifier(name)}`)}, ${list(figures, (name) => sql`coalesce(n.${sql.identifier(name)}, 0)`)}
    from jsonb_populate_recordset(null::email_counters, ${JSON.stringify(values)}::jsonb) n
    order by ${list(keys, (name) => sql`n.${sql.identifier(name)}`)}
    on conflict on constraint email_counters_pk do update set ${list(figures, (name) => sql`${sql.identifier(name)} = email_counters.${sql.identifier(name)} + excluded.${sql.identifier(name)}`)}`);
}
