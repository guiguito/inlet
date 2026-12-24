import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The function docs/EMAIL.md gives a reader to paste, taken from there, so that what is documented is what is proven. */
const documented = /^function verify[\s\S]*?^}$/m.exec(readFileSync(new URL('../../../../docs/EMAIL.md', import.meta.url), 'utf8'))![0];
export const verify = new Function('createHmac', 'timingSafeEqual', `${documented}; return verify;`)(createHmac, timingSafeEqual) as (secret: string, headers: IncomingHttpHeaders, rawBody: string) => boolean;

export type Received = { path: string; headers: IncomingHttpHeaders; raw: string; body: { id: string; event: string; occurredAt: string; databaseId: string; data: Record<string, unknown> } };

/** The program at the other end of a webhook. `answer` is what a test makes of it; it takes everything by default. */
export class Receiver {
  received: Received[] = [];
  /** Requests under way now, and the most there were. */
  open = 0;
  most = 0;
  answer: (response: ServerResponse, request: Received) => void = (response) => void response.end('ok');
  private server!: Server;
  origin = '';

  async start(port = 0): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      this.most = Math.max(this.most, (this.open += 1));
      response.on('close', () => (this.open -= 1));
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const one = { path: request.url!, headers: request.headers, raw, body: JSON.parse(raw) as Received['body'] };
        this.received.push(one);
        this.answer(response, one);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    this.received = [];
    this.most = 0;
    this.answer = (response) => void response.end('ok');
  }

  events = (path?: string): string[] => this.received.filter((one) => path === undefined || one.path === path).map(({ body }) => body.event);
}
