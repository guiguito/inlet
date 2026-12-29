import { setImmediate as letOthers } from 'node:timers/promises';
import { foldAt, quoteIn } from '../email/inbound/quoted.js';

/**
 * Whether what the mail of somebody else quotes holds the words of a person who is erased (SU-142). Mail programs wrap a quote at another width, mark its lines, and name its
 * author or not, so words are compared, and not lines: any six in a row that the person wrote and that nobody else wrote there too, such as the footer of a company.
 *
 * It looks in what was folded as a quote alone: the words and the signature of whoever quotes are theirs. In doubt a quote goes, which is a copy of what was written elsewhere.
 */

/** What somebody wrote in the conversation. `foldedText`: with their signature, and what they quote. */
export type Written = { text: string; foldedText: string | null };
export type Quoted = Written & { /** Not all of it was kept. */ isCut: boolean };

const RUN = 6;
/** Runs kept of one person in one conversation, some ten megabytes. Whoever wrote more there is not told from others: every quote goes. */
const RUNS_MAX = 500_000;
/** Of a script that sets no space between words, each character is one. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[\p{L}\p{M}\p{N}]+/gu;
const MARKS = /^[\s>]*>/;
/** More marks over one letter than any script writes: to put them in order takes the platform a time that grows with their square. */
const PILES = /\p{M}{20,}/gu;
const wordsOf = (text: string): string[] => text.split('\n').map((line) => line.replace(MARKS, '')).join('\n').replace(PILES, '').normalize('NFKC').toLowerCase().match(WORD) ?? [];

/** Every line has its mark, but for the three at most that name the author. */
const isMarked = (quote: string): boolean => {
  const lines = quote.split('\n').filter((line) => line.trim() !== '');
  const first = lines.findIndex((line) => line.startsWith('>'));
  return first >= 0 && first <= 3 && lines.slice(first).every((line) => line.startsWith('>'));
};

/**
 * What is quoted, apart. A message with nothing above its quote was not folded (`foldAt`), and is all text. Without marks, as Outlook writes, nothing says there where the
 * words of its sender begin again, so its text is theirs; `orNot`: or not, where a doubt is on the other side.
 */
function partsOf({ text, foldedText }: Written, orNot = false): { above: string; parts: ReturnType<typeof quoteIn> } {
  if (foldedText !== null) return { above: text, parts: quoteIn(foldedText) };
  // As if somebody had written a word above it.
  const { shown, folded } = foldAt(`x\n\n${text}`);
  const parts = shown.trim() === 'x' ? quoteIn(folded) : null;
  return parts && (orNot || isMarked(parts.quote)) ? { above: '', parts } : { above: text, parts: null };
}

/** Without what they quote, between their lines or below them: it is somebody else's. */
function ownWords({ text, foldedText }: Written, orNot = false): { said: string; signed: string } {
  const { above, parts } = partsOf({ text, foldedText }, orNot);
  const own = (part: string) => part.split('\n').filter((line) => !line.startsWith('>')).join('\n');
  return { said: own(above), signed: own(parts ? `${parts.before}\n${parts.after}` : (foldedText ?? '')) };
}

/** A number of 53 bits for each run, since the runs of a long conversation would be megabytes of text. */
function* runsOf(words: readonly string[]): Generator<number> {
  const hashes = words.map((word) => {
    let [a, b] = [0x811c9dc5, 0x9e3779b9];
    for (let i = 0; i < word.length; i += 1) {
      a = Math.imul(a ^ word.charCodeAt(i), 0x01000193);
      b = Math.imul(b ^ word.charCodeAt(i), 0x5bd1e995) ^ (b >>> 15);
    }
    return [a, b] as const;
  });
  for (let i = 0; i + RUN <= hashes.length; i += 1) {
    let [a, b] = [0, 0];
    for (let j = i; j < i + RUN; j += 1) {
      a = Math.imul(a ^ hashes[j]![0], 0x01000193) ^ (a >>> 13);
      b = Math.imul(b ^ hashes[j]![1], 0x5bd1e995) ^ (b >>> 15);
    }
    yield (a >>> 0) * 0x200000 + (b >>> 11);
  }
}

