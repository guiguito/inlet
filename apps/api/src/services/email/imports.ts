import { and, asc, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailDatabases, emailImportProblems, emailImports, emailLists, emailOptOuts, emailSubscriptions, emailSuppressions, type EmailDatabaseRow, type EmailImportRow, type EmailListRow } from '../../db/schema.js';
import { apiError, ApiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { enqueuePurge } from '../purge.js';
import { recordEmailActivity } from './activity.js';
import { chooseTracking, type Proof } from './consent.js';
import { readAttributeKeys } from './contacts-read.js';
import { contactTransaction, lockAddress, renewStatistics } from './contacts-transaction.js';
import { writeContact } from './contacts.js';
import { lockEmailDatabase } from './databases.js';
import { detectSeparator, NotUtf8, readCsv, readUtf8, type CsvRecord, type Separator } from './import-csv.js';
import { LineRefused, planImport, proposeColumns, readContactLine, readSuppressionLine, type ImportCounts, type ImportPlan, type ImportStart, type LineProblem } from './import-map.js';
import { wouldBeWelcomed, type JoinRequest } from './list-welcome.js';
import { cleanFilename } from './media.js';
import { assertAsked, wouldBeAsked } from './sending-to-many.js';
import { leaveByLink, personLeaves, recordLeftEverything, subscribe, subscriptionChanged } from './subscriptions.js';
import { addressHash, optOutsOf, readAddress, readCursor, suppressAddress, writeCursor } from './suppressions.js';

/**
 * Imports of contacts and of suppressions (EM-017, EM-018, EM-056). A file is uploaded and read once
 * for its encoding, its quoting and its size; a person says what its columns are; a worker then writes
 * it line by line, each contact in a transaction that also moves the import's figures, so that a
 * restart, or a second worker, neither loses a line nor counts one twice.
 *
 * It sends nothing by itself, changes no address, and brings back nobody who left: `writeContact` and `subscribe`
 * refuse it, as in a batch (EM-024).
 */

export const IMPORT_MAX_BYTES = 50 * 1024 * 1024;
/** How long the file and the refusals stay after the end, or after the upload of one never started (EM-018). */
const KEPT_DAYS = 7;
const HEAD_CHARACTERS = 256 * 1024;
const HEAD_RECORDS = 1_000;
const PREVIEW_ROWS = 10;
/** What is shown of a cell. An address is shorter. */
const PREVIEW_CELL = 300;

export type ImportKind = EmailImportRow['kind'];

const notFound = () => apiError('not_found', 'That import does not exist.');

// --- Upload -----------------------------------------------------------------

async function* chained(first: string, rest: AsyncIterator<string>): AsyncGenerator<string> {
  yield first;
  for (let next = await rest.next(); !next.done; next = await rest.next()) yield next.value;
}

/** Reads a file to its end while `store` keeps it. What is wrong with its quoting is only reported: those lines will be refused. */
async function scan(source: AsyncIterable<Uint8Array>, wanted: Separator | undefined): Promise<{ separator: Separator; records: number; problems: { line: number; message: string }[] }> {
  const text = readUtf8(source)[Symbol.asyncIterator]();
  let head = '';
  let whole = false;
  while (head.length < HEAD_CHARACTERS) {
    const next = await text.next();
    if (next.done) {
      whole = true;
      break;
    }
    head += next.value;
  }
  const separator = wanted ?? (await detectSeparator(head, whole));
  let records = 0;
  const problems: { line: number; message: string }[] = [];
  for await (const record of readCsv(chained(head, text), separator)) {
    records += 1;
    if (records === 1 && record.error !== undefined) throw apiError('validation_failed', `The first line, which names the columns, cannot be read. ${record.error}`, [{ path: 'file', line: record.line, code: 'unreadable', message: record.error }]);
    if (record.error !== undefined && problems.length < 20) problems.push({ line: record.line, message: record.error });
  }
  return { separator, records, problems };
}

/** EM-017. In constant memory: the file goes to object storage as it is read. */
export async function uploadImport(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, file: { source: AsyncIterable<Uint8Array>; filename: string | null; kind: ImportKind; separator?: Separator | undefined }) {
  const id = newId('emailImport');
  const fileKey = `email/${database.id}/imports/${id}.csv`;
  const upload = ctx.storage.openPending(fileKey, 'text/csv');
  let bytes = 0;
  const stored = async function* () {
    for await (const chunk of file.source) {
      bytes += chunk.length;
      if (bytes > IMPORT_MAX_BYTES) throw apiError('file_too_large', 'An import holds at most 50 MB. Cut the file in several, each with its header.');
      await upload.write(chunk);
      yield chunk;
    }
  };
  let found: Awaited<ReturnType<typeof scan>>;
  try {
    found = await scan(stored(), file.separator);
    if (found.records === 0) throw apiError('validation_failed', 'This file is empty.', [{ path: 'file', code: 'empty', message: 'Send a file with at least one line.' }]);
    // Fifty megabytes of empty commas are millions of refusals, and hours in which no other file is read.
    const most = ctx.env.limits.emailContactsMax;
    if (found.records - 1 > most) throw apiError('email_limit_reached', `This file has ${found.records.toLocaleString('en-US')} lines, and an email database holds at most ${most.toLocaleString('en-US')} contacts here (INLET_EMAIL_CONTACTS_MAX). Cut it in several.`);
    await upload.finish();
  } catch (error) {
    await upload.abort().catch((failure: unknown) => ctx.log.warn({ err: failure }, 'an upload given up stays unfinished in object storage'));
    if (!(error instanceof NotUtf8)) throw error;
    const message = `This file is not in UTF-8: line ${error.line} holds a character that is not. Save it again as UTF-8, which Excel calls "CSV UTF-8 (Comma delimited)", and upload that one. Its accents would be lost otherwise.`;
    throw apiError('validation_failed', message, [{ path: 'file', line: error.line, code: 'encoding', message }]);
  }
  const { separator, records, problems } = found;
  const actor = actorOf(principal);
  await ctx.db.transaction(async (tx) => {
    // So that the deletion of the database finds the file, or this fails and the file expires.
    await lockEmailDatabase(tx, database.id);
    await tx.insert(emailImports).values({ id, emailDatabaseId: database.id, kind: file.kind, fileKey, filename: file.filename === null ? null : cleanFilename(file.filename), bytes, separator, records, actorUserId: actor.userId, actorCredentialId: actor.credentialId });
    await ctx.storage.markBound(fileKey);
  });
  return { ...(await readImport(ctx, database, id)), problems };
}

// --- Reading ----------------------------------------------------------------

async function importRow(db: Db, databaseId: string, importId: string): Promise<EmailImportRow> {
  const [row] = await db.select().from(emailImports).where(and(eq(emailImports.id, importId), eq(emailImports.emailDatabaseId, databaseId)));
  if (!row) throw notFound();
  return row;
}

/** The first records of the stored file, their cells cut: a thousand, or as many as 256 KB hold. The file is closed after them. */
async function headOf(ctx: AppContext, row: EmailImportRow): Promise<string[][]> {
  const object = row.fileKey === null ? null : await ctx.storage.get(row.fileKey);
  if (!object) throw apiError('not_found', 'The file of this import has been deleted, as every file is seven days after its import. Upload it again.');
  const rows: string[][] = [];
  let read = 0;
  try {
    for await (const { cells } of readCsv(readUtf8(object.stream), row.separator)) {
      if (cells) rows.push(cells.map((cell) => (cell.length > PREVIEW_CELL ? `${cell.slice(0, PREVIEW_CELL)}…` : cell)));
      read += cells?.reduce((sum, cell) => sum + cell.length, 0) ?? 0;
      if (rows.length >= HEAD_RECORDS || (read >= HEAD_CHARACTERS && rows.length > PREVIEW_ROWS)) break;
    }
  } finally {
    object.stream.destroy();
  }
  return rows;
}

async function fileOf(ctx: AppContext, database: EmailDatabaseRow, row: EmailImportRow) {
  const [header = [], ...rest] = await headOf(ctx, row);
  const lists = await listsOf(ctx.db, database.id);
  const attributes = await readAttributeKeys(ctx.db, database.id);
  return { lists, rows: [header, ...rest].slice(0, PREVIEW_ROWS + 1), columns: proposeColumns(row.kind, header, rest, { lists, attributes }) };
}

const listsOf = (db: Db, databaseId: string): Promise<EmailListRow[]> => db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, databaseId));

