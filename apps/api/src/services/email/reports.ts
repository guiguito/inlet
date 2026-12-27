import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { emailRates, RATE_NAMES, type Rate, type RateName } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailLists, emailSendings, emailTemplates, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { FIGURE_COLUMNS, type Figure } from './counters.js';
import { readRange, type DayRange, type RangeInput } from './days.js';
import { MACHINE_RULES_VERSION } from './machines.js';

/**
 * Reports (EM-080, EM-081, EM-100 to EM-103), read from the counters and from nothing that retention deletes. One reader for every
 * kind of sending. What an issue or a campaign has beside is in `sending-reports.ts`.
 */

export const REPORT_KINDS = ['transactional', 'confirmation', 'issue', 'campaign', 'label'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const isOfSending = (kind: string): kind is 'issue' | 'campaign' => kind === 'issue' || kind === 'campaign';
/** In place of a template's ID: the transactional messages that had none. */
export const INLINE = 'inline';

type Counted = Record<Figure, number>;
export type ReportFigure = Figure | 'skipped';
const SHOWN = Object.keys(FIGURE_COLUMNS) as Figure[];
export const REPORT_FIGURES: readonly ReportFigure[] = [...SHOWN, 'skipped'];
const SKIPS = (Object.keys(FIGURE_COLUMNS) as Figure[]).filter((name) => name.startsWith('skipped'));

/** Clicks and opens are null where nobody counted them, or where they cannot be told apart (EM-101): zero would say that nobody clicked. */
const UNCOUNTED = { clicks: ['clicks', 'machineClicks'], opens: ['opens', 'machineOpens'] } as const;
/** Of the messages tracked one by one: known of each, so by wave and recipient domain as well (EM-615). */
const OF_PEOPLE = { clicks: 'trackedClicked', opens: 'trackedOpened' } as const;
export type ReportFigures = Record<ReportFigure, number | null>;
type Tracked = { clicks: boolean; opens: boolean };

export const NO_FIGURES = Object.fromEntries(Object.keys(FIGURE_COLUMNS).map((name) => [name, 0])) as Counted;

/** `people`: whether those tracked one by one are counted, where it is not the same. */
function shown(counted: Counted, tracked: Tracked, people = tracked): ReportFigures {
  const figures: ReportFigures = { ...(Object.fromEntries(SHOWN.map((name) => [name, counted[name]])) as Omit<ReportFigures, 'skipped'>), skipped: SKIPS.reduce((sum, name) => sum + counted[name], 0) };
  for (const what of ['clicks', 'opens'] as const) {
    if (!tracked[what]) for (const name of UNCOUNTED[what]) figures[name] = null;
    if (!people[what]) figures[OF_PEOPLE[what]] = null;
  }
  return figures;
}
/** What depends on something that was not counted. */
const RATE_OF: Partial<Record<RateName, keyof Tracked>> = { clicksPerDelivered: 'clicks', opensPerDelivered: 'opens' };
const RATE_OF_PEOPLE: Partial<Record<RateName, keyof Tracked>> = { click: 'clicks', open: 'opens' };
const applies = (name: RateName, tracked: Tracked, people: Tracked): boolean => (RATE_OF[name] === undefined || tracked[RATE_OF[name]]) && (RATE_OF_PEOPLE[name] === undefined || people[RATE_OF_PEOPLE[name]]);

export function ratesOf(counted: Counted, tracked: Tracked = { clicks: true, opens: true }, people = tracked): Record<RateName, Rate | null> {
  const rates = emailRates(counted);
  return Object.fromEntries(RATE_NAMES.map((name) => [name, applies(name, tracked, people) ? rates[name] : null])) as Record<RateName, Rate | null>;
}
/** The numbers alone, for the rows of a table, whose bases are those of the whole. */
const valuesOf = (counted: Counted, tracked: Tracked, people = tracked): Record<RateName, number | null> => {
  const rates = ratesOf(counted, tracked, people);
  return Object.fromEntries(RATE_NAMES.map((name) => [name, rates[name]?.value ?? null])) as Record<RateName, number | null>;
};

// --- Reading the counters ------------------------------------------------------

const SUMS = sql.join((Object.entries(FIGURE_COLUMNS) as [Figure, { name: string }][]).map(([name, column]) => sql`sum(c.${sql.identifier(column.name)})::float8 as ${sql.identifier(name)}`), sql`, `);

/** The figures of the counters `c` that `where` selects, summed for each value of what `by` names. One dimension a query: two are the same messages twice. */
export async function sumCounters<By extends string = never>(db: Db, where: SQL, by: Record<By, SQL> = {} as Record<By, SQL>): Promise<(Record<By, string> & Counted)[]> {
  const groups = Object.entries<SQL>(by);
  const rows = await db.execute<Record<By, string> & Counted>(sql`
    select ${sql.join([...groups.map(([name, value]) => sql`(${value})::text as ${sql.identifier(name)}`), SUMS], sql`, `)} from email_counters c where ${where}
    ${groups.length > 0 ? sql`group by ${sql.raw(groups.map((_, at) => at + 1).join(', '))}` : sql``}`);
  // Without a group there is one row, of nulls when nothing matches.
  return rows.rows.map((row) => ({ ...row, ...Object.fromEntries(Object.keys(NO_FIGURES).map((name) => [name, row[name as Figure] ?? 0])) })) as (Record<By, string> & Counted)[];
}
/** Whatever an issue or a campaign did, over its whole life, through the test connection too. */
export async function countsOf(db: Db, { id, emailDatabaseId }: { id: string; emailDatabaseId: string }): Promise<Counted & { skipped: number }> {
  const [whole] = await sumCounters(db, sql`c.email_database_id = ${emailDatabaseId} and c.sending_id = ${id} and c.dimension = 'total'`);
  return { ...whole!, skipped: SKIPS.reduce((sum, name) => sum + whole![name], 0) };
}
export const within = (databaseId: string, dimension: string, { from, to }: DayRange): SQL => sql`c.email_database_id = ${databaseId} and c.dimension = ${dimension} and c.day between ${from} and ${to}`;

/** What a report is about, as a condition over the counters. */
function scopeOf(database: EmailDatabaseRow, kind: ReportKind, id: string): SQL {
  if (kind === 'label') return sql`c.email_database_id = ${database.id} and c.dimension = 'label' and c.value = ${id}`;
  return sql`c.email_database_id = ${database.id} and c.sending_id = ${kind === 'transactional' && id === INLINE ? '' : id} and c.sending_kind = ${kind}::inlet_email_sending_kind`;
}

/** Those that are gone are missing. */
export async function namesOf(db: Db, databaseId: string, kind: ReportKind, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0 || kind === 'label') return new Map();
  if (isOfSending(kind)) return new Map((await db.select({ id: emailSendings.id, name: emailSendings.name }).from(emailSendings).where(and(eq(emailSendings.emailDatabaseId, databaseId), eq(emailSendings.kind, kind), inArray(emailSendings.id, [...ids])))).map(({ id, name }) => [id, name]));
  const table = kind === 'transactional' ? emailTemplates : emailLists;
  const rows = await db.select({ id: table.id, name: table.name }).from(table).where(and(eq(table.emailDatabaseId, databaseId), inArray(table.id, [...ids])));
  return new Map(rows.map(({ id, name }) => [id, name]));
}

