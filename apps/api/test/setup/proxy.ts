import { connect, createServer, type Server, type Socket } from 'node:net';

/** A TCP proxy in front of a service the other test runs use too, so that a test can take it away without stopping it. */
export class Proxy {
  port = 0;
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  /** `lose`: what is asked arrives, and its answer never comes back. `hang`: nothing arrives, and nobody says so. */
  mode: 'open' | 'lose' | 'hang' = 'open';

  constructor(private readonly to: number) {}

  async open(): Promise<this> {
    this.mode = 'open';
    this.server = createServer((near) => {
      const far = connect(this.to, '127.0.0.1');
      for (const socket of [near, far]) {
        this.sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('close', () => {
          this.sockets.delete(socket);
          near.destroy();
          far.destroy();
        });
      }
      near.on('data', (data) => this.mode !== 'hang' && far.write(data));
      far.on('data', (data) => (this.mode === 'lose' ? near.destroy() : near.write(data)));
    });
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  /** Connections are cut, and refused from now on. */
  async cut(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }
}
