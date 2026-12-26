import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import type { SupportAdapter } from './client.js';
import { over } from './message-store.js';
import { secretIn } from './secret.js';
import type { SupportInitOptions } from './types.js';

const LOCK_RETRY_MS = 50;

/** The clients of this process. */
const here = new Set<string>();
/** When the machine started, in seconds. */
const startedAt = () => Math.round(Date.now() / 1000 - uptime());

/**
 * What a client keeps on a disk (Customer Support SU-165), under a directory of its own: the device's secret and the
 * messages that wait, a file each, which only their user can read. The directory is `support` in the one the
 * application gives, whose own rights are left as they are. Two processes of an application may share it.
 *
 * Whatever fails is thrown to the client, which goes on in memory and says so. A file that is there and cannot be read is
 * one of them: taken for none, the secret in it would be replaced, and its conversations lost (`secret.ts`).
 */
export function filesIn(parent: string, options: Pick<SupportInitOptions, 'baseUrl' | 'databaseId' | 'debug' | 'timeoutMs'>): Required<Pick<SupportAdapter, 'exclusive' | 'tab'>> & Pick<ReturnType<typeof over>, 'store'> & ReturnType<typeof secretIn> {
  const { timeoutMs = 20_000 } = options;
  const dir = join(parent, 'support');
  const lock = join(dir, 'device.lock');
  const pathOf = (name: string) => join(dir, `${encodeURIComponent(name)}.json`);
  const make = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  };
  const ifThere = <T>(work: () => T): T | null => {
    try {
      return work();
    } catch (error) {
      // Or its directory is none: nothing can be in it.
      if (['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code!)) return null;
      throw error;
    }
  };
  const read = (path: string) => ifThere(() => readFileSync(path, 'utf8'));

  const id = `${process.pid} ${startedAt()} ${Math.random()}`;

  /** Whoever holds the lock died, or has had it for longer than a request may take. */
  const isLeft = () => {
    try {
      const holder = read(lock);
      if (holder === null) return false;
      if (Date.now() - statSync(lock).mtimeMs > 7 * timeoutMs) return true;
      process.kill(Number(holder), 0);
      return false;
    } catch (error) {
      return (error as { code?: string }).code === 'ESRCH';
    }
  };

  const { store, storage } = over({
    keys: () => (ifThere(() => readdirSync(dir)) ?? []).flatMap((file) => (file.endsWith('.json') ? [decodeURIComponent(file.slice(0, -5))] : [])),
    getItem: (name) => read(pathOf(name)),
    // By renaming, so that whoever reads meanwhile, or after a crash, finds the one before whole.
    setItem: (name, value) => {
      make();
      const staged = `${pathOf(name)}.${process.pid}.tmp`;
      writeFileSync(staged, value, { mode: 0o600 });
      renameSync(staged, pathOf(name));
    },
    removeItem: (name) => rmSync(pathOf(name), { force: true }),
  });
  // Two processes share it: read again each time.
  const secret = secretIn({ get: (name) => storage.read(name), set: (name, value) => storage.write(name, value || null), shared: true }, options);

  return {
    store,
    ...secret,
    // Living: a process with that number, since this start of the machine. ponytail: another one that was given the same number
    // holds the message back until it ends, or for seven days; a file each process keeps fresh, if that is ever seen.
    tab: {
      id,
      lives: (other) => {
        const [pid, started] = other.split(' ').map(Number);
        if (pid === process.pid) return here.has(other);
        try {
          return Math.abs(started! - startedAt()) < 60 && process.kill(pid!, 0);
        } catch {
          return false;
        }
      },
    },
    lifecycle: (client) => {
      here.add(id);
      const stop = secret.lifecycle(client);
      return () => {
        here.delete(id);
        stop();
      };
    },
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
        try {
          if (mine && read(lock) === String(process.pid)) rmSync(lock, { force: true });
        } catch {
          // Taken over once it is old.
        }
      }
    },
  };
}