const NOT_TRACKED: Tracked = { clicks: false, opens: false };

/** EM-250, EM-100: of these sendings, or of all, those whose clicks and opens are counted at all, as their content versions say, `individual` being no stricter than the email database. */
export async function trackedIn(db: Db, database: EmailDatabaseRow, sendings: readonly string[] | 'all'): Promise<Map<string, Tracked>> {
  if (sendings.length === 0) return new Map();
  const on = (column: string, mode: string) => sql`coalesce(bool_or(${sql.identifier(column)} = 'total' or (${sql.identifier(column)} = 'individual' and ${mode !== 'off'})), false)`;
  const rows = await db.execute<Tracked & { sending: string }>(sql`
    select coalesce(sending_id, '') as sending, ${on('track_clicks', database.trackClicks)} as clicks, ${on('track_opens', database.trackOpens)} as opens
    from email_content_versions where email_database_id = ${database.id} ${sendings === 'all' ? sql`and sending_kind not in ('test', 'diagnostic')` : sql`and sending_id = any(${sql.param([...sendings])}::text[])`} group by 1`);
  return new Map(rows.rows.map(({ sending, clicks, opens }) => [sending, { clicks, opens }]));
}
/** A figure that is there was counted, whatever is tracked now. */
export const trackedOf = (counted: Counted, versions: Iterable<Tracked>): Tracked => {
  const all = [...versions];
  return { clicks: counted.clicks + counted.machineClicks > 0 || all.some(({ clicks }) => clicks), opens: counted.opens + counted.machineOpens > 0 || all.some(({ opens }) => opens) };
};

