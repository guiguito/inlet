import { z } from 'zod';
import { sanitizeText, type ErrorCode } from '@inlet/shared';
import { attributeKeySchema, attributeValueSchema, contactNameSchema, IMPORT_STATUSES, instantOrDay, KNOWN_STATUSES, languageSchema, statusKey, tagSchema, tagsSchema, timezoneSchema, type ImportStatus, type Scalar } from '@inlet/shared/email';
import type { EmailListRow, EmailSuppressionRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Proof } from './consent.js';
import { contactUpsertSchema } from './contacts.js';
import { plainCell, readAttributeCell, readBoolean, readConsentCell, readNumber, readTagsCell, readUserIdCell, type ConsentCell } from './import-cells.js';

/**
 * What the columns of an imported file are (EM-017, EM-018, EM-056): the proposal made from their names
 * and first values, the plan a person starts the import with, and one line read under that plan. Pure.
 */

// --- The plan ---------------------------------------------------------------

type SuppressionReason = EmailSuppressionRow['reason'];
const REASONS = ['hard_bounce', 'complaint', 'manual', 'unsubscribed_all'] as const satisfies readonly SuppressionReason[];
const isReason = (status: string): status is SuppressionReason => (REASONS as readonly string[]).includes(status);

/** `typed` reads what an export wrote: 3 is a number and "3" a text. */
const ATTRIBUTE_TYPES = ['text', 'number', 'boolean', 'instant', 'typed'] as const;
const PLAIN = ['address', 'userId', 'firstName', 'lastName', 'company', 'language', 'timezone', 'status', 'tracking', 'trackingConsent', 'suppressions', 'marketingPausedUntil', 'createdAt', 'note', 'leftList', 'tags'] as const;
/** Those of a file of suppressions. `leftList` holds the key of the list a person left. */
const SUPPRESSION_COLUMNS: string[] = ['address', 'status', 'note', 'createdAt', 'leftList'] satisfies (typeof PLAIN)[number][];
const PER_LIST = ['list', 'listSince', 'listConsent'] as const;

const column = z.int().min(0).describe('The place of the column in the file, from 0.');
export const importColumnSchema = z.discriminatedUnion('to', [
  z.strictObject({ column, to: z.enum(PLAIN) }),
  z.strictObject({ column, to: z.literal('attribute'), key: attributeKeySchema, type: z.enum(ATTRIBUTE_TYPES).default('text') }),
  z.strictObject({ column, to: z.enum(PER_LIST), list: z.string().min(1).max(100).describe('The ID or the key of a list.') }),
]);
export type ImportColumn = z.infer<typeof importColumnSchema>;

const stated = z.string().overwrite(sanitizeText).trim().min(1).max(500);
export const importStartSchema = z.object({
  header: z.boolean().default(true).describe('Whether the first line names the columns.'),
  columns: z.array(importColumnSchema).min(1).max(2_000).optional().describe('What each column is; one left out is not imported. The proposal of the upload when left out.'),
  list: z.string().min(1).max(100).optional().describe('The ID or the key of a list. Every contact of the file is subscribed to it, or what the `status` column says.'),
  consent: stated.optional().describe('EM-018: where these people agreed, in your words. Kept on every consent record. Needed as soon as somebody may be subscribed.'),
  statuses: z.record(z.string().max(200), z.enum(IMPORT_STATUSES)).optional().describe('What each value of the `status` column means. Added to the usual words, which are known.'),
  reason: z.enum(REASONS).default('manual').describe('For a file of suppressions without a `status` column.'),
  tags: tagsSchema.default([]).describe('Added to every contact of the file, so that it can be found again.'),
  trackingConsent: stated.optional().describe('Where the people of the `tracking` column agreed to be tracked individually (EM-251).'),
  sendConfirmations: z.boolean().optional().describe('EM-024: in place of `consent`, ask each person the file would subscribe to confirm by message. A sending to many: state its number in `confirmRecipientCount`.'),
  sendWelcome: z.boolean().optional().describe('EM-024, with a `consent`: send those the file subscribes the welcome message of their lists, where it is on. A sending to many too.'),
  confirmRecipientCount: z.int().min(0).optional().describe('EM-151: how many people would receive a message now. Left out or wrong, `recipient_count_mismatch` gives the number, and nothing is started.'),
});
export type ImportStart = z.infer<typeof importStartSchema>;

