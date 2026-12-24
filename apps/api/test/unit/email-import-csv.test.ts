import { describe, expect, it } from 'vitest';
import { csvRow } from '../../src/lib/csv.js';
import { neutralCell, plainCell } from '../../src/services/email/import-cells.js';
import { detectSeparator, NotUtf8, readCsv, readUtf8, RECORD_MAX, type CsvRecord, type Separator } from '../../src/services/email/import-csv.js';

/** The CSV reader of imports (Email PRD EM-017). `INLET_CSV_FUZZ=20000` runs more random files. */
const RUNS = Number(process.env['INLET_CSV_FUZZ'] ?? 1_500);

async function* pieces(text: string, sizes: () => number): AsyncGenerator<string> {
  for (let at = 0; at < text.length; ) {
    const size = Math.max(1, sizes());
    yield text.slice(at, at + size);
    at += size;
  }
}
const read = async (text: string, separator: Separator = ',', size = 1_000_000): Promise<CsvRecord[]> => {
  const found: CsvRecord[] = [];
  for await (const record of readCsv(pieces(text, () => size), separator)) found.push(record);
  return found;
};
const cells = async (text: string, separator?: Separator) => (await read(text, separator)).map((record) => record.cells ?? record.error);

let state = 1;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const text = (alphabet: string[], most: number) => Array.from({ length: Math.floor(random() * most) }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');

describe('reading CSV (EM-017)', () => {
  it('reads quoted separators, quotes, line breaks and accents as written', async () => {
    expect(await cells('address,company\r\nada@example.com,"Müller, Söhne ""& Co"""\r\nbob@example.com,"two\r\nlines"\r\n')).toEqual([['address', 'company'], ['ada@example.com', 'Müller, Söhne "& Co"'], ['bob@example.com', 'two\r\nlines']]);
    expect(await cells('a;"b;c";d\n', ';')).toEqual([['a', 'b;c', 'd']]);
    expect(await cells('a\t"b\tc"\t\n', '\t')).toEqual([['a', 'b\tc', '']]);
    expect(await cells('5" pipe,x')).toEqual([['5" pipe', 'x']]);
    expect(await cells('a,b\rc,d\r\r\n\ne,')).toEqual([['a', 'b'], ['c', 'd'], ['e', '']]);
    expect(await cells('""\n"",\n')).toEqual([['', '']]);
    expect(await cells('')).toEqual([]);
  });

  it('counts lines as an editor does, through quoted line breaks and empty lines', async () => {
    expect((await read('a\n\n"b\nb"\r\nc\rd')).map((record) => record.line)).toEqual([1, 3, 5, 6]);
  });

  it('reports a mistake in the quoting at its line and goes on with the next', async () => {
    const found = await read('a,b\n"x"y,1\nc,d\n"never closed,2\ne,f\ng,h\n');
    expect(found.map((record) => [record.line, record.cells ?? 'error'])).toEqual([[1, ['a', 'b']], [2, 'error'], [3, ['c', 'd']], [4, 'error'], [5, ['e', 'f']], [6, ['g', 'h']]]);
    expect(found[1]!.error).toContain('closing quote');
    expect(found[3]!.error).toContain('never closed');
  });

  it('gives up a line of more than 1 MB, or a quote left open that long, and reads what follows', async () => {
    const long = `a,b\n"${'x'.repeat(1_000)}\n${'c,d\n'.repeat(300_000)}`;
    const found = await read(long, ',', 65_536);
    expect(found.filter((record) => record.error).map((record) => record.line)).toEqual([2]);
    expect(found).toHaveLength(300_002);
    const wide = await read(`${'y'.repeat(RECORD_MAX * 3)}\r\nz\n`, ',', 65_536);
    expect(wide.map((record) => [record.line, record.cells ?? 'error'])).toEqual([[1, 'error'], [2, ['z']]]);
  });

  it('gives the same records however the file is cut, and back what any writer quoted', async () => {
    const alphabet = ['a', 'é', '😀', ' ', ',', ';', '\t', '"', '\n', '\r', '\r\n', "'", '='];
    for (let run = 0; run < RUNS; run += 1) {
      const rows = Array.from({ length: 1 + Math.floor(random() * 5) }, () => Array.from({ length: 2 + Math.floor(random() * 3) }, () => text(alphabet, 6)));
      const file = rows.map(csvRow).join('\r\n') + (random() < 0.5 ? '\r\n' : '');
      // A separator the writer does not know is in no quotes: only commas here.
      const whole = await read(file);
      expect(whole.map((record) => record.cells), JSON.stringify(file)).toEqual(rows);
      const cut: CsvRecord[] = [];
      for await (const record of readCsv(pieces(file, () => Math.floor(random() * 4)), ',')) cut.push(record);
      expect(cut, JSON.stringify(file)).toEqual(whole);
    }
  });

  it('leaves nothing that runs after a separator, and takes away exactly what it added (EM-143)', () => {
    const alphabet = ['=', '+', '-', '@', '＝', "'", "'", ';', '\t', '\r', '\n', '1', 'a', ',', ' '];
    for (let run = 0; run < RUNS * 4; run += 1) {
      const value = text(alphabet, 9);
      const cell = neutralCell(value);
      expect(plainCell(cell), JSON.stringify(value)).toBe(value);
      if (!/^-?\d+$/.test(value)) expect(cell.split(/[;\t\r\n]/).filter((part) => /^[=+@＝-]/.test(part)), JSON.stringify(value)).toEqual([]);
    }
    expect(['-5', '-0.5', "Jean's", 'a-b', '5;6'].map(neutralCell)).toEqual(['-5', '-0.5', "Jean's", 'a-b', '5;6']);
  });

  it('survives anything: it ends, its lines go up, and no cut changes what it says', async () => {
    const alphabet = ['a', ',', '"', '"', '\n', '\r', 'b'];
    for (let run = 0; run < RUNS; run += 1) {
      const file = text(alphabet, 40);
      const whole = await read(file);
      expect(whole.every((record, i) => i === 0 || record.line > whole[i - 1]!.line), JSON.stringify(file)).toBe(true);
      const cut: CsvRecord[] = [];
      for await (const record of readCsv(pieces(file, () => 1 + Math.floor(random() * 3)), ',')) cut.push(record);
      expect(cut, JSON.stringify(file)).toEqual(whole);
    }
  });

  it('takes time in proportion to the file, whatever its quotes', async () => {
    for (const line of ['"a\n', '"""\n', '""""\n', 'a,"b\n', '"a""\n', ',\n', '"\n']) {
      const file = line.repeat(Math.floor(3_000_000 / line.length));
      const start = performance.now();
      let records = 0;
      for await (const _ of readCsv(pieces(file, () => 65_536), ',')) records += 1;
      expect(performance.now() - start, JSON.stringify(line)).toBeLessThan(5_000);
      expect(records).toBeGreaterThan(0);
    }
  });

  it('finds the separator', async () => {
    expect(await detectSeparator('email;name\nada@example.com;"Lovelace, Ada"\n', true)).toBe(';');
    expect(await detectSeparator('email\tname\nada@example.com\tAda, countess\n', true)).toBe('\t');
    expect(await detectSeparator('email,name\nada@example.com,a;b;c\n', true)).toBe(',');
    expect(await detectSeparator('email\nada@example.com\n', true)).toBe(',');
    expect(await detectSeparator('', true)).toBe(',');
  });

  it('refuses every encoding but UTF-8, and drops the byte-order mark', async () => {
    const decode = async (...chunks: Buffer[]) => {
      let out = '';
      for await (const part of readUtf8((async function* () { yield* chunks; })())) out += part;
      return out;
    };
    const euro = Buffer.from('\uFEFFé€', 'utf8');
    expect(await decode(euro.subarray(0, 2), euro.subarray(2, 6), euro.subarray(6))).toBe('é€');
    await expect(decode(Buffer.from('a\nb\n'), Buffer.from('Andr\u00e9', 'latin1'), Buffer.from('\n'))).rejects.toMatchObject({ line: 3 });
    await expect(decode(Buffer.from('\uFEFFa,b', 'utf16le'))).rejects.toBeInstanceOf(NotUtf8);
    await expect(decode(euro.subarray(0, 4))).rejects.toBeInstanceOf(NotUtf8);
  });
});