// --- One report ----------------------------------------------------------------

type Row = { value: string; name: string | null; figures: ReportFigures; rates: Record<RateName, number | null> };
export type EmailReport = Awaited<ReturnType<typeof readReport>>;

const anything = (row: Counted): boolean => (Object.keys(NO_FIGURES) as Figure[]).some((name) => row[name] !== 0);
const byMessages = (a: { recipients: number }, b: { recipients: number }) => b.recipients - a.recipients;
const LINKS_MOST = 200;

/** `test`: the messages that went through a test connection, which are never among the others (EM-202). */
export async function readReport(ctx: AppContext, database: EmailDatabaseRow, kind: ReportKind, id: string, input: RangeInput & { test?: boolean | undefined }) {
  const { db } = ctx;
  const test = input.test ?? false;
  const scope = scopeOf(database, kind, id);
  // Of the whole alone: a sending of a year has a hundred times as many rows for its domains.
  const inWhole = kind === 'label' ? scope : sql`${scope} and c.dimension = 'total'`;
  const [[first], names] = await Promise.all([
    db.execute<{ day: string | null }>(sql`select min(c.day)::text as day from email_counters c where ${inWhole}`).then(({ rows }) => rows),
    namesOf(db, database.id, kind, [id]),
  ]);
  const name = names.get(id) ?? null;
  // The report of an issue or a campaign goes with it, and its messages stay in the figures of the days they left.
  if (isOfSending(kind) && name === null) throw apiError('not_found', `There is no ${kind} with that ID.`);
  if (!first?.day && name === null && !(kind === 'transactional' && id === INLINE)) throw apiError('not_found', kind === 'label' ? 'No message was counted under that label. The first 200 labels of an email database are counted by name, and the others together.' : `There is no ${kind === 'transactional' ? 'template' : 'list'} with that ID, and no message was sent for it.`);
  // Of an issue or a campaign, its whole life when nobody asks for less.
  const life = isOfSending(kind) && input.from === undefined && input.to === undefined && input.preset === undefined;
  const range = readRange(life ? { preset: 'all' } : input, database, ctx.now(), first?.day ?? null);
  const inRange = sql`${scope} and c.day between ${range.from} and ${range.to}`;
  const side = sql`${inRange} and c.on_test_connection = ${test}`;
  const total = kind === 'label' ? side : sql`${side} and c.dimension = 'total'`;

  const [[whole], days, dimensions, waves, variants, sendings, others] = await Promise.all([
    sumCounters(db, total),
    sumCounters(db, total, { day: sql`c.day` }),
    kind === 'label' ? [] : sumCounters(db, sql`${side} and c.dimension in ('language', 'domain', 'label')`, { dimension: sql`c.dimension`, value: sql`c.value` }),
    sumCounters(db, sql`${total} and c.wave > 0`, { wave: sql`c.wave` }),
    sumCounters(db, sql`${total} and c.variant <> ''`, { variant: sql`c.variant` }),
    kind === 'label' ? sumCounters(db, total, { sending: sql`c.sending_id` }) : [],
    db.execute<{ n: number }>(sql`select coalesce(sum(c.recipients), 0)::float8 as n from email_counters c where ${inRange} and c.on_test_connection = ${!test}${kind === 'label' ? sql`` : sql` and c.dimension = 'total'`}`),
  ]);
  const about = kind === 'label' ? sendings.map((one) => one.sending).filter((one) => one !== '') : id === INLINE ? [] : [id];
  const [counted, templates, links] = await Promise.all([trackedIn(db, database, about), kind === 'label' ? namesOf(db, database.id, 'transactional', about) : new Map<string, string>(), kind === 'label' || id === INLINE ? null : readLinks(db, database, kind, id, range, test)]);
  const tracked = trackedOf(whole!, counted.values());
  // Counted for a sending as a whole, its variants, languages and links, and for nothing else.
  const apart = NOT_TRACKED;
  const rows = <T extends Counted>(from: readonly T[], value: (row: T) => string, called: (value: string) => string | null, clicks: Tracked): Row[] =>
    from.filter(anything).sort(byMessages).map((row) => ({ value: value(row), name: called(value(row)), figures: shown(row, clicks, tracked), rates: valuesOf(row, clicks, tracked) }));
  const of = (dimension: string) => dimensions.filter((row) => row.dimension === dimension);

  const notes = [
    ...(tracked.clicks || tracked.opens ? [] : ['Clicks and opens are not counted for these messages.']),
    ...(tracked.clicks || tracked.opens ? [kind === 'label' ? 'Clicks and opens are counted for a template and not for a label.' : 'Clicks and opens counted in total cannot be told apart by recipient domain, label or wave.'] : []),
    ...(whole!.machineClicks + whole!.machineOpens > 0 ? ['Clicks and opens by scanners and mail proxies are apart, and in no rate. A machine that behaves as a person is counted as one, and Apple’s and Google’s proxies hide whether a person opened a message.'] : []),
  ];
  const own: Tracked = kind === 'label' ? apart : tracked;
  return {
    kind, id, name, range: { ...range, timezone: database.timezone }, testConnection: test,
    /** Of the same range, on the other side: those of the test connection, or, reading those, the real ones. */
    messagesOnTheOtherSide: others.rows[0]!.n,
    figures: shown(whole!, own), rates: ratesOf(whole!, own), machineRules: MACHINE_RULES_VERSION, notes,
    // Not one whose only figure was corrected away.
    days: days.filter(anything).sort((a, b) => (a.day < b.day ? -1 : 1)).map((row) => ({ day: row.day, figures: shown(row, own) })),
    languages: kind === 'label' ? null : rows(of('language'), (row) => row.value, () => null, tracked),
    recipientDomains: kind === 'label' ? null : rows(of('domain'), (row) => row.value, () => null, apart),
    labels: kind === 'label' ? null : rows(of('label'), (row) => row.value, () => null, apart),
    links,
    templates: kind === 'label' ? rows(sendings, (row) => row.sending || INLINE, (value) => templates.get(value) ?? null, apart) : null,
    waves: waves.length === 0 ? null : rows(waves, (row) => row.wave, () => null, apart),
    variants: variants.length === 0 ? null : rows(variants, (row) => row.variant, () => null, tracked),
  };
}

