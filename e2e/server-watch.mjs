/**
 * Loaded into the server under test (`node --import`), by scripts/e2e-server.mjs and nothing else. When the server stands still for more than a second it says
 * what did: its own thread, with where the code was; its pool of threads; or the disk. A test that fails by a time limit names none of them.
 */
import { open, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isMainThread, Worker } from 'node:worker_threads';

const say = (what) => process.stderr.write(`[watch] ${new Date().toISOString()} ${what}\n`);

if (isMainThread) {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  setInterval(() => Atomics.add(beat, 0, 1), 100).unref();
  new Worker(new URL(import.meta.url), { workerData: beat, execArgv: [], stderr: false }).unref();

  const timed = (what, work) => {
    let isUnderWay = false;
    setInterval(async () => {
      if (isUnderWay) return;
      isUnderWay = true;
      const from = performance.now();
      await work().catch(() => undefined);
      const ms = Math.round(performance.now() - from);
      if (ms > 1_000) say(`${what} took ${ms} ms`);
      isUnderWay = false;
    }, 500).unref();
  };
  timed('the pool of threads', () => stat(tmpdir()));
  const file = await open(path.join(tmpdir(), `inlet-watch-${process.pid}`), 'w');
  timed('the disk', async () => {
    await file.write('x', 0);
    await file.sync();
  });
} else {
  const { workerData: beat } = await import('node:worker_threads');
  const { Session } = await import('node:inspector');
  const session = new Session();
  session.connectToMainThread();
  session.on('Debugger.paused', ({ params }) => {
    say(`the thread was in ${params.callFrames.slice(0, 12).map(({ functionName, url, location }) => `${functionName || '?'} ${url.split('/').slice(-3).join('/')}:${location.lineNumber + 1}`).join(' < ')}`);
    session.post('Debugger.resume');
    session.post('Debugger.disable');
  });
  let [last, since, isSaid] = [-1, performance.now(), false];
  setInterval(() => {
    const now = Atomics.load(beat, 0);
    const still = performance.now() - since;
    if (now !== last) {
      if (isSaid) say(`the thread stood still for ${Math.round(still)} ms`);
      [last, since, isSaid] = [now, performance.now(), false];
    } else if (still > 1_000 && !isSaid) {
      isSaid = true;
      session.post('Debugger.enable');
      session.post('Debugger.pause');
    }
  }, 50);
}
