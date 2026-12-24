/**
 * Reading CSV as people's tools write it (EM-017): quoted fields with separators, quotes and line
 * breaks in them, a byte-order mark, comma, semicolon or tab, and any of the three line endings.
 *
 * It streams: what is held is one record and one chunk, whatever the size of the file. A mistake in the
 * quoting is reported at the line it begins on, and reading goes on at the next line, so that one
 * forgotten quote does not swallow the rest of the file.
 */

export type Separator = ',' | ';' | '\t';
export const SEPARATORS: readonly Separator[] = [',', ';', '\t'];
/** `line`: where the record begins, counted from 1 as an editor does. */
export type CsvRecord = { line: number; cells: string[]; error?: undefined } | { line: number; error: string; cells?: undefined };

/** A contact is at most some 20 KB. Past this, a quote was left open. */
export const RECORD_MAX = 1024 * 1024;
const CELLS_MAX = 2_000;

export class NotUtf8 extends Error {
  constructor(readonly line: number) {
    super('This file is not UTF-8.');
  }
}

/**
 * The text of a file, chunk by chunk, without its byte-order mark. Throws `NotUtf8` for any other
 * encoding: Windows-1252, Windows-1250 and Mac Roman cannot be told apart, and a wrong guess would
 * misspell names in silence.
 */
export async function* readUtf8(source: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = 1;
  const decode = (bytes?: Uint8Array): string => {
    try {
      return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode();
    } catch {
      throw new NotUtf8(line);
    }
  };
  for await (const bytes of source) {
    const text = decode(bytes);
    yield text;
    line += text.split('\n').length - 1;
  }
  yield decode();
}

type Read = { end: number; cells?: string[]; error?: string } | null;

const breakAt = (text: string, at: number): number => (text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1);

/** The end of the line that begins at `start`, its break included, or null when the text stops before. */
function lineEnd(text: string, start: number, last: boolean): number | null {
  for (let at = start; at < text.length; at += 1) {
    if (text[at] !== '\n' && text[at] !== '\r') continue;
    // A `\r` that ends the chunk may be half of a `\r\n`.
    if (text[at] === '\r' && at + 1 === text.length && !last) return null;
    return at + breakAt(text, at);
  }
  return last ? text.length : null;
}

/** The record that begins at `start`; null when the text stops before its end. */
function readRecord(text: string, start: number, separator: Separator, last: boolean): Read {
  const cells: string[] = [];
  let at = start;
  const failed = (error: string): Read => {
    const end = lineEnd(text, start, last);
    return end === null ? null : { end, error };
  };
  for (;;) {
    if (cells.length >= CELLS_MAX) return failed(`This line has more than ${CELLS_MAX.toLocaleString('en-US')} values.`);
    if (text[at] === '"') {
      let value = '';
      let from = at + 1;
      for (;;) {
        const quote = text.indexOf('"', from);
        if (quote === -1) return last ? failed('A quote opened on this line is never closed.') : null;
        if (quote + 1 === text.length && !last) return null;
        value += text.slice(from, quote);
        at = quote + 1;
        if (text[at] !== '"') break;
        value += '"';
        from = at + 1;
      }
      cells.push(value);
      if (at < text.length && text[at] !== separator && text[at] !== '\n' && text[at] !== '\r') {
        return failed('A value on this line goes on after its closing quote. Write a quote inside a value twice, as "".');
      }
    } else {
      const from = at;
      while (at < text.length && text[at] !== separator && text[at] !== '\n' && text[at] !== '\r') at += 1;
      cells.push(text.slice(from, at));
    }
    if (at === text.length) return last ? { end: at, cells } : null;
    if (text[at] === separator) {
      at += 1;
      if (at === text.length && !last) return null;
      continue;
    }
    if (text[at] === '\r' && at + 1 === text.length && !last) return null;
    return { end: at + breakAt(text, at), cells };
  }
}

/** The records of a file. Empty lines are none. */
export async function* readCsv(source: AsyncIterable<string>, separator: Separator): AsyncGenerator<CsvRecord> {
  let text = '';
  let line = 1;
  /** Inside a line that is too long, until its end. */
  let skipping = false;

  const drain = function* (last: boolean): Generator<CsvRecord> {
    let start = 0;
    while (start < text.length) {
      if (skipping) {
        const end = lineEnd(text, start, last);
        if (end === null) {
          // Keep a `\r` whose `\n` may follow.
          start = text.endsWith('\r') ? text.length - 1 : text.length;
          break;
        }
        skipping = false;
        line += 1;
        start = end;
        continue;
      }
      let read = readRecord(text, start, separator, last);
      if (read !== null ? read.end - start > RECORD_MAX : text.length - start > RECORD_MAX) {
        const end = lineEnd(text, start, last);
        const error = 'This line is longer than 1 MB, or a quote opened on it is never closed.';
        if (end === null) {
          yield { line, error };
          skipping = true;
          continue;
        }
        read = { end, error };
      }
      if (read === null) break;
      if (read.error !== undefined) yield { line, error: read.error };
      else if (read.cells!.length > 1 || read.cells![0] !== '') yield { line, cells: read.cells! };
      line += lines(text, start, read.end);
      start = read.end;
    }
    text = text.slice(start);
  };

  for await (const chunk of source) {
    text += chunk;
    yield* drain(false);
  }
  yield* drain(true);
}

function lines(text: string, from: number, to: number): number {
  let count = 0;
  for (let at = from; at < to; at += 1) {
    if (text[at] === '\n' || text[at] === '\r') {
      count += 1;
      at += breakAt(text, at) - 1;
    }
  }
  return count;
}

/** The separator that cuts the first lines into the most values, of those that cut them alike; a comma when nothing tells. */
export async function detectSeparator(head: string, whole: boolean): Promise<Separator> {
  let best: { separator: Separator; score: number } = { separator: ',', score: 1 };
  for (const separator of SEPARATORS) {
    const widths: number[] = [];
    for (let start = 0; start < head.length && widths.length < 20; ) {
      const read = readRecord(head, start, separator, whole);
      if (read === null) break;
      if (read.cells) widths.push(read.cells.length);
      start = read.end;
    }
    const width = widths[0] ?? 1;
    const alike = widths.filter((other) => other === width).length / Math.max(1, widths.length);
    if (width > 1 && width * alike > best.score) best = { separator, score: width * alike };
  }
  return best.separator;
}