/** By address, whatever the version, the language or the place: a template published ten times has ten links for one. */
async function readLinks(db: Db, database: EmailDatabaseRow, kind: ReportKind, sending: string, range: DayRange, test: boolean): Promise<{ url: string; tracked: boolean; clicks: number | null; machineClicks: number | null }[]> {
  const found = await db.execute<{ url: string; tracked: boolean; clicks: number; machine: number }>(sql`
    select l.url, bool_or(l.tracked) as tracked, coalesce(sum(n.clicks), 0)::float8 as clicks, coalesce(sum(n.machine), 0)::float8 as machine
    from email_content_versions v join email_links l on l.content_version_id = v.id and l.position >= 0
      left join (select c.value, sum(c.clicks) as clicks, sum(c.machine_clicks) as machine from email_counters c
        where ${within(database.id, 'link', range)} and c.sending_id = ${sending} and c.on_test_connection = ${test} group by c.value) n on n.value = l.id
    where v.email_database_id = ${database.id} and v.sending_id = ${sending} and v.sending_kind = ${kind}::inlet_email_sending_kind
    group by l.url order by sum(n.clicks) desc nulls last, min(l.position), l.url limit ${LINKS_MOST}`);
  // One that is not rewritten may have been in an earlier version.
  return found.rows.map(({ url, tracked, clicks, machine }) => (tracked || clicks + machine > 0 ? { url, tracked: true, clicks, machineClicks: machine } : { url, tracked: false, clicks: null, machineClicks: null }));
}

