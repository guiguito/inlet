/// The application of `tool/phone.mjs`: what it does comes from the machine that runs the trial, and what it sees goes back to it.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

const _url = String.fromEnvironment('INLET');
const _key = String.fromEnvironment('KEY');
const _host = String.fromEnvironment('TOLD');
/// A simulator takes a debug build alone, which watches no unclean end by itself (FL-046).
const _isWatched = bool.fromEnvironment('UNCLEAN');

/// Which run of the process this is told apart from the one before.
final _run = '$pid-${DateTime.now().microsecondsSinceEpoch}';
final _client = HttpClient()..connectionTimeout = const Duration(seconds: 2);

Future<Object?> _ask(String path, [Object? body]) async {
  try {
    final request = await _client.openUrl(body == null ? 'GET' : 'POST', Uri.parse('$_host$path'));
    if (body != null) request.write(jsonEncode(body));
    final response = await request.close();
    return jsonDecode(await utf8.decodeStream(response));
  } on Object {
    // Without the permission for the network nothing is there.
    return null;
  }
}

Future<void> _tell(String what, [Object? detail]) async => _ask('/told', {'run': _run, 'what': what, 'detail': detail});

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final asked = await _ask('/plan');
  final plan = asked is Map<String, Object?> ? asked : const <String, Object?>{};
  String database(String kind, String fallback) => plan[kind] is String ? plan[kind]! as String : fallback;
  // 9.5: the longest piece of a start is seen where nothing else runs, so `init` waits for the first frames to be over.
  final isMeasured = plan['gap'] == true;
  if (isMeasured) {
    runApp(const _Screen());
    await Future<void>.delayed(const Duration(seconds: 4));
    final idle = await _longestGap(const Duration(seconds: 5), () {});
    unawaited(_longestGap(const Duration(seconds: 8), () {}).then((gap) => _tell('startGap', [idle, gap])));
  }
  Inlet.debugMessages.listen((message) => unawaited(_tell('said', message.text)));
  final watch = Stopwatch()..start();
  Inlet.init(
    baseUrl: _url,
    publishableKey: _key,
    release: InletRelease(plan['version'] is String ? plan['version']! as String : '1.0.0', id: 'test.inlet.phone'),
    // Each report of each trial is counted.
    crash: CrashOptions(databaseId: database('crash', const String.fromEnvironment('CRASH')), dedupe: plan['dedupe'] == true ? const DedupeOptions() : null, uncleanExit: _isWatched ? true : null),
    analytics: AnalyticsOptions(databaseId: database('analytics', const String.fromEnvironment('ANALYTICS'))),
    config: ConfigOptions(databaseId: database('config', const String.fromEnvironment('CONFIG')), defaults: const {'boss_health': 100}),
    feedback: FeedbackOptions(databaseId: database('feedback', const String.fromEnvironment('FEEDBACK'))),
    support: SupportOptions(databaseId: database('support', const String.fromEnvironment('SUPPORT'))),
    app: isMeasured ? () {} : () => runApp(const _Screen()),
  );
  final init = watch.elapsedMicroseconds;
  Inlet.crash.dropped.listen((drop) => unawaited(_tell('dropped', '$drop')));
  Inlet.analytics.dropped.listen((drop) => unawaited(_tell('dropped', '$drop')));
  await _tell('started', {'pid': pid, 'initUs': init});
  await Inlet.config.ready();
  await _tell('ready', {
    'installation': Inlet.analytics.getInstallationId(),
    'session': Inlet.analytics.getSessionId(),
    'bossHealth': Inlet.config.getInt('boss_health'),
  });
  while (true) {
    final command = await _ask('/next');
    if (command case {'do': final String name}) {
      unawaited(_do(name, command));
    }
    await Future<void>.delayed(const Duration(milliseconds: 200));
  }
}

FeedbackSession? _session;

Future<ui.Image> _picture() {
  final recorder = ui.PictureRecorder();
  ui.Canvas(recorder).drawRect(const Rect.fromLTWH(0, 0, 640, 480), Paint()..color = const Color(0xFF336699));
  return recorder.endRecording().toImage(640, 480);
}

class Till {
  static void payOnTap() => throw StateError('quill tapped');
  static void payLater() => throw const FormatException('quill later');
}