export type ImportPlan = {
  header: boolean;
  columns: ImportColumn[];
  statuses: Record<string, ImportStatus>;
  reason: SuppressionReason;
  tags: string[];
  trackingConsent: string | null;
  /** EM-024: people the file subscribes are asked to confirm. */
  sendConfirmations?: boolean;
  /** Those it subscribes are welcomed. */
  sendWelcome?: boolean;
};
export type ImportCounts = { created: number; updated: number; unchanged: number; refused: number; leftAlone: number };

const invalid = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);

/** What the server holds of a file: its columns with their proposal. */
export type ImportColumnView = { column: number; name: string; samples: string[]; proposed: ImportColumn | null };

/**
 * Checks what a person asks against the file and the database (EM-017, EM-018). Nothing that could
 * subscribe somebody passes without a stated consent, and no status stands for nothing.
 */
export function planImport(kind: 'contacts' | 'suppressions', start: ImportStart, file: ImportColumnView[], lists: Pick<EmailListRow, 'id' | 'key'>[]): { plan: ImportPlan; listId: string | null } {
  const findList = (ref: string, path: string): string => {
    const list = lists.find(({ id, key }) => id === ref || key === ref);
    if (!list) throw invalid(path, `The list ${ref} does not exist in this email database. Create it first, or leave its column out.`);
    return list.id;
  };
  const proposed = start.columns === undefined;
  const columns = (start.columns ?? file.flatMap((one) => one.proposed ?? [])).map((one, i) => ('list' in one ? { ...one, list: findList(one.list, `columns.${i}.list`) } : one));
  const seen = new Set<string>();
  for (const [i, one] of columns.entries()) {
    if (one.column >= file.length) throw invalid(`columns.${i}.column`, `The file has ${file.length} columns, counted from 0.`);
    // Several columns may hold tags. Anything else said twice would be one of the two in silence.
    for (const what of [`column ${one.column}`, ...(one.to === 'tags' ? [] : [`${one.to}${'key' in one ? ` ${one.key}` : 'list' in one ? ` ${one.list}` : ''}`])]) {
      if (seen.has(what)) throw invalid(`columns.${i}`, `Two entries are for the same thing: ${what}.`);
      seen.add(what);
    }
  }
  const has = (to: ImportColumn['to']) => columns.some((one) => one.to === to);
  if (!has('address') && !(kind === 'contacts' && has('userId'))) {
    throw invalid('columns', proposed ? 'No column looks like an email address. Say which one it is in `columns`.' : 'Say which column holds the address.');
  }
  if (kind === 'suppressions' && columns.some((one) => !SUPPRESSION_COLUMNS.includes(one.to))) throw invalid('columns', `The columns of a file of suppressions are ${SUPPRESSION_COLUMNS.join(', ')}.`);

  if (kind === 'suppressions' && (start.sendConfirmations || start.sendWelcome)) throw invalid(start.sendConfirmations ? 'sendConfirmations' : 'sendWelcome', 'A file of suppressions subscribes nobody.');

  const listId = start.list === undefined ? null : findList(start.list, 'list');
  // Of the two, `list` would subscribe those whose own column says that they left.
  if (listId !== null && columns.some((one) => one.to === 'list' && one.list === listId)) {
    throw invalid('list', 'A column of the file already says who is on this list, and who left it. Leave `list` out, or that column out of `columns`.');
  }
  const given: Record<string, ImportStatus> = {};
  for (const [word, status] of Object.entries(start.statuses ?? {})) {
    const key = statusKey(word);
    if (Object.hasOwn(given, key) && given[key] !== status) throw invalid('statuses', `Two of these words are read as one, "${key}", and mean different things. Write them otherwise in the file.`);
    given[key] = status;
  }
  const statuses = has('status') ? { ...KNOWN_STATUSES, ...given } : {};
  const states = columns.find((one) => one.to === 'status');
  const words = states ? file[states.column]!.samples : [];
  // Each of its lines would be refused, and the file be uploaded again.
  if (words.length > 0 && !words.some((word) => Object.hasOwn(statuses, statusKey(word)))) {
    throw invalid('statuses', 'None of the first words of the `status` column is one the import knows. Say in `statuses` what each means, such as {"parti": "unsubscribed"}, or leave the column out of `columns` if it is about something else.');
  }
  if (kind === 'contacts') {
    if (has('note') || has('leftList')) throw invalid('columns', 'note and leftList are columns of a file of suppressions.');
    const consentNeeded = columns.some((one) => one.to === 'list') || listId !== null;
    if (start.sendConfirmations) {
      if (start.consent !== undefined) throw invalid('consent', 'Either these people agreed already, which `consent` states, or `sendConfirmations` asks them. Send one of the two.');
      if (!consentNeeded) throw invalid('sendConfirmations', 'This import subscribes nobody. Name a `list`, or a column about one.');
    } else if (consentNeeded && start.consent === undefined) {
      throw invalid('consent', 'This import may subscribe people. Say in `consent` where they agreed, such as "Sign-up form of example.com, 2024 to 2026". It is kept as the proof on each of them. Or ask each of them to confirm, with `sendConfirmations`.');
    }
    if (start.sendWelcome && start.sendConfirmations) throw invalid('sendWelcome', 'Those who are asked to confirm are welcomed once they have. Leave `sendWelcome` out.');
    if (start.sendWelcome && !consentNeeded) throw invalid('sendWelcome', 'This import subscribes nobody. Name a `list`, or a column about one.');
    if (has('tracking') && start.trackingConsent === undefined) throw invalid('trackingConsent', 'Say in `trackingConsent` where these people answered about individual tracking.');
  }
  return { listId, plan: { header: start.header, columns, statuses, reason: start.reason, tags: start.tags, trackingConsent: start.trackingConsent ?? null, ...(start.sendConfirmations ? { sendConfirmations: true } : {}), ...(start.sendWelcome ? { sendWelcome: true } : {}) } };
}

