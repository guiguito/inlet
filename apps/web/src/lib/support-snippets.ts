/**
 * What Channels shows to put support in an application (Customer Support 5.1, 8.1), written against
 * `inlet-sdk/support` as `packages/sdk/README.md` "# Customer support" documents it. Every entry, option and
 * call below must exist: `packages/sdk/test/support-snippets.test.ts` compiles them against the built SDK.
 */

export type SupportSnippet = { runtime: string; code: string; note?: string };

/** Asks the application's backend, which knows who is signed in. */
const getUserToken = (from: string) => `// Asks your backend who is signed in.
async function getUserToken() {
  const answer = await fetch(${from});
  if (answer.status === 401) return null; // nobody is signed in
  if (!answer.ok) throw new Error('No token.'); // messages wait, and it is asked for again
  return (await answer.json()).token as string;
}
`;
const SAME_ORIGIN = "'/support-token', { method: 'POST' }";
/** Outside a page there is no cookie: the application says who it is as it does in its other requests. */
const ELSEWHERE = "'https://app.example.com/support-token', { method: 'POST', headers: sessionHeaders() }";

const signing = (indent = '') =>
  `
// The module keeps who is signed in in memory only. Say it at every start, as soon as your app knows: whoever still is
// signed in counts as nobody until then, and does not find their conversations.
if (currentUser) onSignedIn(currentUser);
else onSignedOut();

// Say it at every sign-in and every sign-out too, or the next person on this device could read what the last one wrote.
function onSignedIn(user: { id: string | number }) {
  client.setUserId(String(user.id)); // the ID the token is made for
}
function onSignedOut() {
  client.setUserId(null);
}
`.replace(/^(?=.)/gm, indent);

const WRITE = `
// Your "Write to us" screen. The module draws nothing: draw the entries with your own components.
function write(text: string) {
  const conversation = client.openConversation({ text });
  const stop = conversation.subscribe(() => draw(conversation.getSnapshot().entries));
  return () => {
    stop(); // no longer shown
    conversation.release();
  };
}`;

export function supportSnippets(options: { baseUrl: string; publishableKey: string; databaseId: string; signIn: boolean }): SupportSnippet[] {
  const { signIn } = options;
  const config = (lines: string[], indent = '  ') =>
    [`baseUrl: '${options.baseUrl}',`, `publishableKey: '${options.publishableKey}',`, `databaseId: '${options.databaseId}',`, ...lines, ...(signIn ? ['getUserToken,'] : [])].map((line) => `${indent}${line}`).join('\n');
  /** The imports, what asks for the token, the client, who signs in, and the first message. */
  const whole = (imports: string, lines: string[], from = ELSEWHERE) => `${imports}

${signIn ? `${getUserToken(from)}\n` : ''}const client = support.init({
${config(lines)}
});
${signIn ? signing() : ''}${WRITE}`;

  return [
    {
      runtime: 'Browser',
      code: whole("import * as support from 'inlet-sdk/support/browser';", ["app: { version: '1.4.2' },"], SAME_ORIGIN),
    },
    {
      runtime: 'React Native',
      note: 'React Native 0.74 or later. The modules are passed in; the entry imports nothing. AsyncStorage is not encrypted: where that matters, give a store that is.',
      code: whole(
        `import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import * as support from 'inlet-sdk/support/react-native';`,
        ["app: { version: '1.4.2' },", 'Platform,', 'AppState,', 'store: AsyncStorage,'],
      ),
    },
    {
      runtime: 'Electron main',
      note: `The main process has the one client, with the key and what waits${signIn ? ', and signs people in and out' : ''}. The windows need the next snippet too.`,
      code: `// main.ts
import { app } from 'electron';
import { installElectronMain } from 'inlet-sdk/support/electron';

${signIn ? `${getUserToken(ELSEWHERE)}\n` : ''}app.whenReady().then(async () => {
  const client = await installElectronMain({
${config([], '    ')}
  });
  createWindow();
${signIn ? signing('  ') : ''}});`,
    },
    {
      runtime: 'Electron renderer',
      note: 'A window has no key and makes no request. The preload script is required; keep context isolation on and expose only the two support channels.',
      code: `// preload.ts, with contextIsolation on
import { contextBridge, ipcRenderer } from 'electron';

// Only the support module's two channels: the page must not reach your other IPC handlers.
contextBridge.exposeInMainWorld('inletSupport', {
  send: (channel: string, message: unknown) => {
    if (channel === 'inlet:support') ipcRenderer.send(channel, message);
  },
  on: (channel: string, listener: (payload: unknown) => void) => {
    if (channel === 'inlet:support:state') ipcRenderer.on(channel, (_event, payload) => listener(payload));
  },
});

// renderer.ts
import { createElectronRenderer } from 'inlet-sdk/support/electron-renderer';

const client = createElectronRenderer(); // once per page
${WRITE}`,
    },
    {
      runtime: 'Node',
      note: 'For a command-line tool or a desktop application without Electron, used by one person. A backend is not one: it writes in its users’ names with a secret key and the HTTP API.',
      code: whole("import * as support from 'inlet-sdk/support/node';", ["app: { version: '1.4.2' },", "persistenceDir: '/path/to/app-data/inlet',"]),
    },
    {
      runtime: 'Any other runtime',
      note: 'The core entry, for a runtime with fetch. It keeps what waits in memory, or in the store you give it.',
      code: whole("import * as support from 'inlet-sdk/support';", ["app: { version: '1.4.2' },"]),
    },
  ];
}

/** FD-036: the one route a backend adds. The secret key stays there. */
export function userTokenRoute({ baseUrl, projectId }: { baseUrl: string; projectId: string }): SupportSnippet[] {
  const address = `${baseUrl}/v1/projects/${projectId}/user-tokens`;
  return [
    {
      runtime: 'Node',
      note: 'With Express, where server is your application. The user comes from your session, never from the request. The user ID is a text, and a name has at most 100 characters. Send only an address your product has checked: your team sees it as given by your backend.',
      code: `server.post('/support-token', requireSignIn, async (request, response) => {
  try {
    const answer = await fetch('${address}', {
      method: 'POST',
      headers: { authorization: \`Bearer \${process.env.INLET_SECRET_KEY}\`, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: String(request.user.id), email: request.user.email || undefined, name: request.user.name?.slice(0, 100) }),
    });
    if (!answer.ok) throw new Error(\`Inlet answered \${answer.status}.\`);
    const { token } = await answer.json();
    response.json({ token });
  } catch (error) {
    console.error(error);
    response.sendStatus(502);
  }
});`,
    },
    {
      runtime: 'curl',
      note: 'What to ask from any other language. The address and the name may be left out. The answer holds the token, valid for one hour.',
      code: `curl -s -X POST "${address}" \\
  -H "Authorization: Bearer $INLET_SECRET_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"userId": "user_42", "email": "ana@example.com", "name": "Ana"}'`,
    },
  ];
}
