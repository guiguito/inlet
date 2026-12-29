import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/core.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';
import 'package:inlet_flutter/src/core/text.dart';

import '../support/app.dart';
import '../support/probe_module.dart';

/// What the modules do together, and what the core does for one that is not there.

const _id = '0193f2a4-7c1e-4abc-8def-0123456789ab';

String _ending(String database) => sha256Hex('https://inlet.example $database').substring(0, 16);

/// What a run that died left: reports, submissions, messages and events, each with an installation.
void _leave(FakeDevice device, FakeClock clock, {int reports = 3, int others = 2, int events = 2}) {
  final run = uuidV7(clock.now() - 60000).replaceAll('-', '');
  for (var i = 0; i < reports; i += 1) {
    final id = uuidV4();
    device.values['report-$run-${'$i'.padLeft(6, '0')}_${id.replaceAll('-', '')}-${_ending('cdb_one')}'] = jsonEncode({'envelope': {'eventId': id, 'kind': 'exception', 'installationId': _id, 'exception': {'type': 'E$i', 'message': '', 'handled': true, 'frames': <Object?>[]}}});
  }
  for (var i = 0; i < others; i += 1) {
    final name = uuidV7(clock.now() - 60000 + i).replaceAll('-', '');
    device.values['submission-$run-$name-${_ending('fdb_one')}'] = jsonEncode({'intentId': 'int_$i', 'token': 't', 'payload': {'formVersion': 1, 'answers': <String, Object?>{}}, 'identity': {'installationId': _id}, 'queuedAt': clock.now() - 1000 + i});
    device.values['message-$run-$name-${_ending('sup_one')}'] = jsonEncode({'messageId': uuidV4(), 'owner': '', 'conversation': uuidV4(), 'body': {'text': 'hello', 'installationId': _id}, 'at': clock.now() - 1000 + i, 'pictures': <Object?>[]});
  }
  device.lines['events-$run-q000001-${_ending('adb_one')}'] = [
    for (var i = 0; i < events; i += 1) jsonEncode({'event': {'eventId': uuidV7(clock.now() - 60000), 'timestamp': clock.iso(), 'name': 'e$i', 'installationId': _id, 'app': {'version': '1'}, 'platform': 'linux', 'sdk': {'name': 'x', 'version': '1'}}, 'standard': false}),
  ];
}

void _init({CrashOptions? crash, AnalyticsOptions? analytics, ConfigOptions? config, FeedbackOptions? feedback, SupportOptions? support, String? userId}) => Inlet.init(
  baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1.0.0'), userId: userId,
  crash: crash, analytics: analytics, config: config, feedback: feedback, support: support, app: () {},
);

const _crash = CrashOptions(databaseId: 'cdb_one', installHandlers: false);
const _analytics = AnalyticsOptions(databaseId: 'adb_one');
const _config = ConfigOptions(databaseId: 'cfg_one');
const _feedback = FeedbackOptions(databaseId: 'fdb_one');
const _support = SupportOptions(databaseId: 'sup_one');
void _five() => _init(crash: _crash, analytics: _analytics, config: _config, feedback: _feedback, support: _support);

/// Counts the turns of the event loop while [work] goes on.
int _turn = 0;
Future<void> _counting(Future<void> Function() work) async {
  var isOver = false;
  void count() {
    _turn += 1;
    if (!isOver) Timer.run(count);
  }

  count();
  await work();
  isOver = true;
}