// --- The proposal -----------------------------------------------------------

const NAMED: Record<string, (typeof PLAIN)[number]> = Object.fromEntries(
  (
    [
      ['address', 'address email emailaddress mail emailaddresses courriel adresseemail subscriberemail'],
      ['userId', 'userid externalid'],
      ['firstName', 'firstname givenname prenom vorname nombre'],
      ['lastName', 'lastname surname familyname nomdefamille nachname apellido apellidos'],
      ['company', 'company companyname organization organisation societe entreprise firma empresa'],
      ['language', 'language lang locale langue sprache idioma'],
      ['timezone', 'timezone tz fuseauhoraire'],
      ['tags', 'tags tag labels'],
      ['status', 'status state subscriptionstatus emailstatus statut reason'],
      ['tracking', 'tracking'],
      ['trackingConsent', 'trackingconsent'],
      ['suppressions', 'suppressions'],
      ['marketingPausedUntil', 'marketingpauseduntil'],
      ['createdAt', 'createdat'],
      ['note', 'note'],
    ] as const
  ).flatMap(([field, names]) => names.split(' ').map((name) => [name, field])),
);

/**
 * EM-017: what each column seems to be, from its name and its first values; null is imported as nothing.
 * `list.news`, `attribute.plan` are the names an export writes.
 */