const hasInARow = (words: readonly string[], few: readonly string[]): boolean => few.length > 0 && ` ${words.join(' ')} `.includes(` ${few.join(' ')} `);

/** Every paragraph of fewer words than a run, and every few that follow each other at one depth of quoting and have as few together. */
function* blocksOf(text: string): Generator<string> {
  const depths: string[][][] = [];
  let depth = -1;
  let isOpen = false;
  for (const line of text.split('\n')) {
    const said = wordsOf(line);
    if (said.length === 0) {
      isOpen = false;
      continue;
    }
    const at = (MARKS.exec(line)?.[0] ?? '').replace(/[^>]/g, '').length;
    if (at !== depth) depths.push([]);
    const paragraphs = depths.at(-1)!;
    if (isOpen && at === depth) paragraphs.at(-1)!.push(...said);
    else paragraphs.push(said);
    depth = at;
    isOpen = true;
  }
  for (const paragraphs of depths) {
    for (let first = 0; first < paragraphs.length; first += 1) {
      let words: string[] = [];
      for (let i = first; i < paragraphs.length && words.length + paragraphs[i]!.length < RUN; i += 1) yield (words = [...words, ...paragraphs[i]!]).join(' ');
    }
  }
}

/**
 * What stays of a message once what it quotes of the person is gone, or null where it quotes nothing of them. `names`: as mail showed them; one that somebody else there has
 * too says nothing.
 *
 * A hundredth of a second for a long message, and a conversation may hold a thousand of them, so the server answers others between two.
 */
export async function quotesOf(theirs: readonly Written[], others: readonly Written[], key: string, names: readonly string[], otherNames: readonly string[]): Promise<(message: Quoted) => Promise<Written | null>> {
  const written: ReturnType<typeof ownWords>[] = [];
  for (const other of others) {
    // What one of them quotes without marks may be the person's, and is not counted as somebody else's.
    written.push(ownWords(other, true));
    await letOthers();
  }
  const taken = new Set(otherNames.map((name) => wordsOf(name).join(' ')));
  const called = names.map(wordsOf).filter((name) => name.length > 0 && !taken.has(name.join(' ')));
  const runs = new Set<number>();
  let isAll = false;
  const short = new Set<string>();
  for (const one of theirs) {
    await letOthers();
    const { said, signed } = ownWords(one);
    const words = wordsOf(said);
    const all = [...words, ...wordsOf(signed)];
    if (!isAll) for (const run of runsOf(all)) runs.add(run);
    if (runs.size > RUNS_MAX) {
      isAll = true;
      runs.clear();
    }
    // With what a program signs with below it, or without.
    for (const few of [words, all]) if (words.length > 0 && few.length < RUN) short.add(few.join(' '));
  }
  for (const { said, signed } of written) {
    await letOthers();
    if (short.size > 0) for (const block of blocksOf(`${said}\n\n${signed}`)) short.delete(block);
    if (runs.size > 0) for (const part of [said, signed]) for (const run of runsOf(wordsOf(part))) runs.delete(run);
  }
  const address = wordsOf(key);
  const isNamed = (words: string[]) => hasInARow(words, address) || called.some((name) => name.length > 1 && hasInARow(words, name));

  return async ({ isCut, ...message }) => {
    await letOthers();
    const { above, parts } = partsOf(message);
    if (!parts) return null;
    const words = wordsOf(parts.quote);
    // One word alone may be the name of anybody.
    let isTheirs = isCut || isAll || isNamed(words);
    if (!isTheirs && short.size > 0) for (const block of blocksOf(parts.quote)) if ((isTheirs = short.has(block))) break;
    if (!isTheirs) for (const run of runsOf(words)) if ((isTheirs = runs.has(run))) break;
    if (!isTheirs) return null;
    const isAbove = parts.before.trim() === '';
    const left = (part: string) => withoutAttribution(part, [address, ...called]);
    return {
      text: isAbove ? left(above) : above,
      foldedText: [isAbove ? '' : left(parts.before), parts.after].map((part) => part.trim()).filter((part) => part !== '').join('\n\n') || null,
    };
  };
}