const present = ({ id, kind, state, filename, bytes, separator, records, mapping, listId, statedConsent, counts, error, createdAt, finishedAt, filesDeletedAt }: EmailImportRow) => ({
  id, kind, state, filename, bytes, separator, records, counts, listId, consent: statedConsent, tags: mapping?.tags ?? [], error, createdAt, finishedAt, filesDeletedAt,
  /** Of `records`, those dealt with. */
  processed: counts.created + counts.updated + counts.unchanged + counts.refused,
});

/** `preview` while it waits to be started: what its columns seem to be, and its first rows. */
export async function readImport(ctx: AppContext, database: EmailDatabaseRow, importId: string) {
  const row = await importRow(ctx.db, database.id, importId);
  if (row.state !== 'uploaded' || row.fileKey === null) return { ...present(row), preview: null };
  const { columns, rows } = await fileOf(ctx, database, row);
  return { ...present(row), preview: { columns, rows } };
}

/** Newest first. */
export async function listImports(ctx: AppContext, databaseId: string, page: { cursor?: string | undefined; limit: number }) {
  const after = readCursor(page.cursor, 2);
  const rows = await ctx.db
    .select({ row: emailImports, at: sql<string>`${emailImports.createdAt}::text` })
    .from(emailImports)
    .where(and(eq(emailImports.emailDatabaseId, databaseId), after && sql`(${emailImports.createdAt}, ${emailImports.id}) < (${after[0]}::timestamptz, ${after[1]})`))
    .orderBy(sql`${emailImports.createdAt} desc, ${emailImports.id} desc`)
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return { imports: shown.map(({ row }) => present(row)), nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.row.id) : null };
}