export function proposeColumns(kind: 'contacts' | 'suppressions', header: string[], rows: string[][], known: { lists: Pick<EmailListRow, 'id' | 'key'>[]; attributes: { key: string; types: string[] }[] }): ImportColumnView[] {
  const taken = new Set<string>();
  const propose = (name: string, index: number, values: string[]): ImportColumn | null => {
    const once = (proposal: ImportColumn): ImportColumn | null => {
      const { column: _, ...what } = proposal;
      const key = JSON.stringify({ ...what, type: undefined });
      if (proposal.to !== 'tags' && taken.has(key)) return null;
      taken.add(key);
      return proposal;
    };
    const ofList = /^list\.([a-z0-9-]+)(?:\.(since|consent))?$/.exec(name);
    if (ofList) {
      const to = ofList[2] === undefined ? 'list' : ofList[2] === 'since' ? 'listSince' : 'listConsent';
      return kind === 'contacts' && known.lists.some((list) => list.key === ofList[1]) ? once({ column: index, to, list: ofList[1]! }) : null;
    }
    const ofAttribute = /^attribute\.(.+)$/.exec(name)?.[1];
    if (ofAttribute !== undefined) return kind === 'contacts' && attributeKeySchema.safeParse(ofAttribute).success ? once({ column: index, to: 'attribute', key: ofAttribute, type: 'typed' }) : null;
    const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (kind === 'suppressions' && plain === 'list') return once({ column: index, to: 'leftList' });
    const field = Object.hasOwn(NAMED, plain) ? NAMED[plain]! : null;
    // "Address" is often the postal one.
    if (field === 'address' && values.length > 0 && !values.some((value) => value.includes('@'))) return null;
    // And a state one of a country. A "status" nobody can read is still one: left out in silence, who left would be subscribed with the others.
    if (field === 'status' && (plain === 'state' || plain === 'reason') && values.length > 0 && !values.some((value) => Object.hasOwn(KNOWN_STATUSES, statusKey(value)))) return null;
    if (field && (kind === 'contacts' ? field !== 'note' && !(field === 'status' && plain === 'reason') : SUPPRESSION_COLUMNS.includes(field))) return once({ column: index, to: field });
    const attribute = known.attributes.find(({ key }) => key === name);
    // What its contacts hold already, else what the values look like.
    const held = attribute?.types.length === 1 ? ATTRIBUTE_TYPES.find((type) => type === attribute.types[0]!.replace('string', 'text')) : undefined;
    if (kind === 'contacts' && attribute) return once({ column: index, to: 'attribute', key: name, type: held ?? typeOf(values) });
    return null;
  };
  return header.map((name, index) => {
    const values = rows.map((row) => plainCell(row[index] ?? '')).filter((value) => value.trim() !== '');
    return { column: index, name: name.trim(), samples: [...new Set(values)].slice(0, 20), proposed: propose(name.trim(), index, values) };
  });
}

function typeOf(values: string[]): (typeof ATTRIBUTE_TYPES)[number] {
  if (values.length === 0) return 'text';
  if (values.every((value) => readNumber(value) !== null)) return 'number';
  if (values.every((value) => /^(true|false)$/i.test(value))) return 'boolean';
  return values.every((value) => instantOrDay(value) !== null) ? 'instant' : 'text';
}

// --- One line ---------------------------------------------------------------

export type LineProblem = { column: string; code: ErrorCode; message: string };
export type WantedSubscription = { listId: string; state: 'subscribed' | 'unsubscribed' | 'pending'; since: Date | null; proof: Partial<Proof>; alone: boolean };
export type ContactLine = {
  input: z.infer<typeof contactUpsertSchema>;
  subscriptions: WantedSubscription[];
  tracking: { choice: 'granted' | 'refused'; proof: Partial<Proof> } | null;
  suppressions: SuppressionReason[];
  pausedUntil: Date | null;
  createdAt: Date | null;
  /** Left out, the contact being written all the same (EM-014). */
  left: LineProblem[];
};
export type SuppressionLine = { address: string; reason: SuppressionReason | null; listId: string | null; note: string | null; enteredAt: Date | null };

export class LineRefused extends Error {
  constructor(readonly problem: LineProblem) {
    super(problem.message);
  }
}

/** The proof as the file has it, under the words the person who imports it stated (EM-018). */
function proofOf(consent: string | null, cell: ConsentCell | null): Partial<Proof> {
  if (!cell) return { placement: consent };
  const before = [cell.placement, cell.source, cell.at].filter(Boolean).join(', ');
  const at = cell.requestedAt ? instantOrDay(cell.requestedAt) : null;
  return {
    placement: before ? [...(consent === null ? [] : [consent]), `Before: ${before}`].join('. ') : consent,
    ...(cell.wording ? { wording: cell.wording } : {}),
    ...(cell.wordingVersion ? { wordingVersion: cell.wordingVersion } : {}),
    ...(cell.language ? { language: cell.language } : {}),
    ...(cell.pageAddress ? { pageAddress: cell.pageAddress } : {}),
    ...(cell.reason ? { reason: cell.reason } : {}),
    ...(at ? { requestedAt: at } : {}),
  };
}

const pastOnly = (cell: string, now: Date): Date | null => {
  const at = instantOrDay(cell.trim());
  return at !== null && at <= now ? at : null;
};

