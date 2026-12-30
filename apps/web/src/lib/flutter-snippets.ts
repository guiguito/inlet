/**
 * The Flutter snippet of each Integrate place (Flutter SDK PRD FL-093, section 8), consent first as UX Analytics AN-186 says.
 * Written against `packages/inlet_flutter` (support: against FL-084 to FL-086 and `inlet-sdk`'s calls). `npm run godot:examples`
 * writes them to packages/godot/tests/examples/flutter-snippets.json, which the Flutter SDK's tests run, and
 * `godot-examples.test.ts` fails when the two differ. Also what the Integrate tab and the crash page show of Flutter besides.
 */

export type FlutterSnippet = { runtime: 'Flutter'; code: string; note: string };

const NOTE = 'Add the package with flutter pub add inlet_flutter (Flutter 3.41 or later), and let Android and macOS reach the network as its README says. On the web, make Flutter’s binding inside app if you make one.';

type Target = { baseUrl: string; publishableKey: string; databaseId: string };

function snippet(options: Target, parts: { module: string; imports?: string; app?: string; after: string }): FlutterSnippet {
  return {
    runtime: 'Flutter',
    note: NOTE,
    code: `import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
${parts.imports ?? ''}
void main() {
  Inlet.init(
    baseUrl: '${options.baseUrl}',
    // A project of its own for your debug runs: kDebugMode ? 'ipk_of_that_project' : '${options.publishableKey}', and its database IDs alike.
    publishableKey: '${options.publishableKey}',
    release: const InletRelease('1.4.0'), // the version of your application
    ${parts.module},
    app: ${parts.app ?? '() => runApp(const MyApp())'},
  );
}

${parts.after}
`,
  };
}

export const flutterCrashSnippet = (options: Target) =>
  snippet(options, {
    module: `crash: const CrashOptions(databaseId: '${options.databaseId}')`,
    after: `// What nobody catches is captured by itself. What you catch, say so. Messages arrive as
// <redacted> unless you choose another redaction: see the README.
void importCount(String text) {
  try {
    int.parse(text);
  } on FormatException catch (error, stackTrace) {
    Inlet.crash.captureException(error, stackTrace: stackTrace);
  }
}`,
  });

export const flutterAnalyticsSnippet = (options: Target) =>
  snippet(options, {
    module: `analytics: const AnalyticsOptions(databaseId: '${options.databaseId}', enabled: false)`,
    after: `// Nothing is counted until the person agrees. Connect your Yes button to this, and call it at
// later starts, inside app, only if your application kept that yes.
void onConsent() => Inlet.analytics.setEnabled(true);

// The way back: it deletes the installation ID, and what waits.
void onWithdraw() => Inlet.analytics.setEnabled(false, forget: true);

// Anywhere in your application: nothing is sent while analytics is off.
void onCheckout() => Inlet.analytics.track('checkout_completed', params: {'plan': 'pro'});`,
  });

export const flutterConfigSnippet = (options: Target) =>
  snippet(options, {
    imports: `import 'inlet_config_defaults.dart'; // "Defaults for your code"\n`,
    module: `config: const ConfigOptions(databaseId: '${options.databaseId}', defaults: configDefaults, installationId: false)`,
    app: `() async {
      WidgetsFlutterBinding.ensureInitialized(); // inside app, as a web application needs
      await Inlet.config.ready(timeout: const Duration(milliseconds: 1500));
      runApp(const MyApp());
    }`,
    after: `bool get showsNewCheckout => Inlet.config.getBoolean('new_checkout');

// In your consent callback, once the person agrees:
void onConsent() => Inlet.config.setInstallationIdEnabled(true);`,
  });

export const flutterFeedbackSnippet = (options: Target) =>
  snippet(options, {
    module: `feedback: const FeedbackOptions(databaseId: '${options.databaseId}')`,
    after: `// The package draws nothing: show session.snapshot with a ValueListenableBuilder.
Future<void> send(String questionId, String words) async {
  final made = await Inlet.feedback.createSession();
  final session = made.value;
  if (session == null) return; // made.error!.code says why
  session.setAnswer(questionId, {'value': words});
  await session.submit();
  session.dispose();
}`,
  });

