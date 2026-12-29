import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dnsLookups } from '../../src/services/email/domain-inspection.js';

/** A DNS server a test fills in, over UDP and, for answers that do not fit, TCP. Names it does not know do not exist. */

/** `MX`: a host, or `20 host` for another priority than 10. `.` is that of a domain that takes no mail (RFC 7505). */
type Records = { TXT?: string[]; MX?: string[]; CNAME?: string; SOA?: true };
const TYPES = { CNAME: 5, SOA: 6, MX: 15, TXT: 16 } as const;
const [NXDOMAIN, SERVFAIL] = [3, 2];

const encodeName = (name: string): Buffer => Buffer.concat([...name.split('.').filter(Boolean).map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')])), Buffer.from([0])]);
const chunks = (text: string): Buffer => {
  const bytes = Buffer.from(text, 'latin1');
  const parts: Buffer[] = [];
  for (let at = 0; at === 0 || at < bytes.length; at += 255) parts.push(Buffer.from([Math.min(255, bytes.length - at)]), bytes.subarray(at, at + 255));
  return Buffer.concat(parts);
};

export class FakeDns {
  zone = new Map<string, Records | 'silent' | 'broken'>();
  /** `TXT example.com`, in the order asked. */
  asked: string[] = [];
  private udp: UdpSocket | null = null;
  private tcp: Server | null = null;

  /** On a port of its own, which inspections use from now on. */
  async start(at = 0): Promise<this> {
    const tcp = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.on('data', (data) => {
        const answer = this.answer(data.subarray(2), 65_000);
        if (answer) socket.write(Buffer.concat([Buffer.from([answer.length >> 8, answer.length & 255]), answer]));
      });
    });
    await new Promise<void>((resolve) => tcp.listen(at, '127.0.0.1', resolve));
    const { port } = tcp.address() as AddressInfo;
    const udp = createSocket('udp4');
    udp.on('message', (message, from) => {
      const answer = this.answer(message, 1_200);
      if (answer) udp.send(answer, from.port, from.address);
    });
    await new Promise<void>((resolve) => udp.bind(port, '127.0.0.1', resolve));
    Object.assign(this, { udp, tcp });
    dnsLookups.servers = [`127.0.0.1:${port}`];
    return this;
  }
  async stop(): Promise<void> {
    dnsLookups.servers = ['127.0.0.1:9'];
    this.udp?.close();
    await new Promise((resolve) => (this.tcp ? this.tcp.close(resolve) : resolve(null)));
  }

  set(name: string, records: Records | 'silent' | 'broken'): this {
    const known = this.zone.get(name);
    this.zone.set(name, typeof records === 'object' && typeof known === 'object' ? { ...known, ...records } : records);
    return this;
  }

  private answer(query: Buffer, most: number): Buffer | null {
    const labels: string[] = [];
    let at = 12;
    for (let length = query[at]!; length > 0; length = query[at]!) {
      labels.push(query.toString('latin1', at + 1, at + 1 + length));
      at += 1 + length;
    }
    const question = query.subarray(12, at + 5);
    const type = Object.entries(TYPES).find(([, code]) => code === query.readUInt16BE(at + 1))?.[0] as keyof typeof TYPES | undefined;
    let name = labels.join('.').toLowerCase();
    this.asked.push(`${type} ${name}`);
    const rows: Buffer[] = [];
    const add = (owner: string, kind: keyof typeof TYPES, data: Buffer) => {
      const head = Buffer.alloc(10);
      head.writeUInt16BE(TYPES[kind], 0);
      head.writeUInt16BE(1, 2);
      head.writeUInt32BE(60, 4);
      head.writeUInt16BE(data.length, 8);
      rows.push(encodeName(owner), head, data);
    };
    let found = this.zone.get(name);
    let count = 0;
    // A resolver follows an alias itself.
    for (let hops = 0; hops < 5 && typeof found === 'object' && found.CNAME && type !== 'CNAME'; hops += 1) {
      add(name, 'CNAME', encodeName(found.CNAME));
      count += 1;
      name = found.CNAME;
      found = this.zone.get(name);
    }
    if (found === 'silent') return null;
    if (typeof found === 'object' && type) {
      const data = type === 'TXT' ? (found.TXT ?? []).map(chunks) : type === 'MX' ? (found.MX ?? []).map((record) => { const [host = '', priority = '10'] = record.split(' ').reverse(); return Buffer.concat([Buffer.from([0, Number(priority)]), encodeName(host)]); }) : type === 'CNAME' ? (found.CNAME ? [encodeName(found.CNAME)] : []) : found.SOA ? [Buffer.concat([encodeName('ns.example'), encodeName('root.example'), Buffer.alloc(20)])] : [];
      for (const one of data) add(name, type, one);
      count += data.length;
    }
    const header = (flags: number, answers: number) => {
      const head = Buffer.alloc(12);
      query.copy(head, 0, 0, 2);
      head.writeUInt16BE(flags, 2);
      head.writeUInt16BE(1, 4);
      head.writeUInt16BE(answers, 6);
      return head;
    };
    const code = found === 'broken' ? SERVFAIL : found === undefined && count === 0 ? NXDOMAIN : 0;
    const whole = Buffer.concat([header(0x8180 | code, count), question, ...rows]);
    // Truncated: ask again over TCP.
    return whole.length > most ? Buffer.concat([header(0x8380, 0), question]) : whole;
  }
}
