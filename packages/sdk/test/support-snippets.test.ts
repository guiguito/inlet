import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transformSync } from 'esbuild';
import { expect, it, vi } from 'vitest';
import { supportSnippets, userTokenRoute } from '../../../apps/web/src/lib/support-snippets.js';
import * as support from '../src/support/browser.js';
import { DATABASE, FakeSupport, KEY, resetSupportSlots } from './support-helpers.js';

/**
 * Customer Support 5.1 and 8.1, Channels: every snippet it shows, for people who sign in and for people who do
 * not, compiles against the built package's types, as `config-snippets.test.ts` does. `electron`, `react-native`
 * and the application's own functions are declared; the SDK's types are the real ones, resolved through `exports`.
 */
const AMBIENT = `
declare module 'electron' {
  export const app: { whenReady(): Promise<void>; getVersion(): string; getName(): string };
  export const contextBridge: { exposeInMainWorld(key: string, api: unknown): void };
  export const ipcRenderer: { send(channel: string, ...args: unknown[]): void; on(channel: string, listener: (event: unknown, ...args: any[]) => void): void };
}
declare module 'react-native' {
  export const Platform: { OS: 'ios' | 'android'; Version: number | string; constants: { Release?: string } };
  export const AppState: { addEventListener(type: 'change', listener: (state: string) => void): { remove(): void } };
}
declare module '@react-native-async-storage/async-storage' {
  const AsyncStorage: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void>; removeItem(key: string): Promise<void> };
  export default AsyncStorage;
}
declare function createWindow(): void;
declare const currentUser: { id: string | number } | null;
declare function sessionHeaders(): Record<string, string>;
declare function draw(entries: { text: string; status: 'sending' | 'sent' | 'failed' }[]): void;
type SignedIn = { user: { id: number; email: string; name: string } };
type Answer = { json(body: unknown): void; sendStatus(status: number): void };
declare const server: { post(path: string, before: unknown, handler: (request: SignedIn, response: Answer) => Promise<void>): void };
declare const requireSignIn: unknown;
declare const process: { env: Record<string, string | undefined> };
`;

const RUNTIMES = ['Browser', 'React Native', 'Electron main', 'Electron renderer', 'Node', 'Any other runtime'];
const given = { baseUrl: 'https://inlet.example.com', publishableKey: 'ipk_placeholder', databaseId: 'sup_placeholder' };

it('says who signs in only where people do', () => {
  const [anonymous, signedIn] = [supportSnippets({ ...given, signIn: false }), supportSnippets({ ...given, signIn: true })];
  expect(anonymous.map(({ runtime }) => runtime)).toEqual(RUNTIMES);
  expect(signedIn.map(({ runtime }) => runtime)).toEqual(RUNTIMES);
  for (const { code } of anonymous) expect(code).not.toMatch(/getUserToken|setUserId/);
  for (const { runtime, code } of signedIn) {
    // A window signs nobody in: main does (SU-169).
    if (runtime === 'Electron renderer') expect(code).not.toMatch(/getUserToken|setUserId/);
    else for (const part of ['getUserToken', 'if (currentUser) onSignedIn(currentUser);', 'else onSignedOut();', 'setUserId(String(user.id))', 'setUserId(null)']) expect(code, runtime).toContain(part);
  }
  // A secret key is read from the environment, and is in no snippet for an application.
  const route = userTokenRoute({ baseUrl: given.baseUrl, projectId: 'prj_placeholder' });
  for (const { code } of route) expect(code).toContain('/v1/projects/prj_placeholder/user-tokens');
  for (const { code } of signedIn) expect(code).not.toMatch(/SECRET|isk_/);
});

it('knows a person who is still signed in when the page loads again', async () => {
  const inlet = new FakeSupport();
  const disk = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => void disk.set(key, value), removeItem: (key: string) => void disk.delete(key), key: (at: number) => [...disk.keys()][at] ?? null, get length() { return disk.size; } });
  // The page's own backend, then Inlet.
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => (String(url) === '/support-token' ? Response.json({ token: inlet.token('42') }) : inlet.fetch(url as never, options as never)));
  const [{ code }] = supportSnippets({ baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, signIn: true }) as [{ code: string }];
  const pasted = transformSync(code.replace(/^import .*$/m, ''), { loader: 'ts' }).code;
  const load = (currentUser: { id: number } | null) => {
    resetSupportSlots(); // a page that loads has nothing in memory
    return new Function('support', 'currentUser', 'draw', `${pasted}\nreturn { client, write };`)(support, currentUser, () => {}) as { client: support.SupportClient; write(text: string): () => void };
  };
  try {
    const first = load({ id: 42 });
    const close = first.write('The export stays empty.');
    await vi.waitFor(() => expect(inlet.stored).toHaveLength(1));
    close();
    first.client.close();
    disk.clear(); // as on another device: only who they are leads to the conversation

    const again = load({ id: 42 });
    await again.client.refresh();
    expect(again.client.getSnapshot().conversations.map(({ subject }) => subject)).toEqual(['The export stays empty.']);
    again.client.close();
  } finally {
    vi.unstubAllGlobals();
    resetSupportSlots();
  }
});

it('compiles every snippet of Channels against the built inlet-sdk types', () => {
  const sdk = resolve(import.meta.dirname, '..');
  // `npm test` builds `@inlet/shared` but not this package; the declarations are the build's.
  if (!existsSync(join(sdk, 'dist/support/index.d.ts'))) execFileSync('node', ['build.mjs'], { cwd: sdk, stdio: 'pipe' });
  const dir = mkdtempSync(join(tmpdir(), 'inlet-support-snippets-'));
  try {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(sdk, join(dir, 'node_modules/inlet-sdk'), 'dir');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'ambient.d.ts'), AMBIENT);
    const snippets = [
      ...supportSnippets({ ...given, signIn: false }),
      ...supportSnippets({ ...given, signIn: true }),
      ...userTokenRoute({ baseUrl: given.baseUrl, projectId: 'prj_placeholder' }).filter(({ runtime }) => runtime !== 'curl'),
    ];
    const files = snippets.map(({ code }, index) => {
      const file = `snippet-${index}.ts`;
      writeFileSync(join(dir, file), `${code}\nexport {};\n`);
      return file;
    });
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2022', 'DOM'], types: [], strict: true, noEmit: true, skipLibCheck: true, preserveSymlinks: true },
        files: ['ambient.d.ts', ...files],
      }),
    );
    try {
      execFileSync('npx', ['tsc', '-p', dir], { cwd: sdk, stdio: 'pipe' });
    } catch (error) {
      const output = String((error as { stdout?: Buffer }).stdout ?? error);
      throw new Error(`A snippet does not compile against inlet-sdk:\n${output}\n${files.map((file, index) => `--- ${file}: ${snippets[index]!.runtime}`).join('\n')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
