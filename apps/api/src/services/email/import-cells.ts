import { tagKey, type Scalar } from '@inlet/shared/email';
import { sanitizeText } from '@inlet/shared';

/**
 * What a value of a contact looks like in a CSV cell, and back (EM-143): each pair is exact, so that an
 * export imports again as it was.
 */

/**
 * What a spreadsheet reads as a formula: these first characters, unless the whole is a number, ＝ and its
 * likes being those of a Japanese keyboard. And not only at the start of the cell: where the separator is a
 * semicolon, as in most of Europe, Excel cuts our comma-separated lines at each `;`, tab and line break of a
 * value, quotes or not, and what follows begins a cell of its own.
 */
const FORMULA = /(^|[;\t\r\n])(?='*[=+\-@＝＋－＠])/g;
const NEUTRALISED = /(^|[;\t\r\n])'(?='*[=+\-@＝＋－＠])/g;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** An apostrophe before what would be a formula, one more before what already has some: so one taken away gives back any text. */
export const neutralCell = (value: string): string => (NUMBER.test(value) ? value : value.replace(FORMULA, "$1'"));
export const plainCell = (cell: string): string => cell.replace(NEUTRALISED, '$1');

/** A user ID is compared as it is (EM-012), so the spaces at its ends are kept between quotes; elsewhere they are the file's. */
export const userIdCell = (id: string): string => (id !== id.trim() || id.startsWith('"') ? JSON.stringify(id) : id);
export const readUserIdCell = (cell: string): string => (cell.trim().startsWith('"') ? String(readAttributeCell(cell.trim())) : cell.trim());

/** A number and `true` stand for themselves; a text that would read as one of them, as a quoted text or as nothing is written between quotes, as in JSON. */
export function attributeCell(value: Scalar | undefined): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') return JSON.stringify(value);
  return value.trim() === '' || value === 'true' || value === 'false' || value.startsWith('"') || NUMBER.test(value) ? JSON.stringify(value) : value;
}
export function readAttributeCell(cell: string): Scalar {
  if (cell === 'true' || cell === 'false') return cell === 'true';
  if (NUMBER.test(cell) && Number.isFinite(Number(cell))) return Number(cell);
  if (cell.startsWith('"')) {
    try {
      const text = JSON.parse(cell) as unknown;
      if (typeof text === 'string') return text;
    } catch {
      // A text that begins with a quote, from another tool.
    }
  }
  return cell;
}
/** What a person's file says of a number or a yes: null when it is none. */
export const readNumber = (cell: string): number | null => (NUMBER.test(cell.trim().replace(/^\+/, '')) && Number.isFinite(Number(cell)) ? Number(cell) : null);
export function readBoolean(cell: string): boolean | null {
  const word = cell.trim().toLowerCase();
  return ['true', 'yes', 'y', '1'].includes(word) ? true : ['false', 'no', 'n', '0'].includes(word) ? false : null;
}

/** `Beta, VIP`, as other tools write them; a JSON list when a tag holds what separates them. */
export const tagsCell = (tags: readonly string[]): string => (tags.some((tag) => /[,;]/.test(tag)) || tags[0]?.startsWith('[') ? JSON.stringify(tags) : tags.join(', '));
export function readTagsCell(cell: string): string[] {
  if (cell.startsWith('[')) {
    try {
      const tags = JSON.parse(cell) as unknown;
      if (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')) return tags;
    } catch {
      // Not ours.
    }
  }
  const tags = cell.split(/[,;]/).map((tag) => tag.trim()).filter(Boolean);
  return [...new Map(tags.map((tag) => [tagKey(tag), tag])).values()];
}

/** The proof behind a state, as an export carries it in one cell: what of a consent record means something elsewhere. */
export type ConsentCell = { source?: string | null; at?: string | null; placement?: string | null; wording?: string | null; wordingVersion?: string | null; language?: string | null; pageAddress?: string | null; requestedAt?: string | null; reason?: string | null };
export const consentCell = (proof: ConsentCell): string => JSON.stringify(Object.fromEntries(Object.entries(proof).filter(([, value]) => value !== null && value !== undefined)));
/** Any other text says in the person's words where this contact agreed. */
export function readConsentCell(cell: string): ConsentCell {
  if (cell.startsWith('{')) {
    try {
      const read = JSON.parse(cell) as Record<string, unknown>;
      return Object.fromEntries(['source', 'at', 'placement', 'wording', 'wordingVersion', 'language', 'pageAddress', 'requestedAt', 'reason'].flatMap((key) => (typeof read[key] === 'string' ? [[key, sanitizeText(read[key]).slice(0, 5_000)]] : [])));
    } catch {
      // A text that begins with a brace.
    }
  }
  return { placement: sanitizeText(cell).slice(0, 500) };
}
