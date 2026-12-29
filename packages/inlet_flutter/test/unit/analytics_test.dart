import 'dart:async';

import 'package:flutter/widgets.dart' show AppLifecycleState;
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/identity.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/app.dart';
import '../support/harness.dart' show Harness;

const options = AnalyticsOptions(databaseId: 'adb_one');

Future<App> running({FakeDevice? device, FakeClock? clock, AnalyticsOptions analytics = options, String platform = 'linux', int process = 1}) async {
  final app = App(device: device, clock: clock, platform: platform, process: process);
  app.init(analytics: analytics);
  await settle();
  return app;
}

/// All that waits leaves.
Future<void> send(App app) => app.clock.pass(const Duration(seconds: 15));

void main() {
  setUpAll(App.binding);
  tearDown(() => Harness.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));

  test('a first run sends app_installed, then app_started, then what was tracked before, and they leave in one batch', () async {
    final app = App();
    app.init(analytics: options);
    Inlet.analytics.track('early', params: {'n': 1});
    await settle();
    Inlet.analytics.track('late');
    await send(app);
    expect(app.names, ['app_installed', 'app_started', 'early', 'late']);
    final started = app.sent[1];
    expect(started['params'], {'trigger': 'launch', 'crashReporting': false});
    expect({for (final event in app.sent) event['sessionId']}, hasLength(1));
    expect({for (final event in app.sent) event['installationId']}, hasLength(1));
    expect(app.sent.first['sdk'], {'name': 'inlet_flutter', 'version': '0.1.0'});
    expect(app.sent.first['app'], {'version': '1.0.0'});
  });

  test('a screen is screen_viewed, and an update of the application is app_updated once', () async {
    final device = FakeDevice();
    var app = await running(device: device);
    Inlet.analytics.screen('home');
    await send(app);
    expect(app.sent.last['params'], {'screen': 'home'});
    await Inlet.close();
    app = App(device: device)..init(analytics: options, release: const InletRelease('1.1.0', build: '2'));
    await settle();
    await send(app);
    expect(app.names, ['app_updated', 'app_started']);
    expect(app.sent.first['params'], {'previousVersion': '1.0.0'});
  });

  test('a stored no wins over the default, and loses to enabled: true at init', () async {
    final device = FakeDevice();
    var app = await running(device: device);
    Inlet.analytics.setEnabled(false);
    await Inlet.close();
    app = await running(device: device);
    final dropped = <AnalyticsDropReason>[];
    Inlet.analytics.dropped.listen((drop) => dropped.add(drop.reason));
    Inlet.analytics.track('a');
    await send(app);
    expect(app.sent, isEmpty);
    expect(dropped, [AnalyticsDropReason.disabled]);
    expect(Inlet.analytics.getInstallationId(), isNull);
    await Inlet.close();
    app = await running(device: device, analytics: const AnalyticsOptions(databaseId: 'adb_one', enabled: true));
    Inlet.analytics.track('b');
    await send(app);
    expect(app.names, contains('b'));
    expect(device.values, isNot(contains(Store.optOut)));
  });

  test('starting with enabled: false writes no opt-out, and nothing at all', () async {
    final app = await running(analytics: const AnalyticsOptions(databaseId: 'adb_one', enabled: false));
    Inlet.analytics.track('a');
    await send(app);
    expect(app.platform.asked, isEmpty);
    expect(app.device.values.keys.where((key) => !key.startsWith('run-')), isEmpty);
    expect(app.device.lines, isEmpty);
    Inlet.analytics.setEnabled(true);
    Inlet.analytics.track('b');
    await send(app);
    expect(app.names, ['app_installed', 'app_started', 'b']);
  });

  test('a no before the folder is known holds, and nothing that was tracked is kept', () async {
    final app = App()..init(analytics: options);
    Inlet.analytics.track('a');
    Inlet.analytics.setEnabled(false);
    await settle();
    await send(app);
    expect(app.sent, isEmpty);
    expect(app.device.values, contains(Store.optOut));
    expect(app.device.lines, isEmpty);
  });

  test('a no that another window wrote is followed', () async {
    final app = await running();
    await send(app);
    app.device.write(Store.optOut, '{"optedOut":true}');
    Inlet.analytics.track('a');
    await send(app);
    expect(app.names, ['app_installed', 'app_started']);
    expect(Inlet.analytics.getInstallationId(), isNull);
  });

  test('two hundred events survive a kill and arrive once; an answered one is never sent again', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final first = await running(device: device, clock: clock, platform: 'android');
    Harness.show();
    first.isOnline = false;
    for (var i = 0; i < 200; i += 1) {
      Inlet.analytics.track('e$i');
    }
    await clock.pass(const Duration(seconds: 2));
    first.kill();
    final second = await running(device: device, clock: clock, platform: 'android', process: 2);
    Harness.show();
    for (var i = 0; i < 10; i += 1) {
      await send(second);
    }
    final tracked = second.names.where((name) => name.startsWith('e')).toList();
    expect(tracked, hasLength(200));
    expect(tracked.toSet(), hasLength(200));
    second.kill();
    final third = await running(device: device, clock: clock, platform: 'android', process: 3);
    Harness.show();
    await send(third);
    expect(third.names.where((name) => name.startsWith('e')), isEmpty);
  });

  test('close and init announce no session twice, and lose nothing', () async {
    final device = FakeDevice();
    final app = await running(device: device);
    app.isOnline = false;
    Inlet.analytics.track('before');
    final closing = Inlet.close();
    app.init(analytics: options);
    Inlet.analytics.track('after');
    await settle();
    await app.clock.pass(const Duration(seconds: 3));
    await closing;
    app.isOnline = true;
    await app.clock.pass(const Duration(minutes: 6));
    final ids = {for (final event in app.sent) event['eventId']: event['name']};
    expect(ids.values.toList()..sort(), ['after', 'app_installed', 'app_started', 'before']);
  });

  test('another database after close gets nothing of the one before', () async {
    final app = await running();
    app.isOnline = false;
    Inlet.analytics.track('mine');
    await app.clock.pass(const Duration(seconds: 1));
    final closing = Inlet.close();
    await app.clock.pass(const Duration(seconds: 3));
    await closing;
    app.isOnline = true;
    final before = app.platform.asked.length;
    app.init(analytics: const AnalyticsOptions(databaseId: 'adb_two'));
    await settle();
    await app.clock.pass(const Duration(minutes: 6));
    final later = app.platform.asked.skip(before).where((ask) => ask.url.path.endsWith('/batch'));
    expect(later.every((ask) => ask.url.path.contains('adb_two')), isTrue);
    expect([for (final ask in later) for (final event in App.bodyOf(ask)['events']! as List<Object?>) (event! as Map<String, Object?>)['name']], isNot(contains('mine')));
  });

  test('what is tracked before a phone shows the application takes its session, behind the standard events', () async {
    final app = App(platform: 'android');
    Harness.hide();
    app.init(analytics: options);
    Inlet.analytics.track('background');
    await settle();
    Inlet.analytics.track('still');
    expect(app.sent, isEmpty);
    Harness.show();
    await send(app);
    expect(app.names, ['app_installed', 'app_started', 'background', 'still']);
    expect({for (final event in app.sent) event['sessionId']}, hasLength(1));
    expect(app.sent.first['sessionId'], isNotNull);
  });

  test('a run that a phone never shows sends what was tracked without a session, and no standard event', () async {
    final app = App(platform: 'android');
    Harness.hide();
    app.init(analytics: options);
    await settle();
    Inlet.analytics.track('background');
    await send(app);
    expect(app.names, ['background']);
    expect(app.sent.first['sessionId'], isNull);
  });

  test('what an application does in its own handler as it is hidden is written and sent', () async {
    final app = await running(platform: 'web');
    await send(app);
    app.platform.hidden!();
    Inlet.analytics.track('bye');
    await settle();
    expect(app.platform.left.map((ask) => App.bodyOf(ask)['events']).expand((events) => events! as List<Object?>).map((event) => (event! as Map<String, Object?>)['name']), contains('bye'));
  });

  test('a batch that does not fit what is left of the page leaves in halves', () async {
    final app = await running(platform: 'web');
    await send(app);
    for (var i = 0; i < 8; i += 1) {
      Inlet.analytics.track('e$i');
    }
    // Less than eight events: the crash module has used the rest.
    app.platform.leaveBudget = 2000;
    app.platform.hidden!();
    final left = app.platform.left.expand((ask) => App.bodyOf(ask)['events']! as List<Object?>);
    expect(left.length, allOf(greaterThan(0), lessThan(8)));
  });

  test('a session begins anew after its timeout and on reset, and each says its trigger', () async {
    final app = await running();
    await send(app);
    Inlet.reset();
    await send(app);
    await app.clock.pass(const Duration(minutes: 31));
    Inlet.analytics.track('a');
    await send(app);
    final starts = app.sent.where((event) => event['name'] == 'app_started').map((event) => (event['params']! as Map<String, Object?>)['trigger']);
    expect(starts, ['launch', 'reset', 'resume']);
  });

  test('forget removes the ID from the device and from all that waits, and the next yes makes another', () async {
    final app = await running();
    app.isOnline = false;
    Inlet.analytics.track('a');
    await app.clock.pass(const Duration(seconds: 1));
    final id = Inlet.analytics.getInstallationId()!;
    Inlet.analytics.setEnabled(false, forget: true);
    await app.clock.pass(const Duration(seconds: 1));
    expect(app.device.everything, isNot(contains(id)));
    Inlet.analytics.setEnabled(true);
    expect(Inlet.analytics.getInstallationId(), isNot(id));
    app.isOnline = true;
    await app.clock.pass(const Duration(minutes: 6));
    final names = [for (final event in app.sent) if (event['installationId'] != id) event['name']];
    expect(names, ['app_installed', 'app_started']);
  });

  test('forget empties the queue a dead run left, and its mark', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final first = await running(device: device, clock: clock, platform: 'android');
    Harness.show();
    first.isOnline = false;
    Inlet.analytics.track('a');
    await clock.pass(const Duration(seconds: 1));
    final id = Inlet.analytics.getInstallationId()!;
    first.kill();
    App(device: device, clock: clock, platform: 'android', process: 2).init(analytics: options);
    Inlet.analytics.setEnabled(false, forget: true);
    await settle();
    expect(device.everything, isNot(contains(id)));
    expect(device.lines, isEmpty);
  });

  test('under flutter test nothing is queued, written or sent, and nothing is dropped', () async {
    final app = App()..platform.isUnderTest = true;
    app.init(analytics: options);
    final dropped = <AnalyticsDrop>[];
    Inlet.analytics.dropped.listen(dropped.add);
    Inlet.analytics.track('a');
    await Inlet.analytics.flush();
    expect([app.platform.asked, app.device.values, app.device.lines, dropped], everyElement(isEmpty));
  });

  test('a first run waits the flush interval, as any other', () async {
    final app = await running();
    Inlet.analytics.track('a');
    await app.clock.pass(const Duration(seconds: 5));
    expect(app.sent, isEmpty);
  });

  test('a page closed before its first flush sends what waits', () async {
    final app = await running(platform: 'web');
    Inlet.analytics.track('quick');
    app.platform.hidden!();
    expect(app.platform.left.map((ask) => App.bodyOf(ask)['events']).expand((events) => events! as List<Object?>).map((event) => (event! as Map<String, Object?>)['name']), contains('quick'));
  });

  test('after another window forgot, a later yes has a new session and none of the old values', () async {
    final app = await running();
    Inlet.analytics.setAttribution('ads');
    Inlet.analytics.setExperiment('x', 'v');
    await send(app);
    final session = Inlet.analytics.getSessionId();
    for (final key in [Store.installation, Identity.state, 'session', 'crash-flags']) {
      app.device.remove(key);
    }
    app.device.write(Store.optOut, '{"optedOut":true}');
    Inlet.analytics.track('unheard');
    await send(app);
    Inlet.analytics.setEnabled(true);
    Inlet.analytics.track('after');
    await send(app);
    final after = app.sent.last;
    expect(after['name'], 'after');
    expect(after['sessionId'], isNot(session));
    expect(after['attribution'], isNull);
    expect(after['experiments'], isNull);
  });

  test('a no said while batches leave stops the next one, in a core that closes too', () async {
    for (final isClosed in [false, true]) {
      final app = App()..isOnline = false;
      app.init(analytics: options);
      await settle();
      for (var i = 0; i < 120; i += 1) {
        Inlet.analytics.track('e$i');
      }
      await app.clock.pass(const Duration(seconds: 1));
      app.isOnline = true;
      var batches = 0;
      app.onBatch = (_) {
        batches += 1;
        app.device.write(Store.optOut, '{"optedOut":true}');
        return jsonAnswer(200, {'rejected': <Object?>[]});
      };
      Future<void>? closing;
      if (isClosed) {
        closing = Inlet.close();
      } else {
        unawaited(Inlet.analytics.flush(timeout: const Duration(minutes: 1)));
      }
      await app.clock.pass(const Duration(minutes: 6));
      await closing;
      expect(batches, 1, reason: 'closed: $isClosed');
      await Inlet.close();
    }
  });

  test('what was tracked after a stored no never reaches the device, and enabled: true overrides it', () async {
    final device = FakeDevice()..write(Store.optOut, '{"optedOut":true}');
    var app = App(device: device)..init(analytics: options, release: null, readRelease: () => Completer<InletRelease>().future);
    Inlet.analytics.track('never');
    await settle();
    expect(device.everything, isNot(contains('never')));
    app.kill();
    app = App(device: device)..init(analytics: const AnalyticsOptions(databaseId: 'adb_one', enabled: true), release: null, readRelease: () => Completer<InletRelease>().future);
    Inlet.analytics.track('kept');
    await settle();
    expect(device.everything, contains('kept'));
    expect(device.values, isNot(contains(Store.optOut)));
    app.kill();
  });

  test('more than nine segments leave in the order they were tracked, one segment read a turn', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final first = await running(device: device, clock: clock, platform: 'android', analytics: const AnalyticsOptions(databaseId: 'adb_one', queueSize: 2000));
    Harness.show();
    first.isOnline = false;
    for (var i = 0; i < 1100; i += 1) {
      Inlet.analytics.track('e$i');
    }
    await clock.pass(const Duration(seconds: 1));
    first.kill();
    device.rowReads = 0;
    final second = await running(device: device, clock: clock, platform: 'android', process: 2, analytics: const AnalyticsOptions(databaseId: 'adb_one', queueSize: 2000));
    Harness.show();
    await settle();
    expect(device.rowReads, lessThanOrEqualTo(1));
    for (var i = 0; i < 6; i += 1) {
      await send(second);
    }
    expect(second.names.where((name) => name.startsWith('e')).toList(), [for (var i = 0; i < 1100; i += 1) 'e$i']);
  });

  test('an installation that is another after a no and a yes is installed', () async {
    final app = await running();
    await send(app);
    Inlet.analytics.setEnabled(false);
    app.device.remove(Store.installation);
    Inlet.analytics.setEnabled(true);
    await send(app);
    expect(app.names.where((name) => name == 'app_installed'), hasLength(2));
  });

  test('a queue that makes room while it is read for a batch still sends', () async {
    final app = await running(analytics: const AnalyticsOptions(databaseId: 'adb_one', flushInterval: Duration(seconds: 30), batchSize: 100));
    app.isOnline = false;
    for (var i = 0; i < 250; i += 1) {
      Inlet.analytics.track('e$i');
    }
    await app.clock.pass(const Duration(seconds: 1));
    app.device.most = app.device.sizes().values.fold(0, (sum, size) => sum + size) + 20;
    app.isOnline = true;
    final errors = <String>[];
    Inlet.debugMessages.listen((message) => errors.add(message.text));
    await app.clock.pass(const Duration(minutes: 2));
    expect(errors.where((text) => text.contains('failed in the SDK')), isEmpty);
    expect(app.sent, isNotEmpty);
  });

  test('forget before the folder is known takes the attribution with it, and what follows a yes arrives', () async {
    final app = App()..init(analytics: options);
    Inlet.analytics.setAttribution('ads');
    Inlet.analytics.setEnabled(false, forget: true);
    Inlet.analytics.setEnabled(true);
    Inlet.analytics.track('after');
    await settle();
    await send(app);
    final after = app.sent.singleWhere((event) => event['name'] == 'after');
    expect(after['attribution'], isNull);
  });

  test('while analytics is not listed, events wait without a timer every few seconds', () async {
    final app = App();
    app.platform.answer = (ask) => jsonAnswer(200, {'capabilities': <String>[]});
    app.init(analytics: options);
    await settle();
    Inlet.analytics.track('a');
    await app.clock.pass(const Duration(seconds: 30));
    final made = app.clock.made;
    await app.clock.pass(const Duration(minutes: 10));
    expect(app.clock.made - made, lessThan(20));
  });

  test('a full queue writes one row for a few drops, not one for each', () async {
    final app = App()..isOnline = false;
    app.init(analytics: const AnalyticsOptions(databaseId: 'adb_one', queueSize: 100));
    await settle();
    for (var i = 0; i < 200; i += 1) {
      Inlet.analytics.track('e$i');
      await app.clock.pass(const Duration(seconds: 1));
    }
    final gone = app.device.lines.values.expand((rows) => rows).where((row) => row.contains('"gone"'));
    expect(gone.length, lessThan(40));
  });

  test('the queue is on the device as setEnabled(false) returns', () async {
    final app = await running();
    Inlet.analytics.track('mine');
    Inlet.analytics.setEnabled(false);
    expect(app.device.everything, contains('mine'));
  });

  test('events that another window\'s no drops are told', () async {
    final app = await running();
    app.isOnline = false;
    final dropped = <String?>[];
    Inlet.analytics.dropped.listen((drop) => dropped.add(drop.name));
    Inlet.analytics.track('mine');
    app.device.write(Store.optOut, '{"optedOut":true}');
    await send(app);
    expect(dropped, contains('mine'));
  });

  test('beforeSend may change or drop an event, keeps its ID, and one that throws lets nothing leave', () async {
    final dropped = <String>[];
    final app = await running(analytics: AnalyticsOptions(databaseId: 'adb_one', standardEvents: const StandardEvents(appStarted: false, appInstalled: false), beforeSend: (event) => switch (event['name']) {
      'changed' => {...event, 'name': 'other', 'eventId': 'x'},
      'none' => null,
      'bad' => {...event, 'params': {'a': DateTime.now()}},
      _ => throw StateError('no'),
    }));
    Inlet.analytics.dropped.listen((drop) => dropped.add('${drop.name} ${drop.reason.code}'));
    for (final name in ['changed', 'none', 'bad', 'boom']) {
      Inlet.analytics.track(name);
    }
    await send(app);
    expect(app.names, ['other']);
    expect(dropped, ['none beforeSend', 'changed bounds', 'boom beforeSend'].map((one) => one.replaceFirst('changed', 'bad')).toList());
  });

  test('attribution and experiments stick, persist, and a sixth experiment is refused', () async {
    final device = FakeDevice();
    var app = await running(device: device);
    Inlet.analytics.setAttribution('ads');
    for (var i = 0; i < 6; i += 1) {
      Inlet.analytics.setExperiment('x$i', 'v');
    }
    Inlet.analytics.track('a', experiments: {'x0': 'mine'});
    await send(app);
    expect(app.sent.last['attribution'], 'ads');
    expect(app.sent.last['experiments'], {'x0': 'mine', 'x1': 'v', 'x2': 'v', 'x3': 'v', 'x4': 'v'});
    await Inlet.close();
    app = await running(device: device);
    Inlet.analytics.setExperiment('x1', null);
    Inlet.analytics.track('b');
    await send(app);
    expect(app.sent.last['experiments'], {'x0': 'v', 'x2': 'v', 'x3': 'v', 'x4': 'v'});
    expect(app.sent.last['attribution'], 'ads');
  });

  test('a 429 pauses, a 413 halves, a refusal is told, and what is not Inlet keeps the events', () async {
    final app = App();
    var answers = <HttpAnswer>[
      jsonAnswer(429, {'error': {'code': 'rate_limit_exceeded'}}, retryAfter: '30'),
      HttpAnswer(200, headers: {'content-type': 'text/html'}),
      jsonAnswer(403, {}),
      jsonAnswer(413, {}),
    ];
    app.onBatch = (batch) => answers.isEmpty
        ? jsonAnswer(200, {'rejected': [{'index': 0, 'code': 'event_blocked'}]})
        : answers.removeAt(0);
    app.init(analytics: options);
    final dropped = <String?>[];
    Inlet.analytics.dropped.listen((drop) => dropped.add(drop.code));
    await settle();
    Inlet.analytics.track('a');
    await app.clock.pass(const Duration(seconds: 11));
    final asked = app.platform.asked.length;
    await app.clock.pass(const Duration(seconds: 20));
    expect(app.platform.asked, hasLength(asked), reason: 'paused');
    await app.clock.pass(const Duration(minutes: 20));
    expect(answers, isEmpty);
    expect(dropped, ['event_blocked', 'event_blocked']);
  });

  test('a queue that is full drops the integrator\'s oldest first', () async {
    final app = App()..isOnline = false;
    app.init(analytics: const AnalyticsOptions(databaseId: 'adb_one', queueSize: 3));
    await settle();
    final dropped = <String?>[];
    Inlet.analytics.dropped.listen((drop) => dropped.add(drop.name));
    for (final name in ['a', 'b']) {
      Inlet.analytics.track(name);
    }
    await settle();
    expect(dropped, ['a']);
  });

  test('a crash of an earlier run is session_crashed, with the session, installation and version it had', () async {
    final app = await running();
    await send(app);
    final session = Inlet.analytics.getSessionId()!;
    app.core.identity.flagCrash(CrashFlag(sessionId: session, kind: 'exception', at: app.clock.now(), appVersion: '0.9'));
    await send(app);
    final crashed = app.sent.last;
    expect([crashed['name'], crashed['sessionId'], crashed['app']], ['session_crashed', session, {'version': '0.9'}]);
    expect(app.core.identity.pendingFlags(), isEmpty);
  });

  test('a module without a version drops what waited as disabled', () async {
    final app = App();
    app.init(analytics: options, release: null, readRelease: () async => throw StateError('no'));
    final dropped = <AnalyticsDropReason>[];
    Inlet.analytics.dropped.listen((drop) => dropped.add(drop.reason));
    Inlet.analytics.track('a');
    await settle();
    expect(dropped, [AnalyticsDropReason.disabled]);
    expect(app.device.lines.values.expand((rows) => rows).where((row) => row.contains('"a"')), isEmpty);
  });

  test('what a dead run tracked before it knew its version takes the version of the next', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final gate = Completer<InletRelease>();
    final first = App(device: device, clock: clock, platform: 'android');
    Harness.show();
    first.init(analytics: options, release: null, readRelease: () => gate.future);
    await settle();
    Inlet.analytics.track('unsent');
    first.kill();
    final second = await running(device: device, clock: clock, platform: 'android', process: 2);
    Harness.show();
    await send(second);
    final unsent = second.sent.singleWhere((event) => event['name'] == 'unsent');
    expect(unsent['app'], {'version': '1.0.0'});
  });

  test('nothing leaves no timer behind', () async {
    final app = await running();
    await send(app);
    final before = app.clock.running;
    for (var i = 0; i < 5; i += 1) {
      Inlet.analytics.track('a');
      await send(app);
    }
    expect(app.clock.running, lessThanOrEqualTo(before));
  });
}