// --- All of a kind (EM-081) --------------------------------------------------------

const LISTED_MOST = 200;

/** One row of a table of sendings. */
export async function tableRow(db: Db, database: EmailDatabaseRow, id: string, counted: Counted) {
  const tracked = trackedOf(counted, (await trackedIn(db, database, [id])).values());
  return { figures: shown(counted, tracked), rates: valuesOf(counted, tracked) };
}

/** Every template, list, issue, campaign or label with messages in the range, the most used first. */
export async function listReports(ctx: AppContext, database: EmailDatabaseRow, kind: ReportKind, input: RangeInput & { test?: boolean | undefined }) {
  const { db } = ctx;
  const [first] = input.preset === 'all' ? (await db.execute<{ day: string | null }>(sql`select min(c.day)::text as day from email_counters c where c.email_database_id = ${database.id} and c.dimension = 'total'`)).rows : [];
  const range = readRange(input, database, ctx.now(), first?.day ?? null);
  const side = sql`c.on_test_connection = ${input.test ?? false}`;
  const found = kind === 'label'
    ? await sumCounters(db, sql`${within(database.id, 'label', range)} and ${side}`, { id: sql`c.value` })
    : await sumCounters(db, sql`${within(database.id, 'total', range)} and ${side} and c.sending_kind = ${kind}::inlet_email_sending_kind`, { id: sql`coalesce(nullif(c.sending_id, ''), ${INLINE})` });
  const counted = found.filter(anything).sort(byMessages);
  const names = await namesOf(db, database.id, kind, counted.map(({ id }) => id));
  // EM-605: deleted with its report.
  const all = isOfSending(kind) ? counted.filter(({ id }) => names.has(id)) : counted;
  const listed = all.slice(0, LISTED_MOST);
  const ids = listed.map(({ id }) => id);
  const versions = await (kind === 'label' ? new Map<string, Tracked>() : trackedIn(db, database, ids));
  return {
    kind, range: { ...range, timezone: database.timezone }, testConnection: input.test ?? false, total: all.length,
    reports: listed.map((row) => {
      const version = versions.get(row.id);
      const tracked = kind === 'label' ? NOT_TRACKED : trackedOf(row, version ? [version] : []);
      return { id: row.id, name: names.get(row.id) ?? null, figures: shown(row, tracked), rates: valuesOf(row, tracked) };
    }),
  };
}

// --- As a table (EM-143) --------------------------------------------------------------

export type ReportLine = { by: string; value: string; name: string | null } & Partial<ReportFigures>;

/** A line for the whole, and one for each day, language, link and so on: what a file holds. */
export function reportLines(report: EmailReport): ReportLine[] {
  const of = (by: string, from: readonly Row[] | null): ReportLine[] => (from ?? []).map(({ value, name, figures }) => ({ by, value, name, ...figures }));
  return [
    { by: 'total', value: '', name: report.name, ...report.figures },
    ...report.days.map(({ day, figures }): ReportLine => ({ by: 'day', value: day, name: null, ...figures })),
    ...of('language', report.languages), ...of('recipient_domain', report.recipientDomains), ...of('label', report.labels), ...of('template', report.templates), ...of('wave', report.waves), ...of('variant', report.variants),
    ...(report.links ?? []).map(({ url, clicks, machineClicks }): ReportLine => ({ by: 'link', value: url, name: null, clicks, machineClicks })),
  ];
}