/** The cells of a line by what they are, without what an export added to them. */
function cellsOf(plan: ImportPlan, names: string[], cells: string[]) {
  if (cells.length > names.length && cells.slice(names.length).some((cell) => cell !== '')) {
    throw new LineRefused({ column: '', code: 'validation_failed', message: `This line has ${cells.length} values for ${names.length} columns. A value that holds the separator must be between quotes.` });
  }
  return plan.columns.flatMap((one) => {
    const cell = plainCell(cells[one.column] ?? '');
    return cell.trim() === '' ? [] : [{ to: one, cell, name: names[one.column] || `Column ${one.column + 1}` }];
  });
}

function statusOf(plan: ImportPlan, cell: string, name: string): ImportStatus {
  const status = Object.hasOwn(plan.statuses, statusKey(cell)) ? plan.statuses[statusKey(cell)] : undefined;
  if (status === undefined) throw new LineRefused({ column: name, code: 'validation_failed', message: 'This status is not one the import knows. Say what it means in `statuses`, and import again.' });
  return status;
}

/** An empty cell says nothing: what the contact has stays. Throws `LineRefused`. */
export function readContactLine(plan: ImportPlan, listId: string | null, consent: string | null, names: string[], cells: string[], now: Date): ContactLine {
  const given = cellsOf(plan, names, cells);
  const left: LineProblem[] = [];
  const leave = (name: string, message: string, code: ErrorCode = 'validation_failed') => left.push({ column: name, code, message });
  const raw: Record<string, unknown> = {};
  const attributes: Record<string, Scalar> = {};
  const tags = [...plan.tags];
  const named = new Map<string, string>();
  const perList = new Map<string, { state?: { cell: string; name: string }; since?: Date | null; consent?: ConsentCell }>();
  const ofList = (id: string) => perList.get(id) ?? perList.set(id, {}).get(id)!;
  let status: ImportStatus | null = null;
  let tracking: 'granted' | 'refused' | null = null;
  let trackingProof: ConsentCell | null = null;
  const suppressions = new Set<SuppressionReason>();
  let pausedUntil: Date | null = null;
  let createdAt: Date | null = null;

  for (const { to, cell, name } of given) {
    switch (to.to) {
      case 'language': case 'timezone': {
        // EM-014: one that does not exist is left empty, and said.
        const read = (to.to === 'language' ? languageSchema : timezoneSchema).safeParse(cell);
        if (read.success) raw[to.to] = read.data;
        else leave(name, read.error.issues[0]!.message);
        break;
      }
      case 'firstName': case 'lastName': case 'company': {
        // A name too long must not cost the opt-out that the same line may hold.
        const read = contactNameSchema.safeParse(cell);
        if (!read.success) leave(name, read.error.issues[0]!.message);
        else if (read.data !== null) raw[to.to] = read.data;
        break;
      }
      case 'address': case 'userId':
        raw[to.to] = to.to === 'userId' ? readUserIdCell(cell) : cell;
        named.set(to.to, name);
        break;
      case 'tags':
        for (const tag of readTagsCell(cell)) {
          const read = tagSchema.safeParse(tag);
          if (read.success) tags.push(read.data);
          else leave(name, read.error.issues[0]!.message);
        }
        named.set('tags', name);
        break;
      case 'attribute': {
        const value = to.type === 'typed' ? readAttributeCell(cell) : to.type === 'number' ? readNumber(cell) : to.type === 'boolean' ? readBoolean(cell) : to.type === 'instant' ? readInstant(cell.trim()) : cell;
        const read = value === null ? null : attributeValueSchema.safeParse(value);
        if (read?.success) attributes[to.key] = read.data;
        else leave(name, read ? read.error.issues[0]!.message : `This is not ${{ number: 'a number', boolean: 'true or false', instant: 'a time such as 2026-12-24T09:00:00Z, or a day', text: 'a text', typed: 'a value' }[to.type]}.`);
        break;
      }
      case 'status': status = statusOf(plan, cell, name); break;
      case 'list': ofList(to.list).state = { cell, name }; break;
      case 'listSince': ofList(to.list).since = pastOnly(cell, now); break;
      case 'listConsent': ofList(to.list).consent = readConsentCell(cell); break;
      case 'tracking': {
        const word = statusKey(cell);
        const yes = readBoolean(cell);
        if (word === 'granted' || yes === true) tracking = 'granted';
        else if (word === 'refused' || yes === false) tracking = 'refused';
        else if (word !== 'unknown') leave(name, 'A tracking choice is granted, refused or unknown.');
        break;
      }
      case 'trackingConsent': trackingProof = readConsentCell(cell); break;
      case 'suppressions':
        for (const word of cell.split(/[,;\s]+/).filter(Boolean)) {
          if (!isReason(word)) throw new LineRefused({ column: name, code: 'validation_failed', message: `A suppression is one of ${REASONS.join(', ')}.` });
          suppressions.add(word);
        }
        break;
      case 'marketingPausedUntil': pausedUntil = instantOrDay(cell.trim()); break;
      case 'createdAt': createdAt = pastOnly(cell, now); break;
      case 'note': break;
    }
  }

  const subscriptions: WantedSubscription[] = [];
  if (status && isReason(status)) suppressions.add(status);
  const state = plan.columns.some((one) => one.to === 'status') ? status : 'subscribed';
  if (listId !== null && state === 'subscribed' && suppressions.size > 0) leave('', 'The file says that this address is suppressed, so it was not subscribed.', 'recipient_suppressed');
  else if (listId !== null && (state === 'subscribed' || state === 'unsubscribed' || state === 'pending')) subscriptions.push({ listId, state, since: null, proof: proofOf(consent, null), alone: false });
  // They left, and neither the file nor the person says what: nobody who left is written to.
  else if (state === 'unsubscribed') suppressions.add('unsubscribed_all');
  for (const [id, { state: said, since = null, consent: proof = null }] of perList) {
    if (!said) continue;
    const word = statusKey(said.cell);
    if (word !== 'subscribed' && word !== 'unsubscribed' && word !== 'pending') throw new LineRefused({ column: said.name, code: 'validation_failed', message: 'The state on a list is subscribed, unsubscribed or pending.' });
    if (subscriptions.some((one) => one.listId === id)) continue;
    subscriptions.push({ listId: id, state: word, since, proof: proofOf(consent, proof), alone: true });
  }

  const input = contactUpsertSchema.safeParse({ ...raw, ...(Object.keys(attributes).length > 0 ? { attributes } : {}), ...(tags.length > 0 ? { tags: { add: tags } } : {}) });
  if (!input.success) {
    const issue = input.error.issues[0]!;
    throw new LineRefused({ column: named.get(String(issue.path[0] ?? '')) ?? '', code: 'validation_failed', message: issue.path.length === 0 ? 'This line has no address.' : issue.message });
  }
  return { input: input.data, subscriptions, tracking: tracking && { choice: tracking, proof: proofOf(plan.trackingConsent!, trackingProof) }, suppressions: [...suppressions], pausedUntil: pausedUntil !== null && pausedUntil > now ? pausedUntil : null, createdAt, left };
}

