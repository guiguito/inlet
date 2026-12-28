import net from 'node:net';

/**
 * A fake clamd that speaks the real INSTREAM protocol, so the client is tested rather
 * than mocked away. That matters here: the protocol is hand-written, and a stub of our
 * own function would prove nothing about whether we frame the chunks correctly.
 */

export type FakeClamd = {
  port: number;
  /** Every payload the scanner streamed, so a test can check what was sent. */
  received: Buffer[];
  close: () => Promise<void>;
};

export async function startFakeClamd(
  /** Null: it hangs up. Undefined: it never answers, and is there all the same. */
  reply: (payload: Buffer) => string | null | undefined,
): Promise<FakeClamd> {
  const received: Buffer[] = [];

  const server = net.createServer((socket) => {
    const chunks: Buffer[] = [];
    let command = '';

    socket.on('data', (data) => {
      chunks.push(data);
      const all = Buffer.concat(chunks);

      if (command === '') {
        const nul = all.indexOf(0);
        if (nul === -1) return;
        command = all.subarray(0, nul).toString('utf8');
        chunks.length = 0;
        chunks.push(all.subarray(nul + 1));
      }

      if (command === 'zPING') {
        socket.end('PONG\0');
        return;
      }

      // Reassemble the length-prefixed stream until the terminating zero length.
      let buffer = Buffer.concat(chunks);
      const payload: Buffer[] = [];
      let offset = 0;
      while (offset + 4 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        if (length === 0) {
          const body = Buffer.concat(payload);
          received.push(body);
          const answer = reply(body);
          if (answer === undefined) return;
          if (answer === null) socket.destroy();
          else socket.end(`${answer}\0`);
          return;
        }
        if (offset + 4 + length > buffer.length) return;
        payload.push(buffer.subarray(offset + 4, offset + 4 + length));
        offset += 4 + length;
      }
      buffer = buffer.subarray(offset);
      chunks.length = 0;
      chunks.push(buffer);
    });

    socket.on('error', () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');

  return {
    port: address.port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