/** What was refused or left out, in the order of the file. */
export async function listImportProblems(ctx: AppContext, databaseId: string, importId: string, page: { after?: number | undefined; limit: number }) {
  await importRow(ctx.db, databaseId, importId);
  // Whole lines, a few problems each: the cursor is a line.
  const rows = await ctx.db
    .select({ line: emailImportProblems.line, refused: emailImportProblems.refused, column: emailImportProblems.columnName, code: emailImportProblems.code, message: emailImportProblems.message })
    .from(emailImportProblems)
    .where(sql`${emailImportProblems.importId} = ${importId} and ${emailImportProblems.line} in (
      select distinct line from email_import_problems where import_id = ${importId}${page.after === undefined ? sql`` : sql` and line > ${page.after}`} order by line limit ${page.limit + 1})`)
    .orderBy(asc(emailImportProblems.line), asc(emailImportProblems.position));
  const lines = [...new Set(rows.map(({ line }) => line))];
  const more = lines.length > page.limit;
  const last = more ? lines[page.limit - 1]! : null;
  return { problems: last === null ? rows : rows.filter(({ line }) => line <= last), nextCursor: last === null ? null : String(last) };
}

// --- Start ------------------------------------------------------------------

/** Checks what a person says of the file, and hands it to the worker. */
export async function startImport(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, importId: string, start: ImportStart) {
  const row = await importRow(ctx.db, database.id, importId);
  const alreadyStarted = () => apiError('sending_state_conflict', 'This import has been started already. Upload the file again to import it another time.');
  if (row.state !== 'uploaded') throw alreadyStarted();
  const file = await fileOf(ctx, database, row);
  if (start.header && file.rows[0]!.some((cell) => normalizeAddress(cell) !== null)) {
    // Read as a header, this person would be missing, and their address would name a column.
    throw apiError('validation_failed', 'The first line holds an address, so it is a contact and not the names of the columns. Send `header: false`, with `columns`.', [{ path: 'header', code: 'invalid', message: 'Send header: false.' }]);
  }
  const { plan, listId } = planImport(row.kind, start, file.columns, file.lists);
  if (plan.sendConfirmations || plan.sendWelcome) assertAsked(ctx, database, principal, plan, start.confirmRecipientCount, await countReceiving(ctx, database, row, plan, listId));
  const [started] = await ctx.db
    .update(emailImports)
    .set({ state: 'running', mapping: plan, listId, statedConsent: start.consent ?? null })
    .where(and(eq(emailImports.id, importId), eq(emailImports.state, 'uploaded')))
    .returning();
  if (!started) throw alreadyStarted();
  return { ...present(started), preview: null };
}

/**
 * EM-151: how many people an import would ask to confirm, or welcome, read from the whole file.
 * ponytail: it holds the addresses it has counted, a hundred megabytes for a million of them, while a person waits.
 */
