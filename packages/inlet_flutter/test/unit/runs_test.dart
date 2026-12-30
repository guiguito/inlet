import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/identity.dart';
import 'package:inlet_flutter/src/core/runs.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/fake_platform.dart';

final class _Deaf implements IdentityEars {
  Runs? runs;
  @override
  void crashFlagged(CrashFlag flag) {}
  @override
  void forgotten() => runs?.forget();
  @override
  void analyticsSwitched() {}
  @override
  void identityChanged() => runs?.touch();
  @override
  void sessionStarted(InletSession session, SessionTrigger trigger) {}
  @override
  void userChanged() {}
}

void main() {
  late FakeDevice device;
  late FakeClock clock;
  setUp(() {
    device = FakeDevice();
    clock = FakeClock();
  });

  ({Runs runs, Store store, Identity identity}) run({bool isPhone = false, int process = 1, bool isDebug = false}) {
    final store = Store(Memory(), say: (_) {}, evicted: (_) {})..open(device);
    final ears = _Deaf();
    final identity = Identity(clock, store, ears, sharesSession: false);
    final runs = ears.runs = Runs(clock, store, identity, isPhone: isPhone, process: process, isDebug: isDebug)
      ..release['version'] = '1.0'
      ..isWatched = true
      ..wasInFront = true
      ..begin();
    return (runs: runs, store: store, identity: identity);
  }

  Future<void> looks(Runs runs, {Runs? alive}) async {
    runs.look();
    await clock.pass(Runs.lookAtTheOldAfter);
    alive?.touch();
    runs.lookAtTheOld();
    await clock.pass(Runs.lookAgainAfter - Runs.lookAtTheOldAfter);
    alive?.touch();
    runs.lookAgain();
  }

  test('on a computer a window that is open is not dead, whatever the clock says, and a dead one is found after three minutes', () async {
    final alive = run();
    final dead = run(process: 2);
    dead.store.append('events-${dead.runs.id}-q-x', [{'n': 1}]);
    clock.wall += const Duration(days: 3).inMilliseconds;
    final now = run(process: 3);
    now.runs.look();
    expect(now.runs.takeDead(), isEmpty);
    expect(now.runs.mayTake('events-${dead.runs.id}-q-x'), isFalse);
    await looks(now.runs, alive: alive.runs);
    final found = now.runs.takeDead();
    expect(found.map((run) => run.id), [dead.runs.id]);
    expect(found.single.isWatched, isTrue);
    expect(found.single.uptimeMs, 0);
    expect(now.runs.mayTake('events-${dead.runs.id}-q-x'), isTrue);
    expect(now.runs.mayTake('events-${alive.runs.id}-q-x'), isFalse);
    expect(now.runs.takeDead(), isEmpty);
  });

  test('one that dies soon after each start is found by the third that sees it, also with the clock set back between', () async {
    final dead = run();
    for (var i = 0; i < 2; i += 1) {
      final short = run()..runs.look();
      short.runs.leave();
      await clock.pass(const Duration(minutes: 4));
    }
    clock.wall -= const Duration(days: 1).inMilliseconds;
    final back = run()..runs.look();
    expect(back.runs.takeDead(), isEmpty, reason: 'the count begins again');
    back.runs.leave();
    clock.wall += const Duration(days: 1, minutes: 4).inMilliseconds;
    final third = run()..runs.look();
    third.runs.leave();
    clock.wall += const Duration(minutes: 4).inMilliseconds;
    final last = run()..runs.look();
    expect(last.runs.takeDead().map((run) => run.id), [dead.runs.id]);
  });

  test('two runs that find what a dead one left: one takes it all, and once it is gone the next one may', () async {
    final dead = run(process: 9);
    final keys = [for (final name in ['a', 'b']) 'message-${dead.runs.id}-$name-x'];
    for (final key in keys) {
      dead.store.write(key, {'n': 1});
    }
    final one = run(isPhone: true, process: 2)..runs.look();
    final two = run(isPhone: true, process: 2)..runs.look();
    expect([one.runs.takeDead().length, two.runs.takeDead().length], [1, 0]);
    expect(keys.map(one.runs.mayTake), everyElement(isTrue));
    expect(keys.map(two.runs.mayTake), everyElement(isFalse));
    // It dies, or leaves, before it has sent all.
    one.store.remove(keys.first);
    one.runs.leave();
    expect(two.runs.mayTake(keys.last), isTrue);
    two.store.remove(keys.last);
    run(isPhone: true, process: 2).runs.look();
    expect(device.values.keys.where((key) => key.startsWith('claim-')), isEmpty);
  });

  test('a run that claims and dies leaves its claim to the next', () {
    final left = run()..store.write('message-gone-a-x', {'n': 1});
    expect(left.runs.mayTake('message-gone-a-x'), isTrue);
    device.values.remove('run-${left.runs.id}');
    expect(run().runs.mayTake('message-gone-a-x'), isTrue);
  });

  test('a second main in the same process does not find the first one dead', () {
    final one = run(isPhone: true, process: 7);
    final two = run(isPhone: true, process: 7)..runs.look();
    expect(two.runs.takeDead(), isEmpty);
    expect(two.runs.mayTake('events-${one.runs.id}-q-x'), isFalse);
    // A number that the system gives a second time only puts this off.
    final next = run(isPhone: true, process: 8)..runs.look();
    expect(next.runs.takeDead(), hasLength(2));
  });

  test('a hot restart on a computer is no unclean end, and what it left is taken', () async {
    final before = run(isDebug: true);
    final after = run(isDebug: true);
    await looks(after.runs);
    expect(after.runs.takeDead().map((run) => (run.id, run.isWatched)), [(before.runs.id, false)]);
    final another = run(isDebug: true, process: 2);
    final last = run(isDebug: true, process: 3);
    await looks(last.runs, alive: after.runs);
    expect(last.runs.takeDead().map((run) => (run.id, run.isWatched)), [(another.runs.id, true)]);
  });

  test('a hot restart on a phone is no crash for the next process, and a run that still closes keeps what it has', () {
    final before = run(isPhone: true, isDebug: true);
    // What Dart held is gone.
    Runs.forgetLivingForTest();
    final closing = run(isPhone: true, isDebug: true);
    final after = run(isPhone: true, isDebug: true)..runs.look();
    expect(after.runs.takeDead().map((run) => (run.id, run.isWatched)), [(before.runs.id, false)]);
    expect(after.runs.mayTake('events-${closing.runs.id}-q-x'), isFalse);
    closing.runs.leave();
    expect(after.runs.mayTake('events-${closing.runs.id}-q-x'), isTrue);
  });

  test('a run that slept, and was taken for dead, goes on as another', () async {
    final asleep = run();
    final id = asleep.runs.id;
    final now = run(process: 2);
    await looks(now.runs);
    expect(now.runs.takeDead(), hasLength(1));
    asleep.runs.touch();
    expect(asleep.runs.id, isNot(id));
    expect(asleep.store.run, asleep.runs.id);
    expect(device.has('run-${asleep.runs.id}'), isTrue);
    expect(now.runs.mayTake('events-$id-q-x'), isTrue);
    expect(asleep.runs.mayTake('events-$id-q-x'), isFalse);
  });

  test('a mark that anybody may have written harms nothing, and an ID that is none is left out', () async {
    device.values['run-a'] = '{"touches":"x","at":"y","identity":[1],"release":{"version":3},"isWatched":true}';
    device.values['run-b'] = '{"touches":1,"identity":{"sessionId":"Alice","installationId":"0193F2A47C1E7ABC8DEF0123456789AB"}}';
    device.values['run-c'] = 'no JSON';
    device.values['runs-seen'] = '{"a":{"touches":"x","since":"z","by":[]},"b":7}';
    final now = run();
    await looks(now.runs);
    final found = {for (final run in now.runs.takeDead()) run.id: run};
    expect(found.keys, unorderedEquals(['a', 'b', 'c']));
    expect(found['a']?.lastSeenAt, isNull);
    expect(found['a']?.release, isEmpty);
    expect(found['b']?.identity, {'installationId': '0193f2a4-7c1e-7abc-8def-0123456789ab'});
  });

  test('a device that refuses holds no run back', () async {
    device.isRefusing = true;
    final one = run();
    one.runs
      ..look()
      ..touch()
      ..rest(true)
      ..leave()
      ..comeBack();
    expect(one.runs.mayTake('events-${one.runs.id}-q-x'), isTrue);
  });
}