void main() {
  App.binding();
  tearDown(() {
    Inlet.coreForTest.stopListeningForTest();
    Inlet.restartForTest(null);
  });

  test('of a proxy’s 404 while Inlet starts, nothing that waits is lost', () async {
    final app = App();
    _leave(app.device, app.clock);
    app.platform.answer = (ask) => ask.url.path == '/v1/health'
        ? jsonAnswer(200, {'capabilities': ['analytics', 'config', 'support']})
        : HttpAnswer(404, headers: {'content-type': 'text/plain'}, bytes: utf8.encode('404 page not found'));
    final dropped = <Object>[];
    Inlet.crash.dropped.listen(dropped.add);
    Inlet.analytics.dropped.listen(dropped.add);
    _five();
    await app.clock.pass(const Duration(minutes: 4));
    expect(dropped, isEmpty);
    for (final (kind, count) in [('report', 3), ('submission', 2), ('message', 2)]) {
      expect(app.device.values.keys.where((key) => key.startsWith('$kind-')), hasLength(count), reason: kind);
    }
    expect(app.device.lines.values.expand((rows) => rows).join(), allOf(contains('"e0"'), contains('"e1"')));
    app.platform
      ..asked.clear()
      ..answer = null;
  });

  test('a start is one turn of the event loop for each module’s opened and each looked', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final at = <String, List<int>>{};
    Inlet.restartForTest(FakePlatform(device: device), clock: clock, probeOptions: {'probe': const ProbeOptions(databaseId: 'prb_one')}, probes: (core) => [
      for (var i = 0; i < 3; i += 1)
        ProbeModule(core)..during = (what) => (at[what] ??= []).add(_turn),
    ]);
    await _counting(() async {
      _init();
      await settle();
    });
    final all = [...?at['opened'], ...?at['looked']];
    expect(all, hasLength(6));
    expect(all.toSet(), hasLength(6), reason: '$at');
    expect(at['inFront']!.first, greaterThan(at['opened']!.last), reason: 'after all of them were opened');
  });

  test('what is done between two pieces of a start is not lost: a call, a hide, a close', () async {
    for (final turns in [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      final app = App();
      _leave(app.device, app.clock);
      app.platform.answer = null;
      _five();
      for (var i = 0; i < turns; i += 1) {
        await Future<void>.delayed(Duration.zero);
      }
      Inlet.analytics.track('between');
      final id = Inlet.crash.captureMessage('between');
      unawaited(Inlet.close());
      await app.clock.pass(const Duration(seconds: 3));
      final kept = app.device.everything;
      expect(kept, allOf(contains('"between"'), contains(id), contains('"e0"'), contains('int_1')), reason: '$turns');
      expect(app.device.values.keys.where((key) => key.startsWith('run-')), isEmpty, reason: '$turns');
      app.kill();
    }
  });

  test('what a developer would look for is printed: once, in debug and profile, and without a word that was typed', () async {
    final printed = <String>[];
    final before = debugPrint;
    debugPrint = (text, {wrapWidth}) => printed.add('$text');
    addTearDown(() => debugPrint = before);
    for (final mode in BuildMode.values) {
      printed.clear();
      final app = App(platform: 'web');
      app.platform
        ..mode = mode
        ..answer = (_) => jsonAnswer(200, {'capabilities': <String>[]});
      final dropped = <AnalyticsDrop>[];
      Inlet.analytics.dropped.listen(dropped.add);
      Inlet.init(
        baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1.0.0'),
        crash: const CrashOptions(databaseId: 'cdb_one'), analytics: _analytics,
      );
      await app.clock.pass(const Duration(seconds: 1));
      for (var i = 0; i < 2; i += 1) {
        Inlet.analytics.track('paid', params: {'how': BuildMode.debug, 'by': 'Alice'});
        Inlet.analytics.track('paid', params: {'when': DateTime(2026)});
        Inlet.analytics.track('a name');
        Inlet.crash.captureException(StateError('Alice'), stackTrace: StackTrace.fromString('#0      a (package:x/a.dart:1:1)'), context: {'fine': 1, 'mood': Object(), 'by': 'Alice'});
        await app.clock.pass(const Duration(minutes: 2));
      }
      await settle();
      final expected = {
        if (mode == BuildMode.debug) 'Inlet: StateError was not sent: this device reported the same one in the last 24 hours (dedupe).',
        if (mode != BuildMode.release) ...{
          'Inlet: init was not given app. On the web, errors in timers and futures then arrive without their type or message.',
          'Inlet: This Inlet does not serve analytics, or not yet. What waits is kept, and it is asked again every ten minutes.',
          'Inlet: The event "paid" was dropped: invalid_event params.how.',
          'Inlet: The event "a name" was dropped: invalid_event name.',
          'Inlet: the context of a crash report was left out: "mood" is no JSON, or nests too deep.',
        },
      };
      expect(printed.toSet(), expected, reason: mode.name);
      expect(printed, hasLength(expected.length), reason: mode.name);
      expect(dropped.first.toString(), 'AnalyticsDrop(bounds, paid, invalid_event, params.how)');
      final closing = Inlet.close();
      await app.clock.pass(const Duration(seconds: 3));
      await closing;
    }
  });

  test('with app, or without the crash module, nothing is said of it', () async {
    for (final given in [true, false]) {
      final app = App(platform: 'web');
      final said = <String>[];
      final messages = Inlet.debugMessages.listen((message) => said.add(message.text));
      Inlet.init(
        baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1.0.0'),
        crash: given ? const CrashOptions(databaseId: 'cdb_one') : null, config: _config, app: given ? () {} : null,
      );
      await settle();
      expect(said.where((text) => text.contains('given app')), isEmpty);
      await messages.cancel();
      final closing = Inlet.close();
      await app.clock.pass(const Duration(seconds: 3));
      await closing;
    }
  });

  test('flush, called as the application begins, sends what an earlier run left', () async {
    final app = App();
    _leave(app.device, app.clock);
    _five();
    final flushed = Inlet.flush();
    await app.clock.pass(const Duration(seconds: 3));
    await flushed;
    expect(app.names, containsAll(['e0', 'e1']));
  });

  test('the folder is listed a few times, however many modules and dead runs, and a report is read as it is sent', () async {
    final app = App();
    for (var i = 0; i < 10; i += 1) {
      app.clock.wall += 100000;
      _leave(app.device, app.clock, reports: 12);
    }
    app.platform.answer = null;
    app.device
      ..listings = 0
      ..reads.clear();
    _five();
    await settle();
    expect(app.device.listings, lessThan(8));
    expect(app.device.reads.where((key) => key.startsWith('report-')).toSet().length, lessThanOrEqualTo(51));
  });

  test('a module without options is not made, and forget reaches what it left all the same', () async {
    final app = App();
    _leave(app.device, app.clock);
    _init(analytics: _analytics);
    await settle();
    expect(app.core.modules.map((module) => module.name), ['analytics']);
    expect(app.device.everything, contains(_id));
    Inlet.analytics.setEnabled(false, forget: true);
    expect(app.device.everything, isNot(contains(_id)));
    expect(app.device.values.keys.where((key) => key.startsWith('report-') || key.startsWith('submission-') || key.startsWith('message-')), hasLength(7));
  });

  test('one that is asked for without options answers as before, and in its place', () async {
    final app = App();
    _init(config: _config);
    await settle();
    expect(Inlet.crash.captureMessage('a'), '');
    expect(Inlet.support.snapshot.value.conversations, isEmpty);
    expect((await Inlet.feedback.getForm()).error?.code, 'client_closed');
    Inlet.analytics.track('a');
    expect(app.core.modules.map((module) => module.name), ['crash', 'analytics', 'config', 'feedback', 'support']);
    expect(Inlet.crash, same(Inlet.crash));
  });

  test('without the support module a sign-out still takes the secret of the device, and a sign-in what nobody had written', () async {
    final app = App();
    _leave(app.device, app.clock, reports: 0);
    final key = 'support-participant-${_ending('sup_one')}';
    app.device.values[key] = '{"secret":"isp_abc","owner":""}';
    _init(config: _config);
    await settle();
    Inlet.setUserId('ana');
    expect(app.device.values[key], isNot(contains('"owner":""')));
    expect(app.device.values.entries.where((one) => one.key.startsWith('message-')).map((one) => one.value).join(), isNot(contains('"owner":""')));
    Inlet.setUserId(null);
    expect(app.device.has(key), isFalse);
    // Also what was said before anything could be read.
    app.device.values[key] = '{"secret":"isp_abc","owner":""}';
    app.kill();
    final next = App(device: app.device, clock: app.clock);
    _init(config: _config);
    Inlet.setUserId('ana');
    await settle();
    expect(next.device.values[key], isNot(contains('"owner":""')));
    next.kill();
    final last = App(device: app.device, clock: app.clock);
    Inlet.setUserId(null);
    _init(config: _config);
    await settle();
    expect(last.device.has(key), isFalse);
  });

  test('a request on its way with the installation ends at a forget', () async {
    final app = App();
    _leave(app.device, app.clock, others: 0);
    final ended = <String>[];
    app.platform.answer = (ask) {
      if (ask.url.path == '/v1/health') return jsonAnswer(200, {'capabilities': ['analytics', 'config']});
      final answer = Completer<HttpAnswer>();
      ask.cancel = () {
        ended.add(ask.url.pathSegments[1]);
        answer.complete(HttpAnswer.none(HttpFailure.network));
      };
      return answer.future;
    };
    _init(crash: _crash, analytics: _analytics);
    await app.clock.pass(const Duration(seconds: 1));
    Inlet.analytics.setEnabled(false, forget: true);
    expect(ended, unorderedEquals(['crash-databases', 'analytics-databases']));
    app.platform.asked.clear();
    app.platform.answer = null;
    await app.clock.pass(const Duration(seconds: 3));
    expect(app.platform.asked.expand((ask) => ask.body).map(utf8.decode).join(), isNot(contains(_id)));
    expect(app.platform.asked, isNotEmpty);
  });

  test('of two tabs, one that follows a forget has its config module send no installation', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final one = App(device: device, clock: clock, platform: 'web')..init(analytics: _analytics, config: _config);
    await settle();
    final InletCore first = one.core;
    expect(one.fetches.last['installationId'], isNotNull);
    one.platform.hidden!();
    final two = App(device: device, clock: clock, platform: 'web')..init(analytics: _analytics);
    await settle();
    Inlet.analytics.setEnabled(false, forget: true);
    one.platform.asked.clear();
    await clock.pass(const Duration(minutes: 20));
    one.platform.shown!();
    await clock.pass(const Duration(minutes: 20));
    expect(one.fetches, isNotEmpty);
    expect(one.fetches.map((fetch) => fetch['installationId']), everyElement(isNull));
    expect(device.has(Store.installation), isFalse);
    first.stopListeningForTest();
    two.kill();
  });
}

