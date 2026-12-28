import { setImmediate as letOthers } from 'node:timers/promises';
import { quoteIn } from '../email/inbound/quoted.js';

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
/** Of a script that sets no space between words, each character is one. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[\p{L}\p{M}\p{N}]+/gu;
const MARKS = /^[\s>]*>/;
const wordsOf = (text: string): string[] => text.split('\n').map((line) => line.replace(MARKS, '')).join('\n').normalize('NFKC').toLowerCase().match(WORD) ?? [];

/** Without what they quote, between their lines or below them: it is somebody else's. */
function ownWords({ text, foldedText }: Written): { said: string; signed: string } {
  const parts = foldedText === null ? null : quoteIn(foldedText);
  const own = (part: string) => part.split('\n').filter((line) => !line.startsWith('>')).join('\n');
  return { said: own(text), signed: own(parts ? `${parts.before}\n${parts.after}` : (foldedText ?? '')) };
}

function* runsOf(words: readonly string[]): Generator<string> {
  for (let i = 0; i + RUN <= words.length; i += 1) yield words.slice(i, i + RUN).join(' ');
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
    written.push(ownWords(other));
    await letOthers();
  }
  const taken = new Set(otherNames.map((name) => wordsOf(name).join(' ')));
  const called = names.map(wordsOf).filter((name) => name.length > 0 && !taken.has(name.join(' ')));
  const runs = new Set<string>();
  const short = new Set<string>();
  for (const one of theirs) {
    await letOthers();
    const { said, signed } = ownWords(one);
    const words = wordsOf(said);
    const all = [...words, ...wordsOf(signed)];
    for (const run of runsOf(all)) runs.add(run);
    // With what a program signs with below it, or without.
    for (const few of [words, all]) if (words.length > 0 && few.length < RUN) short.add(few.join(' '));
  }
  for (const { said, signed } of written) {
    await letOthers();
    if (short.size > 0) for (const block of blocksOf(`${said}\n\n${signed}`)) short.delete(block);
    if (runs.size > 0) for (const part of [said, signed]) for (const run of runsOf(wordsOf(part))) runs.delete(run);
  }
  const address = wordsOf(key);
  const isNamed = (words: string[], least: number) => hasInARow(words, address) || called.some((name) => name.length >= least && hasInARow(words, name));

  return async ({ text, foldedText, isCut }) => {
    await letOthers();
    const parts = foldedText === null ? null : quoteIn(foldedText);
    if (!parts) return null;
    const words = wordsOf(parts.quote);
    // One word alone may be the name of anybody.
    let isTheirs = isCut || isNamed(words, 2);
    if (!isTheirs && short.size > 0) for (const block of blocksOf(parts.quote)) if ((isTheirs = short.has(block))) break;
    if (!isTheirs) for (const run of runsOf(words)) if ((isTheirs = runs.has(run))) break;
    if (!isTheirs) return null;
    const above = (part: string) => withoutAttribution(part, (line) => isNamed(wordsOf(line), 1));
    const signed = parts.before.trim() === '' ? '' : above(parts.before);
    return { text: parts.before.trim() === '' ? above(text) : text, foldedText: [signed, parts.after].map((part) => part.trim()).filter((part) => part !== '').join('\n\n') || null };
  };
}

/** The line that names the person above a quote, in words that `foldAt` does not know, over three lines at most. */
function withoutAttribution(text: string, names: (line: string) => boolean): string {
  const lines = text.trimEnd().split('\n');
  if (!/[:：]\s*$/.test(lines.at(-1)!)) return text;
  for (let n = 1; n <= 3 && n <= lines.length && lines.at(-n)!.trim() !== ''; n += 1) if (names(lines.slice(-n).join('\n'))) return lines.slice(0, -n).join('\n').trimEnd();
  return text;
}