async function countReceiving(ctx: AppContext, database: EmailDatabaseRow, row: EmailImportRow, plan: ImportPlan, listId: string | null): Promise<number> {
  const object = await ctx.storage.get(row.fileKey!);
  if (!object) throw notFound();
  const receiving = new Set<string>();
  const wouldReceive = plan.sendWelcome ? wouldBeWelcomed : wouldBeAsked;
  let waiting: JoinRequest[] = [];
  const look = async () => {
    for (const key of await wouldReceive(ctx.db, database, waiting)) receiving.add(key);
    waiting = [];
  };
  let names: string[] | null = null;
  const now = new Date(ctx.now());
  try {
    for await (const { cells } of readCsv(readUtf8(object.stream), row.separator)) {
      if (names === null) {
        names = (cells ?? []).map((name) => (plan.header ? name.trim() : ''));
        if (plan.header) continue;
      }
      if (!cells) continue;
      let line: ReturnType<typeof readContactLine>;
      try {
        line = readContactLine(plan, listId, null, names, cells, now);
      } catch (error) {
        // The import will refuse it and say why.
        if (error instanceof LineRefused || error instanceof ApiError) continue;
        throw error;
      }
      const key = normalizeAddress(line.input.address ?? '')?.key;
      // EM-041: a pause that the file brings stops a welcome, and not a confirmation.
      const paused = plan.sendWelcome === true && line.pausedUntil !== null && line.pausedUntil > now;
      if (key !== undefined && line.suppressions.length === 0 && !paused) waiting.push(...line.subscriptions.flatMap((one) => (one.state === 'subscribed' ? [{ key, listId: one.listId, agreed: true, alone: one.alone === true }] : [])));
      if (waiting.length >= 1_000) await look();
    }
    await look();
  } finally {
    object.stream.destroy();
  }
  return receiving.size;
}

// --- The worker -------------------------------------------------------------

const LEASE = sql`interval '60 seconds'`;
/** Attempts without a line of progress before an import is given up. */
const ATTEMPTS = 5;
/** Past this many contacts written, the planner's figures of their tables are renewed. */
const ANALYZE_FROM = 1_000;
const stalled = new Map<string, { line: number; attempts: number }>();

class TakenOver extends Error {}

type Run = { row: EmailImportRow; database: EmailDatabaseRow; lists: Map<string, EmailListRow>; names: string[]; proof: Proof };
type Written = { outcome: 'created' | 'updated' | 'unchanged'; leftAlone: boolean; left: LineProblem[] };

/**
 * The pass of the email worker: every import that was started, one after the other, from the line after
 * the last one written.
 * ponytail: one file at a time, one line at a time, 200 to 700 lines a second. Several would need the
 * progress kept by ranges of lines.
 */
export async function runImports(ctx: AppContext, stopping: () => boolean = () => false): Promise<void> {
  while (!stopping()) {
    const claimed = await ctx.db.execute<{ id: string }>(sql`
      update email_imports set lease_expires_at = now() + ${LEASE} where id = (
        select id from email_imports where state = 'running' and (lease_expires_at is null or lease_expires_at < now())
        order by created_at limit 1 for update skip locked)
      returning id`);
    const id = claimed.rows[0]?.id;
    if (id === undefined) return;
    try {
      await runImport(ctx, id, stopping);
    } catch (error) {
      if (error instanceof TakenOver) continue;
      const [row] = await ctx.db.select().from(emailImports).where(eq(emailImports.id, id));
      if (!row) continue;
      const before = stalled.get(id);
      const attempts = before && before.line === row.processedLines ? before.attempts + 1 : 1;
      stalled.set(id, { line: row.processedLines, attempts });
      ctx.log.error({ err: error, importId: id, line: row.processedLines, attempts }, 'an email import stopped');
      if (attempts >= ATTEMPTS) await finish(ctx, row, 'failed', `The import stopped after line ${row.processedLines} and could not go on. What was written before stays. Upload the file again: its first lines will read as unchanged.`);
      // The lease ends by itself, and the next attempt goes on from there.
      return;
    }
  }
}

