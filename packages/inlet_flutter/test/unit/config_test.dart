import 'dart:async';

import 'package:flutter/widgets.dart' show AppLifecycleState;
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/app.dart';
import '../support/harness.dart' show Harness;

const options = ConfigOptions(databaseId: 'cfg_one', defaults: {'greeting': 'in app', 'count': 3, 'ratio': 1.5, 'flag': false, 'shop': {'open': false}});

Future<App> running({FakeDevice? device, FakeClock? clock, ConfigOptions config = options, String platform = 'linux', String? userId, Map<String, Object?>? values}) async {
  final app = App(device: device, clock: clock, platform: platform);
  if (values != null) app.values = values;
  app.init(config: config, userId: userId);
  await settle();
  return app;
}

/// The next launch on the same device.
Future<App> again(App before, {String? userId, Map<String, Object?>? values, String platform = 'linux', ConfigOptions config = options}) async {
  await Inlet.close();
  final app = App(device: before.device, clock: before.clock, platform: platform);
  app.values = values ?? before.values;
  app.init(config: config, userId: userId);
  return app;
}

void main() {
  setUpAll(App.binding);
  tearDown(() => Harness.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));

  test('the first answer applies at once only when nothing was read', () async {
    final app = await running(values: {'greeting': 'v1'});
    expect(await Inlet.config.ready(), isTrue);
    expect(Inlet.config.getString('greeting'), 'v1');
    var next = await again(app, values: {'greeting': 'v2'});
    await settle();
    expect(await Inlet.config.ready(), isTrue, reason: 'nothing was read since the launch');
    expect(Inlet.config.getString('greeting'), 'v2');
    next = await again(next, values: {'greeting': 'v3'});
    next.platform.answer = null;
    await settle();
    await Inlet.close();
    final read = App(device: next.device, clock: next.clock)..values = {'greeting': 'v3'};
    final updates = <ConfigUpdate>[];
    read.init(config: options);
    Inlet.config.updates.listen(updates.add);
    expect(Inlet.config.getString('greeting'), 'in app', reason: 'before the store is open');
    await settle();
    expect(await Inlet.config.ready(), isFalse);
    expect(Inlet.config.getString('greeting'), 'v2', reason: 'the kept answer of the launch before');
    expect(updates.map((update) => update.staged), contains(equals(['greeting'])));
    expect(Inlet.config.activate(), ['greeting']);
    expect(Inlet.config.getString('greeting'), 'v3');
  });

  test('a launch without a network starts on what the one before had, and staged values at the next', () async {
    final app = await running(values: {'greeting': 'v1'});
    Inlet.config.getString('greeting');
    app.values = {'greeting': 'v2'};
    expect(await Inlet.config.refresh(), isTrue);
    expect(Inlet.config.getString('greeting'), 'v1');
    await Inlet.close();
    final offline = App(device: app.device, clock: app.clock)..isOnline = false;
    offline.init(config: options);
    await settle();
    expect(Inlet.config.getString('greeting'), 'v2');
  });

  test('listening to values, or reading it, does not keep the first answer from applying', () async {
    final app = App()..values = {'greeting': 'v1'};
    app.init(config: options);
    final heard = <Object?>[];
    Inlet.config.values.addListener(() => heard.add(Inlet.config.values.value['greeting']));
    expect(Inlet.config.values.value['greeting'], 'in app');
    await settle();
    expect(await Inlet.config.ready(), isTrue);
    expect(heard, ['v1']);
    expect(() => Inlet.config.values.value['greeting'] = 'x', throwsUnsupportedError);
  });

  test('a live parameter changes a widget that listens, and the others wait for the next launch', () async {
    final app = App()
      ..values = {'greeting': 'v1', 'flag': false}
      ..live = ['flag'];
    app.init(config: options);
    await settle();
    Inlet.config.getString('greeting');
    final heard = <Object?>[];
    Inlet.config.values.addListener(() => heard.add(Inlet.config.values.value['flag']));
    app
      ..values = {'greeting': 'v2', 'flag': true}
      ..version = 2;
    await Inlet.config.refresh();
    await settle();
    expect(heard, [true]);
    expect([Inlet.config.getBoolean('flag'), Inlet.config.getString('greeting')], [true, 'v1']);
    expect(Inlet.config.getDetails('flag').version, 2);
    expect(Inlet.config.getDetails('greeting').version, 1);
    await again(app);
    await settle();
    expect(Inlet.config.getString('greeting'), 'v2');
  });

  test('a user set before the first fetch gets their values in this launch, and never another’s', () async {
    final app = await running(values: {'greeting': 'hers'}, userId: 'ann');
    expect(app.device.everything, isNot(contains('ann')), reason: 'a hash alone');
    final next = App(device: app.device, clock: app.clock)..values = {'greeting': 'for bob'};
    await Inlet.close();
    next.init(config: options, app: () {});
    Inlet.setUserId('bob');
    await settle();
    expect(await Inlet.config.ready(), isTrue);
    expect(Inlet.config.getString('greeting'), 'for bob');
    expect(next.fetches.single['userId'], 'bob');
  });

  test('a change of user drops what waits, applies on arrival, and coalesces successive changes', () async {
    final app = await running(values: {'greeting': 'v1'});
    Inlet.config.getString('greeting');
    app.values = {'greeting': 'v2'};
    await Inlet.config.refresh();
    app.values = {'greeting': 'for cat'};
    final before = app.fetches.length;
    Inlet.setUserId('cat');
    Inlet.config.setAttributes({'level': 3, 'bad key': 1, 'nan': double.nan, 'when': DateTime.now()});
    expect(Inlet.config.activate(), isEmpty);
    await app.clock.pass(const Duration(seconds: 2));
    expect(app.fetches, hasLength(before + 1));
    expect(app.fetches.last['attributes'], {'level': 3});
    expect(Inlet.config.getString('greeting'), 'for cat');
  });

  test('getInt refuses 5.5 with type-mismatch and takes 5.0, and a value of another type is left out once', () async {
    final app = App()..values = {'count': 5.5, 'ratio': 2, 'flag': 'yes', 'shop': 'x'};
    app.init(config: options);
    final errors = <ConfigError>[];
    Inlet.config.errors.listen(errors.add);
    await settle();
    expect(Inlet.config.getInt('count'), 3);
    expect(Inlet.config.getInt('count'), 3);
    expect(Inlet.config.getNumber('count'), 5.5);
    expect(Inlet.config.getNumber('ratio'), 2);
    expect(Inlet.config.getBoolean('flag'), isFalse);
    expect(Inlet.config.get('shop'), {'open': false});
    expect(Inlet.config.getDetails('shop').source, ConfigSource.inApp);
    expect(Inlet.config.getString('none', 'f'), 'f');
    expect(Inlet.config.get('none'), isNull);
    await settle();
    expect(errors.map((error) => error.key), ['count', 'flag', 'shop']);
    app.values = {'count': 5.0};
    app.version = 2;
    await Inlet.config.refresh(activate: true);
    expect(Inlet.config.getInt('count'), 5);
  });

  test('ready and refresh end when the module closes, and true for "not modified"', () async {
    final app = await running();
    expect(await Inlet.config.refresh(), isTrue);
    expect(app.fetches.last['etag'], isNotNull);
    app.platform.answer = (ask) => Completer<HttpAnswer>().future;
    final refreshed = Inlet.config.refresh();
    var isRefreshed = true;
    unawaited(refreshed.then((ok) => isRefreshed = ok));
    final closing = Inlet.close();
    await app.clock.pass(const Duration(seconds: 3));
    await closing;
    expect(await refreshed, isFalse);
    expect(isRefreshed, isFalse);
  });

  test('ready ends when the module closes before anything was answered, and at its timeout', () async {
    final app = App();
    app.platform.answer = (ask) => Completer<HttpAnswer>().future;
    app.init(config: options);
    await settle();
    final timedOut = Inlet.config.ready(timeout: const Duration(seconds: 1));
    final closed = Inlet.config.ready(timeout: const Duration(hours: 1));
    await app.clock.pass(const Duration(seconds: 2));
    expect(await timedOut, isFalse);
    unawaited(Inlet.close());
    await app.clock.pass(const Duration(seconds: 3));
    expect(await closed, isFalse);
  });

  test('after a launch without a network, coming back fetches at once', () async {
    final app = App(platform: 'android')..isOnline = false;
    app.init(config: options);
    Harness.show();
    await settle();
    app.isOnline = true;
    Harness.hide();
    await settle();
    Harness.show();
    await settle();
    expect(app.fetches, hasLength(1));
    expect(await Inlet.config.ready(), isFalse, reason: 'the launch\'s first fetch failed');
    expect(Inlet.config.getString('greeting'), 'hello');
  });

  test('a phone that returns after thirty minutes is a launch again', () async {
    final app = await running(platform: 'android', values: {'greeting': 'v1'});
    Harness.show();
    Inlet.config.getString('greeting');
    app.values = {'greeting': 'v2'};
    Harness.hide();
    await app.clock.pass(const Duration(minutes: 31));
    final asked = app.fetches.length;
    Harness.show();
    await settle();
    expect(app.fetches, hasLength(asked + 1));
    expect(Inlet.config.getString('greeting'), 'v2');
  });

  test('refreshes wait for the larger of the floor and the server, at most a day, and leave no timers behind', () async {
    final app = await running();
    app.onFetch = (_) => jsonAnswer(200, {'notModified': true, 'refreshIntervalSeconds': 1 << 50});
    await Inlet.config.refresh();
    final timers = app.clock.running;
    for (var i = 0; i < 20; i += 1) {
      await Inlet.config.refresh();
    }
    expect(app.clock.running, lessThanOrEqualTo(timers + 1));
    final asked = app.fetches.length;
    await app.clock.pass(const Duration(hours: 27));
    expect(app.fetches.length - asked, inInclusiveRange(1, 2));
  });

  test('a refusal stops until the next launch, a 429 waits, and an answer that is not Inlet\'s is a failure', () async {
    final app = App()..onFetch = (_) => jsonAnswer(403, {'error': {'code': 'config_database_inaccessible'}});
    app.init(config: options);
    final errors = <String>[];
    Inlet.config.errors.listen((error) => errors.add(error.reason.code));
    await settle();
    await app.clock.pass(const Duration(hours: 3));
    expect(app.fetches, hasLength(1));
    expect(errors, ['refused']);
    final other = await again(app);
    other.onFetch = (_) => jsonAnswer(200, {'values': 'no'});
    Inlet.config.errors.listen((error) => errors.add(error.reason.code));
    await settle();
    expect(errors.last, 'network');
    other.onFetch = (_) => jsonAnswer(429, {}, retryAfter: '120');
    await other.clock.pass(const Duration(seconds: 30));
    final asked = other.fetches.length;
    await other.clock.pass(const Duration(seconds: 80));
    expect(other.fetches, hasLength(asked));
    expect(errors, contains('rate-limited'));
  });

  test('an answer for another version or build of the application is not used', () async {
    final app = await running(values: {'greeting': 'v1'});
    await Inlet.close();
    final next = App(device: app.device, clock: app.clock)..isOnline = false;
    next.init(config: options, release: const InletRelease('2.0.0'));
    await settle();
    expect(Inlet.config.getString('greeting'), 'in app');
  });

  test('without an installation ID none is sent or kept, and one can be turned on', () async {
    final app = await running(config: const ConfigOptions(databaseId: 'cfg_one', installationId: false));
    expect(app.fetches.single, isNot(contains('installationId')));
    expect(app.device.values, isNot(contains(Store.installation)));
    Inlet.config.setInstallationIdEnabled(true);
    await settle();
    final id = Inlet.config.getInstallationId();
    expect(app.fetches.last['installationId'], id);
    Inlet.config.setInstallationIdEnabled(false);
    expect(Inlet.config.getInstallationId(), isNull);
    expect(app.device.values, isNot(contains(Store.installation)));
  });

  test('the consent flow of the README keeps one installation across launches', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final ids = <String?>{};
    var installs = 0;
    for (var i = 0; i < 3; i += 1) {
      final app = App(device: device, clock: clock)
        ..init(analytics: const AnalyticsOptions(databaseId: 'adb_one', enabled: false), config: const ConfigOptions(databaseId: 'cfg_one', installationId: false));
      await settle();
      Inlet.analytics.setEnabled(true);
      await clock.pass(const Duration(seconds: 15));
      ids.add(Inlet.analytics.getInstallationId());
      installs += app.names.where((name) => name == 'app_installed').length;
      await Inlet.close();
    }
    expect(ids, hasLength(1));
    expect(installs, 1);
  });

  test('what changed while a tab was hidden is fetched, whatever another tab stored meanwhile', () async {
    final app = await running(platform: 'web', userId: 'ann');
    Inlet.config.getString('greeting');
    app.platform.hidden!();
    Inlet.config.setAttributes({'level': 3});
    await app.clock.pass(const Duration(seconds: 2));
    // Another tab, which fetched just now.
    final key = app.device.values.keys.singleWhere((key) => key.startsWith('configat-'));
    app.device.write(key, '{"fetchedAt":${app.clock.now()},"interval":600}');
    final asked = app.fetches.length;
    app.platform.shown!();
    await settle();
    expect(app.fetches, hasLength(asked + 1));
    expect(app.fetches.last['attributes'], {'level': 3});
  });

  test('the values another tab fetched for a user who signed in apply at once', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    await running(device: device, clock: clock, platform: 'web', userId: 'bob', values: {'greeting': 'bob'});
    final bobs = {for (final entry in device.values.entries) if (entry.key.startsWith('config')) entry.key: entry.value};
    await Inlet.close();
    device.values.removeWhere((key, _) => key.startsWith('config'));
    final app = await running(device: device, clock: clock, platform: 'web', userId: 'ann', values: {'greeting': 'ann'});
    Inlet.config.getString('greeting');
    app.platform.hidden!();
    device.values.addAll(bobs);
    Inlet.setUserId('bob');
    app.platform.shown!();
    await settle();
    expect(Inlet.config.getString('greeting'), 'bob');
  });

  test('refresh after a launch without a network asks at once', () async {
    final app = App()..isOnline = false;
    app.init(config: options);
    await settle();
    app.isOnline = true;
    expect(await Inlet.config.refresh(), isTrue);
  });

  test('a phone that returns after thirty minutes asks again, also after a refusal', () async {
    final app = App(platform: 'android')..onFetch = (_) => jsonAnswer(403, {'error': {'code': 'x'}});
    app.init(config: options);
    Harness.show();
    await settle();
    Harness.hide();
    await app.clock.pass(const Duration(minutes: 31));
    app.onFetch = null;
    Harness.show();
    await settle();
    expect(app.fetches, hasLength(2));
    expect(Inlet.config.getString('greeting'), 'hello');
  });

  test('app_started of a phone\'s return carries the variants that apply from then on', () async {
    final app = App(platform: 'android')..experiments = {'door': 'red'};
    app.init(config: options, analytics: const AnalyticsOptions(databaseId: 'adb_one'));
    Harness.show();
    await app.clock.pass(const Duration(seconds: 15));
    Inlet.config.getString('greeting');
    app.experiments = {'door': 'blue'};
    await Inlet.config.refresh();
    Harness.hide();
    await app.clock.pass(const Duration(minutes: 31));
    Harness.show();
    await app.clock.pass(const Duration(seconds: 15));
    expect(app.sent.where((event) => event['name'] == 'app_started').last['experiments'], {'door': 'blue'});
  });

  test('a run that is hidden at its start fetches as it is shown', () async {
    Harness.hide();
    final app = App(platform: 'android')..init(config: options);
    await settle();
    expect(app.fetches, isEmpty);
    Harness.show();
    await settle();
    expect(app.fetches, hasLength(1));
  });

  test('an object, a list and null are one kind, json', () async {
    final app = App()..values = {'shop': [1], 'none': 'x'};
    app.init(config: const ConfigOptions(databaseId: 'cfg_one', defaults: {'shop': {'open': false}, 'none': null}));
    await settle();
    expect(Inlet.config.get('shop'), [1]);
    expect(Inlet.config.get('none'), isNull);
  });

  test('an answer that changed nothing writes its time alone', () async {
    final app = await running();
    app.device.log.clear();
    await Inlet.config.refresh();
    expect(app.device.log.where((key) => key.startsWith('config-')), isEmpty);
    expect(app.device.log.where((key) => key.startsWith('configat-')), hasLength(1));
  });

  test('under flutter test config answers its defaults, and every future ends', () async {
    final app = App()..platform.isUnderTest = true;
    app.init(config: options);
    expect(await Inlet.config.ready(), isFalse);
    expect(await Inlet.config.refresh(), isFalse);
    expect(Inlet.config.getString('greeting'), 'in app');
    expect(app.platform.asked, isEmpty);
    expect(app.clock.running, 0);
  });

  test('a context holds what 9.3 names and what the application passed', () async {
    final app = await running(config: const ConfigOptions(databaseId: 'cfg_one', attributes: {'plan': 'pro'}, locale: 'fr_CA'));
    expect(app.fetches.single.keys.toSet(), {'installationId', 'platform', 'os', 'app', 'locale', 'attributes', 'sdk'});
    expect(app.fetches.single['locale'], 'fr-CA');
  });

  test('a config of two experiments is carried by app_started of this launch, not of the one before', () async {
    final app = App()..experiments = {'door': 'red'};
    app.init(config: options, analytics: const AnalyticsOptions(databaseId: 'adb_one'));
    await settle();
    await app.clock.pass(const Duration(seconds: 15));
    app.experiments = {'door': 'blue'};
    await Inlet.close();
    final next = App(device: app.device, clock: app.clock)..experiments = {'door': 'blue'};
    next.init(config: options, analytics: const AnalyticsOptions(databaseId: 'adb_one'));
    await next.clock.pass(const Duration(seconds: 15));
    await next.clock.pass(const Duration(minutes: 31));
    Inlet.analytics.track('a');
    await next.clock.pass(const Duration(seconds: 15));
    final starts = next.sent.where((event) => event['name'] == 'app_started').map((event) => event['experiments']);
    expect(starts.last, {'door': 'blue'});
    expect(next.sent.last['experiments'], {'door': 'blue'});
  });
}