const readInstant = (cell: string): string | null => (instantOrDay(cell) === null ? null : cell.length === 10 ? `${cell}T00:00:00Z` : cell);

/** A line of suppressions and opt-outs (EM-056): a reason, or `unsubscribed` from the list it names. */
export function readSuppressionLine(plan: ImportPlan, listId: string | null, lists: Pick<EmailListRow, 'id' | 'key'>[], names: string[], cells: string[], now: Date): SuppressionLine {
  const line: SuppressionLine = { address: '', reason: plan.reason, listId: null, note: null, enteredAt: null };
  let status: ImportStatus = plan.reason;
  let list = listId;
  for (const { to, cell, name } of cellsOf(plan, names, cells)) {
    if (to.to === 'address') line.address = cell;
    else if (to.to === 'status') status = statusOf(plan, cell, name);
    else if (to.to === 'note') line.note = sanitizeText(cell).trim().slice(0, 1_000);
    else if (to.to === 'createdAt') line.enteredAt = pastOnly(cell, now);
    else if (to.to === 'leftList') {
      list = lists.find(({ id, key }) => id === cell.trim() || key === cell.trim())?.id ?? null;
      if (list === null) throw new LineRefused({ column: name, code: 'not_found', message: 'This list does not exist in this email database. Create it with the same key, and import again.' });
    }
  }
  if (line.address === '') throw new LineRefused({ column: '', code: 'validation_failed', message: 'This line has no address.' });
  if (isReason(status)) return { ...line, reason: status };
  if (status === 'unsubscribed') return list === null ? { ...line, reason: 'unsubscribed_all' } : { ...line, reason: null, listId: list };
  throw new LineRefused({ column: '', code: 'validation_failed', message: 'This person is not suppressed. Import them as a contact.' });
}