export function flutterSupportSnippet(options: Target & { signIn: boolean }): FlutterSnippet {
  const token = options.signIn ? ', getUserToken: getUserToken' : '';
  const signing = options.signIn
    ? `// Ask your backend, which holds the secret key: the token, null when nobody is signed in,
// and throw when you could not get one.
Future<String?> getUserToken() async => null;

// At every start, as soon as you know, and at every sign-in and sign-out.
void onSignedIn(String userId) => Inlet.setUserId(userId);
void onSignedOut() => Inlet.reset();

`
    : '';
  return snippet(options, {
    module: `support: const SupportOptions(databaseId: '${options.databaseId}'${token})`,
    after: `${signing}// The package draws nothing: you draw the snapshot. A ValueListenableBuilder stops listening as your
// screen is left, and nothing more is asked for then. Call conversation.release() there too.
class Messages extends StatelessWidget {
  const Messages(this.conversation, {super.key});

  final Conversation conversation;

  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
    valueListenable: conversation.snapshot,
    builder: (context, now, _) => Column(children: [for (final entry in now.entries) Text(entry.text)]),
  );
}

// A first message, which opens a conversation. conversation.send(text) writes the next ones.
Conversation write(String text) => Inlet.support.openConversation(text: text);`,
  });
}

/** A string literal of Dart: no `$` is read in it, and nothing in it is hidden or turns the text around. */
function dartString(text: string): string {
  const named: Record<string, string> = { '\\': '\\\\', "'": "\\'", $: '\\$', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
  return `'${text.replace(/[\\'$\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff\p{Cs}]/gu, (found) => {
    const code = found.charCodeAt(0);
    if (named[found]) return named[found];
    return code >= 0xd800 && code <= 0xdfff ? `\\u${code.toString(16).toUpperCase()}` : `\\u{${code.toString(16)}}`;
  })}'`;
}

function dartValue(value: unknown, indent: string): string {
  if (typeof value === 'string') return dartString(value);
  // A whole number past 2^53 has no literal of an int that every build of Dart takes.
  if (typeof value === 'number') return Number.isSafeInteger(value) || /[.e]/.test(String(value)) ? String(value) : `${value}.0`;
  if (value === null || typeof value !== 'object') return String(value);
  const inner = `${indent}  `;
  const list = Array.isArray(value);
  const rows = list ? value.map((one) => dartValue(one, inner)) : Object.entries(value).map(([key, one]) => `${dartString(key)}: ${dartValue(one, inner)}`);
  // An empty literal would be of `dynamic`.
  if (rows.length === 0) return list ? '<Object?>[]' : '<String, Object?>{}';
  return `${list ? '[' : '{'}\n${rows.map((row) => `${inner}${row},\n`).join('')}${indent}${list ? ']' : '}'}`;
}

/** FL-071, section 8: the defaults of a config database (the export's `format=defaults`) as a constant map of Dart. */
export function dartDefaults(values: Record<string, unknown>): string {
  return `// Generated by Inlet from a config template. Pass \`configDefaults\` as \`defaults\` to ConfigOptions.

const Map<String, Object?> configDefaults = ${Object.keys(values).length === 0 ? '{}' : dartValue(values, '')};
`;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * FL-052: the trace for Dart's decoder that a report of a build without names has in its context, and the context without it.
 * Null where the context has none, or a `flutter` of the application's own.
 */
export function flutterTrace(context: unknown): { trace: string; rest: Record<string, unknown> } | null {
  if (!isObject(context) || !isObject(context.flutter)) return null;
  const { trace, ...build } = context.flutter;
  if (typeof trace !== 'string' || !trace.startsWith('***') || Object.keys(build).some((key) => key !== 'buildId' && key !== 'architecture')) return null;
  const { flutter: _ours, ...others } = context;
  return { trace, rest: Object.keys(build).length > 0 ? { flutter: build, ...others } : others };
}