async function runImport(ctx: AppContext, id: string, stopping: () => boolean): Promise<void> {
  const [found] = await ctx.db.select({ row: emailImports, database: emailDatabases }).from(emailImports).innerJoin(emailDatabases, eq(emailDatabases.id, emailImports.emailDatabaseId)).where(eq(emailImports.id, id));
  if (!found) return;
  const { row, database } = found;
  const object = row.fileKey === null ? null : await ctx.storage.get(row.fileKey);
  if (!object) return finish(ctx, row, 'failed', 'Its file is no longer in object storage. Upload it again.');
  const run: Run = {
    row,
    database,
    lists: new Map((await listsOf(ctx.db, database.id)).map((list) => [list.id, list])),
    names: [],
    proof: { source: 'import', importId: id, actor: { userId: row.actorUserId, credentialId: row.actorCredentialId }, placement: row.statedConsent },
  };
  try {
    let first = true;
    for await (const record of readCsv(readUtf8(object.stream), row.separator)) {
      if (first) {
        first = false;
        run.names = row.mapping!.header ? (record.cells ?? []).map((name) => name.trim()) : (record.cells ?? []).map(() => '');
        if (row.mapping!.header) continue;
      }
      if (record.line <= run.row.processedLines) continue;
      if (stopping()) {
        // The next process goes on at once.
        await ctx.db.update(emailImports).set({ leaseExpiresAt: null }).where(and(eq(emailImports.id, id), eq(emailImports.processedLines, run.row.processedLines)));
        return;
      }
      run.row = await writeRecord(ctx, run, record);
    }
  } finally {
    object.stream.destroy();
  }
  await finish(ctx, run.row, 'finished', null);
}

/** One line, its figures and its problems, in one transaction. A refused one has a transaction for its refusal. */
async function writeRecord(ctx: AppContext, run: Run, record: CsvRecord): Promise<EmailImportRow> {
  const refused = (problem: LineProblem) => ctx.db.transaction((tx) => advance(tx, run, record.line, 'refused', false, [problem]));
  if (record.error !== undefined) return refused({ column: '', code: 'validation_failed', message: record.error });
  try {
    return await contactTransaction(ctx, async (tx) => {
      const { outcome, leftAlone, left } = run.row.kind === 'contacts' ? await writeContactLine(ctx, tx, run, record.cells) : await writeSuppressionLine(ctx, tx, run, record.cells);
      return advance(tx, run, record.line, outcome, leftAlone, left);
    });
  } catch (error) {
    if (error instanceof LineRefused) return refused(error.problem);
    // The message of a refusal names contacts by their ID, never an address.
    if (error instanceof ApiError && error.code !== 'email_database_not_found') return refused({ column: '', code: error.code, message: error.message });
    const code = (error as { cause?: { code?: string } }).cause?.code ?? '';
    // What PostgreSQL does not store is a fault of the line, and must not hold up the others.
    if (code.startsWith('22') || code === '23514') return refused({ column: '', code: 'validation_failed', message: 'This line holds a value that cannot be stored.' });
    throw error;
  }
}

/** Moves the import from the line it was at. When somebody else moved it, or the database has gone, nothing of this line is kept. */
async function advance(tx: Db, run: Run, line: number, outcome: Exclude<keyof ImportCounts, 'leftAlone'>, leftAlone: boolean, problems: LineProblem[]): Promise<EmailImportRow> {
  const { row } = run;
  const counts: ImportCounts = { ...row.counts, [outcome]: row.counts[outcome] + 1, ...(leftAlone ? { leftAlone: row.counts.leftAlone + 1 } : {}) };
  const [moved] = await tx
    .update(emailImports)
    .set({ processedLines: line, counts, leaseExpiresAt: sql`now() + ${LEASE}` })
    .where(and(eq(emailImports.id, row.id), eq(emailImports.processedLines, row.processedLines), eq(emailImports.state, 'running'), isNull(emailImports.filesDeletedAt)))
    // This commit need not wait for the disk: a crash of the server that loses it loses the contact and the line together, and the import writes both again.
    .returning({ ...getTableColumns(emailImports), commit: sql`set_config('synchronous_commit', 'off', true)` });
  if (!moved) throw new TakenOver();
  if (problems.length > 0) {
    await tx.insert(emailImportProblems).values(problems.slice(0, 200).map(({ column, code, message }, position) => ({ importId: row.id, line, position, refused: outcome === 'refused', columnName: column.slice(0, 200), code, message })));
  }
  return moved;
}

