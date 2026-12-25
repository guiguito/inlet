import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SupportAdapter } from './client.js';
import { over } from './message-store.js';

const LOCK_RETRY_MS = 50;

/**
 * What a client keeps on a disk (Customer Support SU-165), under a directory of its own: the device's secret and the
 * messages that wait, a file each, which only their user can read. The directory is `support` in the one the
 * application gives, whose own rights are left as they are. Two processes of an application may share it.
 *
 * Whatever fails is thrown to the client, which goes on in memory and says so.
 */
export function filesIn(parent: string, timeoutMs = 20_000): Pick<SupportAdapter, 'exclusive'> & ReturnType<typeof over> {
  const dir = join(parent, 'support');
  const lock = join(dir, 'device.lock');
  const pathOf = (name: string) => join(dir, `${encodeURIComponent(name)}.json`);
  const make = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  };
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  };

  /** Whoever holds the lock died, or has had it for longer than a request may take. */
  const isLeft = () => {
    const holder = read(lock);
    if (holder === null) return false;
    try {
      if (Date.now() - statSync(lock).mtimeMs > 7 * timeoutMs) return true;
      process.kill(Number(holder), 0);
      return false;
    } catch (error) {
      return (error as { code?: string }).code === 'ESRCH';
    }
  };

  return {
    ...over({
      keys: () => {
        try {
          return readdirSync(dir).flatMap((file) => (file.endsWith('.json') ? [decodeURIComponent(file.slice(0, -5))] : []));
        } catch {
          return [];
        }
      },
      getItem: (name) => read(pathOf(name)),
      // By renaming, so that whoever reads meanwhile, or after a crash, finds the one before whole.
      setItem: (name, value) => {
        make();
        const staged = `${pathOf(name)}.${process.pid}.tmp`;
        writeFileSync(staged, value, { mode: 0o600 });
        renameSync(staged, pathOf(name));
      },
      removeItem: (name) => rmSync(pathOf(name), { force: true }),
    }),
    /** ponytail: a file made only if there is none. Two that find the same dead holder at the same instant may both pass; a real lock needs a native module. */
    exclusive: async (work) => {
      let mine = false;
      for (let waited = 0; !mine && waited < 7 * timeoutMs; waited += LOCK_RETRY_MS) {
        try {
          make();
          writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
          mine = true;
        } catch (error) {
          // It cannot be written here: nothing is shared either.
          if ((error as { code?: string }).code !== 'EEXIST') break;
          if (isLeft()) rmSync(lock, { force: true });
          else await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
        }
      }
      try {
        return await work();
      } finally {
        if (mine && read(lock) === String(process.pid)) rmSync(lock, { force: true });
      }
    },
  };
}