Future<void> _do(String name, Map<Object?, Object?> command) async {
  final count = command['n'] is int ? command['n']! as int : 0;
  final text = command['text'] is String ? command['text']! as String : name;
  switch (name) {
    case 'timer':
      Timer(Duration.zero, Till.payLater);
    case 'build':
      _Screen.isBroken.value = true;
    case 'track':
      for (var i = 0; i < count; i += 1) {
        Inlet.analytics.track(text, params: {'i': i});
      }
    case 'capture':
      Inlet.crash.captureMessage(text);
    case 'message':
      // Pictures are never written: a message with one would not outlive its run.
      final talk = Inlet.support.openConversation(text: text, images: [if (command['picture'] == true) await _picture()]);
      talk.snapshot.addListener(() => unawaited(_tell('talk', [for (final entry in talk.snapshot.value.entries) entry.status.name])));
    // A picture makes the intent, without which nothing can wait on the device.
    case 'session':
      final session = _session = (await Inlet.feedback.createSession()).value;
      if (session == null) return _tell('submitted', 'no session');
      session.setAnswer('el_000000000002', {'optionId': 'op_aaaaaaaaaaaa'});
      final picture = await session.addScreenshot('el_000000000006', await _picture());
      await _tell('pictured', picture.error?.code);
    case 'submit':
      if (_session == null) await _do('session', command);
      await _tell('submitted', (await _session?.submit())?.status.name);
    case 'forget':
      Inlet.analytics.setEnabled(false, forget: true);
    case 'enable':
      Inlet.analytics.setEnabled(true);
    case 'ids':
      await _tell('ids', {'installation': Inlet.analytics.getInstallationId()});
    case 'flush':
      await Inlet.flush(timeout: const Duration(seconds: 20));
    case 'close':
      await Inlet.close();
      await _tell('closed');
      exit(0);
    case 'figures':
      await _tell('figures', await _figures());
  }
  await _tell('done', name);
}

/// The longest time for which the main isolate did nothing else, in microseconds, while [work] and what follows it run.
Future<int> _longestGap(Duration time, void Function() work) async {
  final all = Stopwatch()..start();
  final one = Stopwatch()..start();
  var longest = 0;
  var isFirst = true;
  while (all.elapsed < time) {
    await Future<void>.delayed(Duration.zero);
    if (one.elapsedMicroseconds > longest) longest = one.elapsedMicroseconds;
    one.reset();
    if (isFirst) work();
    isFirst = false;
  }
  return longest;
}

/// 9.5: each call, timed: the first, then the median and the longest of the many after it, in microseconds.
Future<Map<String, Object?>> _figures() async {
  Map<String, int> time(int times, void Function(int i) call) {
    final watch = Stopwatch();
    final all = <int>[];
    var first = 0;
    for (var i = 0; i < times; i += 1) {
      watch
        ..reset()
        ..start();
      call(i);
      i == 0 ? first = watch.elapsedMicroseconds : all.add(watch.elapsedMicroseconds);
    }
    all.sort();
    return {'first': first, 'median': all[all.length ~/ 2], 'longest': all.last};
  }

  Object? deep(int depth, Object? Function() at) => depth == 0 ? at() : deep(depth - 1, at);
  final track = time(100, (i) => Inlet.analytics.track('measured', params: {'i': i, 'word': 'door'}));
  final message = time(50, (i) => Inlet.crash.captureMessage('measured $i'));
  // Of one read a thousandth of a microsecond is not seen: a thousand are one.
  final read = time(100, (_) {
    for (var i = 0; i < 1000; i += 1) {
      Inlet.config.getInt('boss_health');
    }
  });
  final error = StateError('quill again');
  final trace = deep(200, () => StackTrace.current)! as StackTrace;
  final repeated = time(200, (_) => Inlet.crash.captureException(error, stackTrace: trace));
  await Inlet.flush();
  await Future<void>.delayed(const Duration(seconds: 3));
  final idle = await _longestGap(const Duration(seconds: 3), () {});
  final flush = await _longestGap(const Duration(seconds: 3), () {
    for (var i = 0; i < 50; i += 1) {
      Inlet.analytics.track('batched', params: {'i': i});
    }
    unawaited(Inlet.flush());
  });
  return {'track': track, 'captureMessage': message, 'configReadOf1000': read, 'repeatedError': repeated, 'idleGap': idle, 'flushOf50Gap': flush};
}

class _Screen extends StatefulWidget {
  const _Screen();

  static final isBroken = ValueNotifier<bool>(false);

  @override
  State<_Screen> createState() => _ScreenState();
}

class _ScreenState extends State<_Screen> {
  var _hides = 0;
  late final AppLifecycleListener _listener;

  @override
  void initState() {
    super.initState();
    // Registered after the SDK's own, so that it is called after it.
    _listener = AppLifecycleListener(
      onHide: () {
        Inlet.analytics.track('put_away');
        // Numbered: what an application says as it is hidden can arrive once it is shown again.
        unawaited(_tell('put_away', _hides += 1));
      },
      onStateChange: (state) => unawaited(_tell('state', state.name)),
    );
  }

  @override
  void dispose() {
    _listener.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Directionality(
    textDirection: TextDirection.ltr,
    child: Column(
      children: [
        Expanded(
          child: GestureDetector(behavior: HitTestBehavior.opaque, onTap: () {
              unawaited(_tell('tapped'));
              Till.payOnTap();
            }, child: const ColoredBox(color: Color(0xFF204060), child: SizedBox.expand())),
        ),
        ValueListenableBuilder<bool>(valueListenable: _Screen.isBroken, builder: (_, isBroken, _) => SizedBox(height: 10, child: isBroken ? const Broken() : null)),
      ],
    ),
  );
}

class Broken extends StatelessWidget {
  const Broken({super.key});

  @override
  Widget build(BuildContext context) => throw ArgumentError('quill built');
}
