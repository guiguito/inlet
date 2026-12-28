import { crc32 } from 'node:zlib';

/** Files as people attach them, made here so that a test can ask for exactly the bytes it needs. */

/** A ZIP whose entries are stored as they are. */
export function zip(entries: Record<string, string>, comment = ''): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(entries)) {
    const body = Buffer.from(content);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt32LE(crc32(body), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(body.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const entry = Buffer.concat([Buffer.from('PK\x03\x04'), fields, Buffer.from(name), body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), fields, tail, Buffer.from(name)]));
    local.push(entry);
    at += entry.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(central.length, 4);
  end.writeUInt16LE(central.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(at, 12);
  end.writeUInt16LE(comment.length, 16);
  return Buffer.concat([...local, directory, Buffer.from('PK\x05\x06'), end, Buffer.from(comment)]);
}

export const docx = (more: Record<string, string> = {}): Buffer => zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w/>', ...more });

/** An OLE compound file, as Office wrote until 2007, with one stream of each name. */
export function ole(...streams: string[]): Buffer {
  const file = Buffer.alloc(512 * 4, 0xff);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(file);
  file.fill(0, 8, 76);
  file.writeUInt16LE(9, 30);
  file.writeUInt32LE(1, 44);
  file.writeUInt32LE(1, 48);
  file.writeUInt32LE(0, 76);
  // The table of sectors: itself, then the directory, over the two others.
  file.writeUInt32LE(0xfffffffd, 512);
  file.writeUInt32LE(2, 516);
  file.writeUInt32LE(0xfffffffe, 520);
  file.fill(0, 1024);
  for (const [i, name] of ['Root Entry', ...streams].entries()) {
    const at = 1024 + i * 128;
    file.write(name, at, 'utf16le');
    file.writeUInt16LE((name.length + 1) * 2, at + 64);
    file[at + 66] = i === 0 ? 5 : 2;
  }
  return file;
}

export const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
/** What Windows runs, whatever its name. */
export const PROGRAM = Buffer.concat([Buffer.from('MZ\x90\x00\x03'), Buffer.alloc(200)]);

export type Part = { name?: string; type?: string; bytes: Buffer; id?: string; inline?: boolean };
/** An original with these parts after its text. `text` null: none. */
export function mailWith(parts: readonly Part[], { text = 'Here they are.', html, from = 'Ana <ana@example.org>', headers = [] }: { text?: string | null; html?: string; from?: string; headers?: string[] } = {}): Buffer {
  const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from([
    `From: ${from}`, 'Subject: Files', 'Message-ID: <files@example.org>', ...headers, 'Content-Type: multipart/mixed; boundary=b', '',
    ...(text === null ? [] : ['--b', 'Content-Type: text/plain; charset=utf-8', '', text]),
    ...(html === undefined ? [] : ['--b', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', base64(Buffer.from(html))]),
    ...parts.flatMap(({ name, type = 'application/octet-stream', bytes, id, inline }) => [
      '--b', `Content-Type: ${type}`, `Content-Disposition: ${inline ? 'inline' : 'attachment'}${name === undefined ? '' : `; filename="${name.replace(/["\\]/g, '\\$&')}"`}`,
      ...(id === undefined ? [] : [`Content-ID: <${id}>`]), 'Content-Transfer-Encoding: base64', '', base64(bytes),
    ]),
    '--b--', '',
  ].join('\r\n'));
}