async function finish(ctx: AppContext, row: EmailImportRow, state: 'finished' | 'failed', error: string | null): Promise<void> {
  const ended = await ctx.db.transaction(async (tx) => {
    const done = await tx
      .update(emailImports)
      .set({ state, error, finishedAt: new Date(), leaseExpiresAt: null })
      .where(and(eq(emailImports.id, row.id), eq(emailImports.state, 'running'), eq(emailImports.processedLines, row.processedLines)))
      .returning({ id: emailImports.id });
    if (done.length === 0) return false;
    await recordEmailActivity(tx, { databaseId: row.emailDatabaseId, kind: state === 'finished' ? 'import_finished' : 'import_failed', principal: null, actor: { userId: row.actorUserId, credentialId: row.actorCredentialId }, subjectId: row.id, details: { kind: row.kind, ...row.counts } });
    return true;
  });
  stalled.delete(row.id);
  if (ended && row.counts.created + row.counts.updated >= ANALYZE_FROM) {
    // A segment counted before autovacuum comes by would be planned for the tables as they were.
    await renewStatistics(ctx);
  }
}

/** EM-018, EM-024, EM-251: the contact, then what the file says of its lists, its tracking choice and its suppressions. */
async function writeContactLine(ctx: AppContext, tx: Db, run: Run, cells: string[]): Promise<Written> {
  const { database, row, proof } = run;
  const line = readContactLine(row.mapping!, row.listId, row.statedConsent, run.names, cells, new Date(ctx.now()));
  const { outcome, contactId } = await writeContact(tx, ctx, database, line.input, { proof, many: true });
  const left = line.left;
  let changed = false;
  let leftAlone = left.some(({ code }) => code === 'recipient_suppressed');
  const more = line.subscriptions.length > 0 || line.tracking || line.suppressions.length > 0 || line.pausedUntil || line.createdAt;
  if (!more) return { outcome, leftAlone, left };
  const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contactId));

  /** What the person decided stays, the contact is written, and the import says so. */
  const unlessTheyLeft = async (act: () => Promise<boolean>): Promise<void> => {
    try {
      if (await act()) changed = true;
    } catch (error) {
      // Past a key's ceiling the line is refused whole: a subscription must not wait for a message that never left (EM-079).
      if (!(error instanceof ApiError) || error.code === 'rate_limit_exceeded') throw error;
      left.push({ column: '', code: error.code, message: error.message });
      leftAlone = true;
    }
  };
  const states = new Map(line.subscriptions.length === 0 ? [] : (await tx.select().from(emailSubscriptions).where(eq(emailSubscriptions.contactId, contactId))).map(({ listId, state }) => [listId, state]));
  for (const { listId, state, since, proof: own, alone } of line.subscriptions) {
    const list = run.lists.get(listId);
    const before = states.get(listId) ?? null;
    if (before === state) continue;
    // The file says itself that they left everything: nobody asks them to confirm.
    if (row.mapping!.sendConfirmations && state === 'subscribed' && line.suppressions.length > 0) continue;
    if (!list) {
      left.push({ column: '', code: 'not_found', message: 'The list has been deleted since the import began.' });
      continue;
    }
    const change = { database, contact: contact!, list, proof: { ...proof, ...own }, many: true, ...(since ? { since } : {}) };
    await unlessTheyLeft(async () => {
      if (state === 'unsubscribed') return personLeaves(tx, change);
      if (state === 'subscribed') {
        await subscribe(tx, { ...change, alone, ...(row.mapping!.sendConfirmations ? { confirm: true } : { consent: row.statedConsent!, welcome: row.mapping!.sendWelcome === true }) });
        return true;
      }
      // Asked elsewhere and not answered: nobody is asked again, and who answered here has answered.
      if (before !== null || (await optOutsOf(tx, database.id, contact!.addressHash)).reason !== null) return false;
      return subscriptionChanged(tx, { ...change, to: 'pending' });
    });
  }
  if (line.tracking) await unlessTheyLeft(() => chooseTracking(tx, contact!, line.tracking!.choice, { ...proof, ...line.tracking!.proof }));
  if (line.suppressions.length > 0) {
    const known = new Set((await tx.select({ subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, contact!.addressHash)))).map(({ subject }) => subject));
    const address = { address: contact!.address, key: contact!.addressNormalized };
    for (const reason of line.suppressions) {
      if (known.has(reason)) continue;
      changed = true;
      if (reason === 'unsubscribed_all') await recordLeftEverything(tx, database, address, proof);
      else await suppressAddress(tx, database, { address, reason, source: 'import', actor: proof.actor });
    }
  }
  const set = {
    // A pause is the person's own: a file may make it longer, not end it.
    ...(line.pausedUntil && (contact!.marketingPausedUntil === null || contact!.marketingPausedUntil < line.pausedUntil) ? { marketingPausedUntil: line.pausedUntil } : {}),
    ...(line.createdAt && outcome === 'created' ? { createdAt: line.createdAt } : {}),
  };
  if (Object.keys(set).length > 0) {
    await tx.update(emailContacts).set(set).where(eq(emailContacts.id, contactId));
    changed = true;
  }
  return { outcome: outcome === 'unchanged' && changed ? 'updated' : outcome, leftAlone, left };
}

