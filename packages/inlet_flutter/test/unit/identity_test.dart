import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/identity.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/fake_platform.dart';

final class _Ears implements IdentityEars {
  final heard = <String>[];
  @override
  void crashFlagged(CrashFlag flag) => heard.add('flag ${flag.kind}');
  @override
  void forgotten() => heard.add('forgotten');
  @override
  void analyticsSwitched() {}
  @override
  void identityChanged() {}
  @override
  void sessionStarted(InletSession session, SessionTrigger trigger) => heard.add(trigger.name);
  @override
  void userChanged() => heard.add('user');
}

const minutes = 60000;

void main() {
  late FakeDevice device;
  late FakeClock clock;
  setUp(() {
    device = FakeDevice();
    clock = FakeClock();
  });
  ({Identity identity, Store store, _Ears ears}) make({bool isWeb = false, bool isOpen = true, FakeClock? at}) {
    final ears = _Ears();
    final store = Store(Memory(), say: (_) {}, evicted: (_) {});
    if (isOpen) store.open(device);
    return (identity: Identity(at ?? clock, store, ears, sharesSession: isWeb), store: store, ears: ears);
  }

  test('a session begins in front of a person, is extended by activity alone, and is over after its timeout or a day', () async {
    final (:identity, store: _, :ears) = make();
    expect(identity.sessionId(isActivity: true), isNull);
    expect(identity.currentSessionId, isNull);
    identity.rotate(SessionTrigger.reset);
    expect(ears.heard, isEmpty);
    identity.begin();
    final first = identity.currentSessionId;
    await clock.pass(const Duration(minutes: 20));
    expect(identity.sessionId(isActivity: false), first);
    await clock.pass(const Duration(minutes: 11));
    expect(identity.currentSessionId, isNull);
    final second = identity.sessionId(isActivity: true);
    expect(second, isNot(first));
    for (var i = 0; i < 71; i += 1) {
      await clock.pass(const Duration(minutes: 20));
      expect(identity.sessionId(isActivity: true), second);
    }
    await clock.pass(const Duration(minutes: 21));
    expect(identity.sessionId(isActivity: true), isNot(second));
    expect(ears.heard, ['launch', 'resume', 'resume']);
    identity.rotate(SessionTrigger.reset);
    expect(ears.heard.last, 'reset');
    expect(identity.announce(), isTrue);
    expect(identity.announce(), isFalse);
  });

  test('a clock set back ends no session, and one that never ends is none', () async {
    final (:identity, store: _, ears: _) = make();
    identity.begin();
    final first = identity.currentSessionId;
    clock.wall -= const Duration(days: 400).inMilliseconds;
    expect(identity.currentSessionId, first);
    await clock.pass(const Duration(minutes: 31));
    expect(identity.currentSessionId, isNull);
  });

  test('no installation ID is written, sent or kept in memory before a yes', () {
    final (:identity, :store, ears: _) = make();
    identity.begin();
    identity.setUserId('ana');
    expect(identity.installationFor(isConfig: false), isNull);
    expect(identity.forTheMark('1.0'), isEmpty);
    expect(device.log, isEmpty);
    identity.setAnalyticsOn(true);
    final id = identity.installationFor(isConfig: false);
    expect(id, isNotNull);
    expect(store.read(Store.installation), {'id': id});
    expect(identity.isEphemeral, isFalse);
    identity.dropInstallation();
    expect(identity.installationFor(isConfig: true), id, reason: 'analytics is on');
    identity.setAnalyticsOn(false);
    expect(identity.installationFor(isConfig: false), isNull);
    identity.dropInstallation();
    expect(store.has(Store.installation), isFalse);
  });

  test('the one that config made is no other module’s, and is what analytics takes', () {
    final (:identity, store: _, ears: _) = make();
    final id = identity.installationFor(isConfig: true);
    expect(identity.installationFor(isConfig: false), isNull);
    identity.setAnalyticsOn(true);
    expect(identity.installationFor(isConfig: false), id);
    expect(make().identity.installationFor(isConfig: true), id);
  });

  test('a yes before the folder is known takes the one that is there', () {
    final id = make().identity.installationFor(isConfig: true);
    final early = make(isOpen: false);
    early.identity.setAnalyticsOn(true);
    expect(early.identity.installationFor(isConfig: false), isNull);
    early.store.open(device);
    early.identity.storeOpened();
    expect(early.identity.installationFor(isConfig: false), id);
  });

  test('a file that is no installation is replaced', () {
    for (final text in ['{"id":"Alice"}', 'x', '{"id":3}']) {
      device.values[Store.installation] = text;
      final id = make().identity.installationFor(isConfig: true);
      expect(make().identity.installationFor(isConfig: true), id);
    }
  });

  test('the user is cut at 128, and a sign-out is told also while nobody is there', () {
    final (:identity, store: _, :ears) = make();
    identity
      ..setUserId('u' * 200)
      ..setUserId('u' * 200);
    expect(identity.userId, 'u' * 128);
    identity
      ..setUserId('')
      ..setUserId(null);
    expect(identity.userId, isNull);
    expect(ears.heard, ['user', 'user', 'user']);
  });

  test('two tabs are one session, a page loaded again goes on with it, and both find the same next one', () async {
    final one = make(isWeb: true)..identity.setAnalyticsOn(true);
    one.identity.begin();
    expect(one.identity.announce(), isTrue);
    final two = make(isWeb: true)..identity.setAnalyticsOn(true);
    two.identity.begin();
    expect(two.identity.currentSessionId, one.identity.currentSessionId);
    expect(two.identity.announce(), isFalse);
    expect(two.ears.heard, isEmpty);
    await clock.pass(const Duration(minutes: 29));
    two.identity.sessionId(isActivity: true);
    await clock.pass(const Duration(minutes: 29));
    expect(one.identity.currentSessionId, two.identity.currentSessionId);
    await clock.pass(const Duration(minutes: 2));
    final before = Map.of(device.values);
    final next = one.identity.sessionId(isActivity: true);
    device.values
      ..clear()
      ..addAll(before);
    expect(two.identity.sessionId(isActivity: true), next, reason: 'at the same moment');
    expect(one.ears.heard, ['launch', 'resume']);
    await clock.pass(const Duration(hours: 1));
    final page = make(isWeb: true)..identity.setAnalyticsOn(true);
    page.identity.begin();
    expect(page.ears.heard, ['launch']);
  });

  test('without analytics a page keeps its session to itself', () {
    make(isWeb: true).identity.begin();
    expect(device.log, isEmpty);
  });

  test('the session of another page that is dated in the future, or is none, is not taken', () {
    for (final text in ['{"id":"x","startedAt":1,"lastActivityAt":1}', '{"id":"0193f2a4-7c1e-7abc-8def-0123456789ab","startedAt":${clock.wall + 60 * minutes},"lastActivityAt":${clock.wall + 60 * minutes}}', '[]']) {
      device.values['session'] = text;
      final page = make(isWeb: true)..identity.setAnalyticsOn(true);
      page.identity.begin();
      expect(page.ears.heard, ['launch']);
      expect(page.identity.sessionId(isActivity: true), isNot('0193f2a4-7c1e-7abc-8def-0123456789ab'));
    }
  });

  test('a derived session is that of inlet-sdk', () {
    // derivedSessionId of packages/sdk/src/identity.ts
    expect(derivedSessionId('0193f2a4-7c1e-4abc-8def-0123456789ab', '0193f2a4-7c1e-7abc-8def-0123456789ab'), '04728ef8-9a7c-8ccf-9776-e62620982a14');
  });

  test('a flag waits for the yes when it is of an earlier run, and is settled once', () {
    const flag = CrashFlag(sessionId: '0193f2a4-7c1e-7abc-8def-0123456789ab', kind: 'unclean-exit', at: 5, appVersion: '1.0');
    final (:identity, store: _, :ears) = make();
    identity.flagCrash(flag);
    expect(identity.pendingFlags(), isEmpty);
    identity.flagCrash(flag, isOfAnEarlierRun: true);
    expect(device.log, isEmpty);
    identity.setAnalyticsOn(true);
    expect(ears.heard, ['flag unclean-exit']);
    expect(make().identity.pendingFlags().single.toJson(), flag.toJson());
    identity.settleFlag(flag);
    expect(device.has('crash-flags'), isFalse);
    device.values['crash-flags'] = '{"flags":[1,{"sessionId":"Alice","kind":"x","at":1},{}]}';
    expect(identity.pendingFlags(), isEmpty);
    for (var i = 0; i < 60; i += 1) {
      identity.flagCrash(CrashFlag(sessionId: flag.sessionId, kind: 'x', at: i));
    }
    expect(identity.pendingFlags().map((flag) => flag.at), [for (var i = 10; i < 60; i += 1) i]);
  });

  test('a window that follows another’s forget makes no installation until somebody agrees in it', () {
    final one = make()..identity.setAnalyticsOn(true);
    final two = make()..identity.setAnalyticsOn(true);
    two.store.write(Store.optOut, {'optedOut': true});
    two.identity.forget();
    one.identity.followTheDevice();
    expect(one.identity.isAnalyticsOn, isFalse);
    expect(one.identity.installationFor(isConfig: true), isNull);
    expect(device.has(Store.installation), isFalse);
    // One that somebody made since is the device's.
    final made = two.identity.installationFor(isConfig: true);
    expect(one.identity.installationFor(isConfig: true), made);
    two.identity.dropInstallation();
    expect(one.identity.installationFor(isConfig: true), isNull);
    one.identity.agree();
    expect(one.identity.installationFor(isConfig: true), isNotNull);
  });

  test('so does one where config alone had a yes, also after close and init', () {
    final one = make();
    final two = make();
    final id = one.identity.installationFor(isConfig: true);
    expect(two.identity.installationFor(isConfig: true), id);
    two.identity.dropInstallation();
    expect(one.identity.installationFor(isConfig: true), isNull);
    final next = make()..identity.goOnFrom(one.identity);
    expect(next.identity.installationFor(isConfig: true), isNull);
    expect(device.has(Store.installation), isFalse);
    expect((next.identity..setAnalyticsOn(true)).installationFor(isConfig: false), isNotNull);
    // Its own no and yes are as before.
    two.identity.agree();
    expect(two.identity.installationFor(isConfig: true), isNotNull);
  });

  test('an installation that cannot be read for a moment is no no', () {
    final one = make();
    final id = one.identity.installationFor(isConfig: true);
    final kept = device.values[Store.installation]!;
    device.values[Store.installation] = '';
    expect(one.identity.installationFor(isConfig: true), id);
    device.values[Store.installation] = kept;
    expect(one.identity.installationFor(isConfig: true), id);
  });

  test('another window that agreed again gives its ID, and what waits here loses the old one', () {
    final one = make()..identity.setAnalyticsOn(true);
    one.identity.begin();
    final old = one.identity.installationFor(isConfig: false);
    final two = make()..identity.setAnalyticsOn(true);
    two.identity.forget();
    two.identity.setAnalyticsOn(true);
    one.identity.followTheDevice();
    expect(one.identity.installationFor(isConfig: false), two.identity.installationFor(isConfig: false));
    expect(one.identity.installationFor(isConfig: false), isNot(old));
    expect(one.ears.heard, ['launch', 'forgotten']);
  });
}