const LANGUAGES = ['en', 'fr', 'de', 'es'];
const CALENDAR = new Set(
  LANGUAGES.flatMap((language) => (['long', 'short'] as const).flatMap((width) => Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat(language, { month: width, weekday: width, day: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, i, 1 + i))))))
    .flatMap(wordsOf).filter((word) => !/\d/.test(word)),
);
/** What stands between a date, a time and a name, but for the calendar. */
const JOINING = new Set('on at the by am pm a m p le à el las la de del der den um uhr h gmt utc cet cest est edt cst cdt mst mdt pst pdt bst'.normalize('NFKC').split(' '));
const VERBS = new Set('wrote writes écrit schrieb schreibt geschrieben escribió escribe escrito'.normalize('NFKC').split(' '));
const AUXILIARIES = new Set(['a', 'hat', 'ha']);

const TIME = /(?<!\d)(?:[01]?\d|2[0-3])[:h][0-5]\d(?!\d)/;
const DATE = /(?<!\d)(?:\d{4}([-./])\d{1,2}\1\d{1,2}|\d{1,2}([-./])\d{1,2}\2\d{4}|\d{4}年)(?!\d)/;
/** Numbers alone may be those of a telephone. */
const isDated = (line: string, words: readonly string[]): boolean => TIME.test(line) || DATE.test(line) || (words.some((word) => /^\d/.test(word)) && words.some((word) => CALENDAR.has(word)));

/** In any language: a date, and at the end the address in angle brackets with a few words after it. Not with a sentence before it, which somebody wrote. */
function endsWithAddress(line: string, address: readonly string[]): boolean {
  const [, before, written, after] = /^([^<>]*)<([^<>]*)>([^<>]*)[:：]\s*$/.exec(line.replace(/\s+/g, ' ')) ?? [];
  if (written === undefined || wordsOf(written).join(' ') !== address.join(' ')) return false;
  return isDated(`${before} ${after}`, wordsOf(`${before} ${after}`)) && !/\p{L}{4}[.!?] /u.test(before!) && wordsOf(after!).filter((word) => !/^\d/.test(word)).length <= 5;
}

/** The name or the address with a date or a time, or with a verb of writing right before the colon, in the languages of `foldAt`, and nothing else. */
function isAttribution(line: string, people: readonly (readonly string[])[]): boolean {
  if (!/[:：]\s*$/.test(line)) return false;
  let words = ` ${wordsOf(line).join(' ')} `;
  const whole = words;
  for (const person of people) words = words.replace(` ${person.join(' ')} `, ' ');
  if (words === whole) return false;
  const rest = words.trim().split(' ').filter((word) => word !== '');
  const writes = VERBS.has(rest.at(-1) ?? '') && whole.trimEnd().endsWith(` ${rest.at(-1)}`);
  const others = writes ? rest.slice(0, -1) : rest;
  const numbers = others.filter((word) => /^\d+(?:st|nd|rd|th|h\d*|am|pm)?$/.test(word));
  return (writes || isDated(line.split(/\s+/).filter((word) => !word.includes('@')).join(' '), others)) && others.every((word) => numbers.includes(word) || CALENDAR.has(word) || JOINING.has(word) || AUXILIARIES.has(word));
}

/** The line that names the author of a quote right above it, where `foldAt` does not know its form, over three lines at most. In doubt it is of whoever quotes, and stays. */
/** No program writes a longer one, and the text above it is a stranger's. */
const ATTRIBUTION_MAX = 1_000;
/** `people`: the address first, then the names. */
function withoutAttribution(text: string, people: readonly (readonly string[])[]): string {
  const lines = text.trimEnd().split('\n');
  for (let n = 1; n <= 3 && n <= lines.length && lines.at(-n)!.trim() !== ''; n += 1) {
    const last = lines.slice(-n).join('\n');
    if (last.length > ATTRIBUTION_MAX) break;
    if (isAttribution(last, people) || endsWithAddress(last, people[0]!)) return lines.slice(0, -n).join('\n').trimEnd();
  }
  return text;
}