/** EM-056. `created` counts what was not known. An entry older than its lift is not added again. */
async function writeSuppressionLine(ctx: AppContext, tx: Db, run: Run, cells: string[]): Promise<Written> {
  const { database, row, proof } = run;
  const line = readSuppressionLine(row.mapping!, row.listId, [...run.lists.values()], run.names, cells, new Date(ctx.now()));
  const address = readAddress(line.address);
  const hash = addressHash(database, address);
  await lockAddress(tx, hash);
  const subject = line.listId ?? line.reason!;
  const [known] = await tx.select({ subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, hash), eq(emailOptOuts.subject, subject)));
  let added = !known;
  // No contact ID: whoever has the address, or had it, and the address itself when nobody does.
  if (known) {
    // Nothing to stop.
  } else if (line.listId !== null) await leaveByLink(tx, database, { contactId: '', addressHash: hash, listId: line.listId }, proof);
  else if (line.reason === 'unsubscribed_all') await recordLeftEverything(tx, database, address, proof, line.note ?? undefined);
  else added = await suppressAddress(tx, database, { address, reason: line.reason!, source: 'import', actor: proof.actor, note: line.note, ...(line.enteredAt ? { enteredAt: line.enteredAt } : {}) });
  if (line.reason === null) return { outcome: added ? 'created' : 'unchanged', leftAlone: false, left: [] };
  // The contacts of an export carry the reasons alone; the file of suppressions that follows has the notes and the times.
  const { note, createdAt, source } = emailSuppressions;
  const at = line.enteredAt === null ? sql`${createdAt}` : sql`case when ${source} = 'import' and ${line.enteredAt.toISOString()}::timestamptz < date_trunc('milliseconds', ${createdAt}) then ${line.enteredAt.toISOString()}::timestamptz else ${createdAt} end`;
  const completed = await tx
    .update(emailSuppressions)
    .set({ note: sql`coalesce(${note}, ${line.note})`, createdAt: at })
    .where(and(eq(emailSuppressions.emailDatabaseId, database.id), eq(emailSuppressions.addressNormalized, address.key), eq(emailSuppressions.reason, line.reason), isNull(emailSuppressions.liftedAt), sql`(coalesce(${note}, ${line.note}), ${at}) is distinct from (${note}, ${createdAt})`))
    .returning({ reason: emailSuppressions.reason });
  return { outcome: added ? 'created' : completed.length > 0 ? 'updated' : 'unchanged', leftAlone: false, left: [] };
}

// --- Seven days later -------------------------------------------------------

/** EM-018: the file and the refusals go, and the import stays with its figures. */
export async function expireImportFiles(ctx: AppContext): Promise<number> {
  return ctx.db.transaction(async (tx) => {
    const due = await tx
      .select({ id: emailImports.id, fileKey: emailImports.fileKey })
      .from(emailImports)
      .where(and(isNull(emailImports.filesDeletedAt), sql`${emailImports.state} <> 'running'`, sql`coalesce(${emailImports.finishedAt}, ${emailImports.createdAt}) < now() - make_interval(days => ${KEPT_DAYS})`))
      .orderBy(asc(emailImports.createdAt))
      .limit(50)
      .for('update', { skipLocked: true });
    await enqueuePurge(tx, due.flatMap(({ fileKey }) => fileKey ?? []));
    for (const { id } of due) {
      await tx.delete(emailImportProblems).where(eq(emailImportProblems.importId, id));
      await tx.update(emailImports).set({ fileKey: null, filesDeletedAt: new Date() }).where(eq(emailImports.id, id));
    }
    return due.length;
  });
}
