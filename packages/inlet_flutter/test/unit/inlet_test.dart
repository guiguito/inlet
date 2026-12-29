import 'dart:async';
import 'dart:ui' show AppExitResponse;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/harness.dart';

const minute = Duration(minutes: 1);

void main() {
  Harness.binding;
  tearDown(() {
    Inlet.coreForTest.stopListeningForTest();
    Harness.binding.resetInternalState();
    Inlet.restartForTest(null);
  });

  group('the start', () {
    test('a secret key, an empty version and a wrong prefix throw in debug, and in release run app and say why once', () async {
      for (final (key, version, database, address) in [
        ('isk_secret', '1.0.0', 'prb_one', 'https://inlet.example'),
        ('', '1.0.0', 'prb_one', 'https://inlet.example'),
        ('ipk_x', '  ', 'prb_one', 'https://inlet.example'),
        ('ipk_x', '1.0.0', 'cdb_one', 'https://inlet.example'),
        ('ipk_x', '1.0.0', 'prb_one', 'inlet.example'),
        ('ipk_x', '1.0.0', 'prb_one', 'https://a.example?x=1'),
        ('ipk_x', '1.0.0', 'prb_one', 'https://a.example/v1'),
        ('ipk_x', '1.0.0', 'prb_one', 'https://a.example/inlet/v1/'),
      ]) {
        final debug = Harness(mode: BuildMode.debug)..useDatabase(database);
        expect(
          () => debug.init(key: key, release: InletRelease(version), baseUrl: address),
          throwsA(isA<ArgumentError>().having((error) => '$error', 'text', isNot(contains('isk_secret')))),
        );
        final release = Harness()..useDatabase(database);
        var ran = 0;
        release.init(key: key, release: InletRelease(version), baseUrl: address, app: () => ran += 1);
        release.init(key: key, release: InletRelease(version), baseUrl: address, app: () => ran += 1);
        await settle();
        expect(ran, 2);
        expect(release.said.where((text) => text.contains('start')), hasLength(1), reason: '${release.said}');
        expect(release.platform.asked, isEmpty);
        expect(release.device.values, isEmpty);
        expect(release.probe.told, isEmpty);
      }
    });

    test('app runs once for each init, also for a second one, and init makes no binding while app is given', () async {
      final run = Harness();
      var ran = 0;
      run.init(app: () => ran += 1);
      run.init(app: () => ran += 1);
      await settle();
      expect(ran, 2);
      expect(run.said.where((text) => text.contains('again')), hasLength(1));
      expect(run.probe.told.where((what) => what == 'start'), hasLength(1));
    });

    test('an error of app is the application’s, and the SDK has begun', () async {
      final run = Harness();
      expect(() => run.init(app: () => throw StateError('mine')), throwsStateError);
      await settle();
      expect(run.probe.told, containsAllInOrder(['start', 'opened', 'inFront']));
    });

    test('what a module throws reaches nobody, and holds no other', () async {
      final run = Harness();
      run.init();
      run.probe.during = (what) => throw StateError('in $what');
      await settle();
      Harness.hide();
      Harness.show();
      Inlet.setUserId('a');
      await Inlet.close();
      expect(run.probe.told, containsAll(['opened', 'inFront', 'hidden', 'shown 0', 'user a', 'closed']));
      expect(run.said.where((text) => text.contains('StateError')), isNotEmpty);
    });

    test('what happens before readRelease has answered waits, and leaves with its version', () async {
      final run = Harness()..online();
      final version = Completer<InletRelease>();
      run.init(release: null, readRelease: () => version.future);
      run.probe.record('early');
      await settle();
      expect(run.device.everything, contains('early'), reason: 'it is on the device before the version');
      expect(run.probe.told, ['start']);
      expect(run.platform.asked, isEmpty);
      version.complete(const InletRelease('2.0.0', build: '7'));
      await settle();
      expect(run.probe.told.take(3), ['start', 'opened', 'session launch']);
      expect(run.core.release?.version, '2.0.0');
      await Inlet.flush();
      expect(run.arrived(), ['early']);
      expect(run.core.runs.release, {'version': '2.0.0', 'build': '7'});
    });

    test('a readRelease that throws, or never answers, keeps nothing from opening and is said once', () async {
      for (final read in <Future<InletRelease> Function()>[
        () => throw StateError('no plugin'),
        () async => throw StateError('no plugin'),
        () async => const InletRelease(''),
        () => Completer<InletRelease>().future,
      ]) {
        final run = Harness();
        var ran = false;
        run.init(release: null, readRelease: read, app: () => ran = true);
        run.probe.record('early');
        expect(ran, isTrue);
        await run.clock.pass(const Duration(seconds: 11));
        expect(run.probe.told, ['start', 'refused']);
        expect(run.said.where((text) => text.contains('readRelease threw, gave')), hasLength(1));
        expect(run.device.everything, isNot(contains('early')));
        expect(run.probe.isStarted, isFalse);
        await Inlet.flush();
        await Inlet.close();
        expect(run.device.values.keys.where((key) => key.startsWith('run-')), isEmpty);
      }
    });

    test('a folder that never comes, or is refused, keeps everything in memory', () async {
      final never = Harness()..platform.folder = Completer();
      never.init();
      never.probe.record('a');
      await never.clock.pass(const Duration(seconds: 11));
      expect(never.probe.told, contains('inFront'));
      expect(never.said.where((text) => text.contains('refuses to store')), hasLength(1));
      expect(never.probe.waiting, hasLength(1));
      expect(never.core.identity.isEphemeral, isTrue);
    });

    test('a debug build sends as a release does, from files of its own', () async {
      final debug = Harness(mode: BuildMode.debug)..online();
      debug.init();
      debug.probe.record('a');
      await Inlet.flush();
      expect(debug.arrived(), ['a']);
      expect(debug.platform.openedFolder, 'inlet-debug');
      final release = Harness();
      release.init();
      await settle();
      expect(release.platform.openedFolder, 'inlet');
    });

    test('another isolate is told that it does nothing, and its app runs', () async {
      final run = Harness()..platform.isMainIsolate = false;
      var ran = false;
      run.init(app: () => ran = true);
      Inlet.setUserId('a');
      await settle();
      expect(ran, isTrue);
      expect(run.said, hasLength(2));
      expect(run.probe.told, isEmpty);
    });
  });

  group('close, then init', () {
    test('in one turn, with the same database: nothing is lost, sent twice or announced twice', () async {
      final run = Harness()..online();
      run.init(userId: 'ana');
      await settle();
      run.probe.record('one');
      final before = run.probe;
      final session = run.core.identity.currentSessionId;
      unawaited(Inlet.close());
      run.init();
      final after = run.probe;
      expect(after, isNot(before));
      after.record('two');
      await settle();
      await Inlet.flush();
      expect(run.arrived()..sort(), ['one', 'two']);
      expect([...before.told, ...after.told].where((what) => what == 'announced'), hasLength(1));
      expect(run.core.identity.currentSessionId, session);
      expect(run.core.identity.userId, 'ana');
      expect(before.told, containsAllInOrder(['stop', 'leave', 'closed']));
      expect(run.device.values.keys.where((key) => key.startsWith('run-')), hasLength(1));
    });

    test('in one turn, with another database: what waited for the first stays its own', () async {
      final run = Harness();
      run.init();
      await settle();
      run.probe.record('one');
      unawaited(Inlet.close());
      run.useDatabase('prb_two');
      run.init();
      run.probe.record('two');
      await run.clock.pass(const Duration(seconds: 5));
      run.online();
      await Inlet.flush();
      expect(run.arrived('prb_two'), ['two']);
      run.platform.asked.clear();
      unawaited(Inlet.close());
      run.useDatabase('prb_one');
      run.init();
      await settle();
      await Inlet.flush();
      expect(run.arrived(), ['one']);
    });

    test('before the folder is known: both are written, in the order they came', () async {
      final run = Harness();
      final folder = run.platform.folder = Completer();
      run.init();
      run.probe.record('one');
      unawaited(Inlet.close());
      run.init();
      run.probe.record('two');
      await run.clock.pass(const Duration(seconds: 3));
      folder.complete();
      await settle();
      expect(run.probe.waiting, hasLength(2));
      run.online();
      await Inlet.flush();
      expect(run.arrived(), ['one', 'two']);
      expect(run.device.values.keys.where((key) => key.startsWith('run-')), hasLength(1));
    });

    test('what the first could not send is looked at as soon as it has ended', () async {
      final run = Harness()..platform.answer = (_) => Completer<HttpAnswer>().future;
      run.init();
      await settle();
      run.probe.record('one');
      final done = Inlet.close();
      run.init();
      await settle();
      final after = run.probe..told.clear();
      await run.clock.pass(const Duration(seconds: 3));
      await done;
      expect(after.told, contains('looked'));
      expect(after.core.runs.mayTake(after.core.store.keys('events-').first), isTrue);
    });

    test('close ends within two seconds and a half of a server that never answers, and twice is once', () async {
      final run = Harness()..platform.answer = (_) => Completer<HttpAnswer>().future;
      run.init();
      await settle();
      run.probe.record('one');
      var ended = 0;
      unawaited(Inlet.close().then((_) => ended += 1));
      unawaited(Inlet.close().then((_) => ended += 1));
      await run.clock.pass(const Duration(milliseconds: 2500));
      expect(ended, 2);
      expect(run.probe.told.where((what) => what == 'closed'), hasLength(1));
      expect(run.device.everything, contains('one'));
      expect(run.clock.running, 0, reason: 'no timer is left');
    });

    test('a device that refuses: what the first kept in memory is the next one’s', () async {
      final run = Harness(hasDevice: false);
      run.init();
      await settle();
      run.probe.record('one');
      final done = Inlet.close();
      await settle();
      await done;
      run.platform.asked.clear();
      run.init();
      run.online();
      await Inlet.flush();
      expect(run.arrived(), ['one']);
    });

    test('after close, calls do nothing, and forget reaches the one that still closes', () async {
      final run = Harness()..platform.answer = (_) => Completer<HttpAnswer>().future;
      run.init();
      await settle();
      run.probe.record('one');
      final before = run.probe;
      unawaited(Inlet.close());
      before.record('no');
      run.init();
      await settle();
      final id = run.core.identity.installationFor(isConfig: false)!;
      expect(run.device.everything, contains(id));
      before.told.clear();
      run.core.identity.forget();
      expect(before.told, ['forget']);
      expect(run.device.everything, isNot(contains(id)));
      expect(run.device.everything, isNot(contains('no}')));
    });
  });

  group('hidden and shown', () {
    test('what the application records as it is hidden is written without a frame', () async {
      final run = Harness(platform: 'android')..online();
      run.init();
      await settle();
      final mine = _Observer((state) {
        if (state == AppLifecycleState.hidden) run.probe.record('as it is hidden');
      });
      Harness.binding.addObserver(mine);
      addTearDown(() => Harness.binding.removeObserver(mine));
      Harness.show();
      await settle();
      Harness.hide();
      expect(run.device.everything, contains('as it is hidden'));
      await run.clock.pass(const Duration(milliseconds: 1));
      expect(run.arrived(), ['as it is hidden']);
    });

    test('a phone’s run that was never in front has no session and no unclean end', () async {
      final device = FakeDevice();
      final clock = FakeClock();
      final run = Harness(device: device, platform: 'android', process: 1, clock: clock);
      run.init();
      run.core.runs.isWatched = true;
      await settle();
      run.probe.record('for a message');
      expect(run.probe.told, ['start', 'opened', 'looked']);
      expect(run.core.identity.currentSessionId, isNull);
      expect(device.lines.values.first.first, isNot(contains('session')));
      run.kill();
      final next = Harness(device: device, platform: 'android', process: 2, clock: clock);
      next.init();
      await settle();
      expect(next.core.runs.takeDead().map((run) => run.isWatched), [false]);
    });

    test('a phone killed in front is one unclean end, once; hidden, swiped away or left it is none', () async {
      for (final (ending, count, watched) in [
        (() {}, 1, 1),
        (Harness.hide, 1, 0),
        (() { Harness.hide(); Harness.detach(); }, 0, 0),
        (() { Harness.hide(); Harness.show(); }, 1, 1),
      ]) {
        final device = FakeDevice();
        final clock = FakeClock();
        final run = Harness(device: device, platform: 'ios', process: 1, clock: clock);
        run.init();
        await settle();
        run.core.runs
          ..isWatched = true
          ..watchedFor = 'x';
        Harness.show();
        await settle();
        ending();
        run.kill();
        Harness.binding.resetInternalState();
        final two = Harness(device: device, platform: 'ios', process: 2, clock: clock)..init();
        await settle();
        final dead = two.core.runs.takeDead();
        expect(dead, hasLength(count));
        expect(dead.where((run) => run.isWatched), hasLength(watched));
        if (watched == 1) {
          expect(dead.first.watchedFor, 'x');
          expect(dead.first.release, {'version': '1.0.0'});
          expect(dead.first.identity.keys, containsAll(['sessionId', 'installationId', 'appVersion']));
        }
        two.core.runs.look();
        expect(two.core.runs.takeDead(), isEmpty);
        two.kill();
        Harness.binding.resetInternalState();
      }
    });

    test('a run left with the back button leaves its queue to the next one in the same process', () async {
      final device = FakeDevice();
      final clock = FakeClock();
      final run = Harness(device: device, platform: 'android', process: 1, clock: clock);
      run.init();
      Harness.show();
      await settle();
      run.probe.record('one');
      Harness.hide();
      Harness.detach();
      run.kill();
      Harness.binding.resetInternalState();
      final next = Harness(device: device, platform: 'android', process: 1, clock: clock)..online();
      next.init();
      await settle();
      expect(next.core.runs.takeDead(), isEmpty);
      await Inlet.flush();
      expect(next.arrived(), ['one']);
    });

    test('a run that was detached and is shown again has its mark back, and another ID when its queue was taken', () async {
      final device = FakeDevice();
      final run = Harness(device: device, platform: 'android');
      run.init();
      Harness.show();
      await settle();
      final id = run.core.runs.id;
      Harness.hide();
      Harness.detach();
      expect(device.has('run-$id'), isFalse);
      Harness.show();
      expect(device.has('run-$id'), isTrue);
      Harness.hide();
      Harness.detach();
      device
        ..values['claim-$id'] = '{"by":"other"}'
        ..values['run-other'] = '{"touches":1,"process":1}';
      Harness.show();
      expect(run.core.runs.id, isNot(id));
      expect(device.has('run-${run.core.runs.id}'), isTrue);
    });

    test('a computer that asked whether it may quit and did not has its mark back within a minute', () async {
      final run = Harness();
      run.init();
      await settle();
      expect(await Harness.binding.handleRequestAppExit(), AppExitResponse.exit);
      expect(run.device.values.keys.where((key) => key.startsWith('run-')), isEmpty);
      expect(run.core.isHidden, isTrue);
      run.probe.record('while it is asked');
      expect(run.device.everything, contains('while it is asked'));
      await run.clock.pass(minute);
      expect(run.device.has('run-${run.core.runs.id}'), isTrue);
      expect(run.core.isHidden, isFalse);
    });

    test('a return after the timeout begins a session, and a machine that slept is away for as long', () async {
      final run = Harness(platform: 'ios');
      run.init();
      Harness.show();
      await settle();
      final first = run.core.identity.currentSessionId;
      Harness.hide();
      run.clock.wall += const Duration(minutes: 10).inMilliseconds;
      Harness.show();
      expect(run.probe.told.last, 'shown 600');
      expect(run.core.identity.currentSessionId, first);
      Harness.hide();
      // The machine's own clock stood still.
      run.clock.wall += const Duration(minutes: 31).inMilliseconds;
      Harness.show();
      expect(run.core.identity.currentSessionId, isNot(first));
      expect(run.probe.told, contains('session resume'));
    });

    test('a hot restart begins a session and leaves no listener of the run before', () async {
      final run = Harness(platform: 'android', mode: BuildMode.debug);
      run.init();
      Harness.show();
      await settle();
      run.core.runs.isWatched = true;
      run.core.runs.touch();
      final before = run.probe;
      run
        ..removeListeners()
        ..begin();
      run.init();
      await settle();
      expect(run.probe.told, contains('session launch'));
      expect(run.core.runs.takeDead().map((run) => run.isWatched), [false]);
      before.told.clear();
      Harness.hide();
      expect(before.told, isEmpty);
    });

    test('a tab that wakes and was taken for dead is another before anything is written, and follows a no', () async {
      final run = Harness(platform: 'web');
      run.init();
      await settle();
      final id = run.core.runs.id;
      run.platform.hidden!();
      run.device
        ..values.remove('run-$id')
        ..values['run-other'] = '{"touches":1}'
        ..values['claim-$id'] = '{"by":"other"}'
        ..values.remove('installation-id')
        ..values['analytics-opt-out'] = '{"optedOut":true}';
      run.probe.during = (what) {
        if (what.startsWith('shown')) run.probe.record('awake');
      };
      run.probe.told.clear();
      run.platform.shown!();
      expect(run.device.lines.keys.single, isNot(contains(id)));
      expect(run.device.lines.values.single.single, isNot(contains('installation')));
      expect(run.probe.told.indexOf('forget'), lessThan(run.probe.told.indexOf('shown 0')));
    });

    test('a phone’s run that is inactive alone is not in front of a person yet', () async {
      final run = Harness(platform: 'ios');
      run.init();
      await settle();
      Harness.go(const [AppLifecycleState.inactive]);
      expect(run.core.isInFront, isFalse);
      Harness.go(const [AppLifecycleState.resumed]);
      expect(run.core.isInFront, isTrue);
    });

    test('a page that closes leaves, and one that comes back is there again', () async {
      final run = Harness(platform: 'web');
      run.init();
      await settle();
      run.platform.gone!();
      expect(run.probe.told, containsAllInOrder(['hidden', 'leave']));
      expect(run.device.values.keys.where((key) => key.startsWith('run-')), isEmpty);
      run.platform.shown!();
      expect(run.device.has('run-${run.core.runs.id}'), isTrue);
    });
  });

  test('a module is told that analytics went off because another window said no', () async {
    final run = Harness();
    run.init();
    await settle();
    run.device.values
      ..remove('installation-id')
      ..['analytics-opt-out'] = '{"optedOut":true}';
    run.probe.told.clear();
    await run.clock.pass(minute);
    expect(run.probe.told, ['analytics false', 'forget', 'looked']);
  });

  test('what hears the page may fail, and nothing of a page is heard under a test', () async {
    final run = Harness(platform: 'web');
    run.init();
    run.core.listenToPage((_) => throw StateError('mine'));
    run.platform.page!(const PageError(message: 'x', file: '', line: 0, column: 0, stack: ''));
    await settle();
    expect(run.said.where((text) => text.contains('StateError')), hasLength(1));
    final muted = Harness(platform: 'web', isUnderTest: true)..init();
    muted.core.listenToPage((_) {});
    expect(muted.platform.page, isNull);
  });

  group('the zone of app', () {
    test('on the web it hears what nobody caught, and passes it on', () async {
      final run = Harness(platform: 'web');
      final heard = <Object>[];
      final around = <Object>[];
      await runZonedGuarded(() async {
        Inlet.coreForTest.hearUncaught = (error, _) => heard.add(error);
        run.init(app: () {
          scheduleMicrotask(() => throw StateError('later'));
          throw StateError('now');
        });
        await settle();
      }, (error, _) => around.add(error));
      expect(heard, hasLength(2));
      expect(around, hasLength(2));
    });

    test('one zone for the page: after close and init, and for an init inside app, an error is heard once and by the last', () async {
      final heard = <String>[];
      final around = <Object>[];
      await runZonedGuarded(() async {
        final run = Harness(platform: 'web');
        run
          ..hear = ((error, _) => heard.add('first $error'))
          ..begin();
        late Zone first;
        run.init(app: () => first = Zone.current);
        await settle();
        first.scheduleMicrotask(() => throw 'a');
        await settle();
        final done = Inlet.close();
        first.scheduleMicrotask(() => throw 'b');
        await settle();
        await done;
        run.hear = (error, _) => heard.add('second $error');
        first.run(() => run.init(app: () {
          expect(Zone.current, same(first));
          scheduleMicrotask(() => throw 'c');
          throw 'd';
        }));
        await settle();
        first.scheduleMicrotask(() => throw 'e');
        await settle();
      }, (error, _) => around.add(error));
      expect(heard, ['first a', 'second d', 'second c', 'second e']);
      expect(around, ['a', 'b', 'd', 'c', 'e']);
    });

    test('without app, what the SDK asks for runs in the zone of init, wherever it was touched before', () async {
      final run = Harness();
      Inlet.setUserId('a');
      Zone? zone;
      final mine = Zone.current.fork();
      mine.run(() => Inlet.init(
        baseUrl: 'https://inlet.example', publishableKey: 'ipk_x',
        readRelease: () async {
          zone = Zone.current;
          return const InletRelease('1');
        },
      ));
      await settle();
      expect(run.probe.told, contains('opened'));
      expect(zone, same(mine));
    });

    test('elsewhere, and under a test, app has the zone of the call', () async {
      for (final run in [Harness(), Harness(platform: 'web', isUnderTest: true)]) {
        Inlet.coreForTest.hearUncaught = (_, _) {};
        Zone? zone;
        run.init(app: () => zone = Zone.current);
        expect(zone, Zone.current);
      }
    });
  });

  group('forget', () {
    test('forgetting leaves the ID in no file, mark, queue or database', () async {
      final device = FakeDevice();
      final clock = FakeClock();
      final one = Harness(device: device, clock: clock)..databaseId = 'prb_other';
      one.begin();
      one.init();
      await settle();
      one.probe.record('of another database');
      final id = one.core.identity.installationFor(isConfig: false)!;
      one.kill();
      final two = Harness(device: device, clock: clock);
      two.init();
      await settle();
      two.probe.record('here');
      expect(id.allMatches(device.everything).length, greaterThan(3));
      two.core.identity.forget();
      expect(device.everything, isNot(contains(id)));
      expect(device.everything, contains('of another database'));
      two.core.identity.setAnalyticsOn(true);
      expect(two.core.identity.installationFor(isConfig: false), isNot(id));
      await two.clock.pass(const Duration(minutes: 4));
      expect(device.everything, isNot(contains(id)));
      expect(two.core.runs.takeDead().single.identity, isNot(contains('installationId')));
    });

    test('before the folder is known it reaches what earlier runs left, once it is', () async {
      final device = FakeDevice();
      final clock = FakeClock();
      final one = Harness(device: device, clock: clock);
      one.init();
      await settle();
      one.probe.record('a');
      final id = one.core.identity.installationFor(isConfig: false)!;
      one.kill();
      final two = Harness(device: device, clock: clock);
      final folder = two.platform.folder = Completer();
      two.init();
      two.core.identity.forget();
      expect(two.core.identity.installationFor(isConfig: true), isNull);
      folder.complete();
      await settle();
      expect(device.everything, isNot(contains(id)));
    });

    test('before the folder is known, and closed at once: the next one forgets, and so does the one that is over', () async {
      for (final again in [true, false]) {
        final device = FakeDevice();
        final clock = FakeClock();
        final one = Harness(device: device, clock: clock);
        one.init();
        await settle();
        one.probe.record('a');
        final id = one.core.identity.installationFor(isConfig: false)!;
        one.kill();
        final two = Harness(device: device, clock: clock);
        final folder = two.platform.folder = Completer();
        two.init();
        two.core.identity.forget();
        unawaited(Inlet.close());
        if (again) two.init();
        await clock.pass(const Duration(seconds: 3));
        folder.complete();
        await settle();
        expect(device.everything, isNot(contains(id)));
        two.kill();
      }
    });

    test('it is told to a module that never started, and another window follows within a minute', () async {
      final device = FakeDevice();
      final clock = FakeClock();
      final one = Harness(device: device, clock: clock);
      one.init();
      await settle();
      final first = one.core;
      final id = first.identity.installationFor(isConfig: false)!;
      final probe = one.probe..record('a');
      final two = Harness(device: device, clock: clock);
      final idle = two.probe;
      two.core.store.open(device);
      device.values[Store.optOut] = '{"optedOut":true}';
      two.core.identity.forget();
      expect(idle.told, ['forget']);
      expect(idle.options, isNull);
      probe.told.clear();
      await clock.pass(minute);
      expect(probe.told, contains('forget'));
      expect(first.identity.isAnalyticsOn, isFalse);
      expect(device.everything, isNot(contains(id)));
      first.stopListeningForTest();
    });
  });

  group('under a test', () {
    testWidgets('main() with Inlet.init and an empty key has no timer, no handler, no file and no request', (tester) async {
      final run = Harness(isUnderTest: true);
      final handlers = (FlutterError.onError, PlatformDispatcher.instance.onError);
      final zone = Zone.current;
      Inlet.init(
        baseUrl: '',
        publishableKey: '',
        readRelease: () => throw StateError('no plugin'),
        crash: const CrashOptions(databaseId: ''),
        analytics: const AnalyticsOptions(databaseId: ''),
        app: () {
          expect(Zone.current, zone);
          runApp(const SizedBox());
        },
      );
      run.probe.record('a');
      await tester.pump();
      await Inlet.flush();
      Harness.hide();
      await Inlet.close();
      expect(run.clock.timers, isEmpty);
      expect((FlutterError.onError, PlatformDispatcher.instance.onError), handlers);
      expect(run.device.log, isEmpty);
      expect(run.platform.openedFolder, isNull);
      expect(run.platform.asked, isEmpty);
      expect(run.probe.told, isNot(contains('hidden')));
      Harness.show();
    });

    testWidgets('the platform that is here is known as a test, and a second main replaces the first', (tester) async {
      Inlet.restartForTest(null);
      void main() => Inlet.init(baseUrl: '', publishableKey: '', support: const SupportOptions(databaseId: ''), app: () => runApp(const SizedBox()));
      main();
      final first = Inlet.coreForTest;
      expect(first.isMuted, isTrue);
      main();
      expect(Inlet.coreForTest, isNot(first));
      await tester.pump();
    });

    test('runInTests makes it a run', () async {
      final run = Harness(isUnderTest: true)..online();
      Inlet.init(baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1'), runInTests: true, app: () {});
      run.probe.record('a');
      await Inlet.flush();
      expect(run.arrived(), ['a']);
    });
  });

  test('files that are broken, of any kind, hold nothing back', () async {
    final device = FakeDevice();
    for (final key in ['installation-id', 'analytics-opt-out', 'crash-flags', 'session', 'runs-seen', 'run-', 'run-x', 'claim-x', 'claim-', 'events--', 'events-x-early-y', 'x']) {
      for (final platform in ['linux', 'android', 'web']) {
        for (final text in ['', '[', '[]', '3', 'null', '{"by":3,"id":{},"flags":{},"rows":3,"touches":{},"identity":3}', '\u0000']) {
          device
            ..values.clear()
            ..values[key] = text
            ..lines['events-x-q-y'] = [text];
          final run = Harness(device: device, platform: platform)..online();
          run.init();
          Harness.show();
          await run.clock.pass(const Duration(minutes: 4));
          run.probe.record('a');
          await Inlet.flush();
          run.core.identity.forget();
          await Inlet.close();
          expect(run.arrived(), ['a'], reason: '$key $text');
          expect(run.said.where((said) => said.contains('failed in the SDK')), isEmpty, reason: '$key $text');
          Harness.binding.resetInternalState();
        }
      }
    }
  });

  test('a device that is full in the middle of a run loses nothing of it', () async {
    final run = Harness();
    run.init();
    await settle();
    run.probe.record('one');
    run.device.isFull = true;
    run.probe.record('two');
    Inlet.reset();
    await run.clock.pass(const Duration(minutes: 3));
    final done = Inlet.close();
    run.init();
    run.probe.record('three');
    await run.clock.pass(const Duration(seconds: 3));
    await done;
    run
      ..platform.asked.clear()
      ..device.isFull = false
      ..online();
    await Inlet.flush();
    expect(run.arrived(), ['one', 'two', 'three']);
  });

  test('a hook that throws is said, and gives nothing', () async {
    final run = Harness();
    run.init();
    await settle();
    expect(run.core.ask('beforeSend', () => throw StateError('Alice')), isNull);
    expect(run.core.ask<int?>('beforeSend', () => null), (given: null));
    expect(await run.core.askLater<int>('getUserToken', () => throw StateError('Alice')), isNull);
    expect(await run.core.askLater<int>('getUserToken', () async => throw StateError('Alice')), isNull);
    await settle();
    expect(run.said.where((text) => text.contains('threw StateError')), hasLength(3));
    expect(run.said.join(), isNot(contains('Alice')));
  });

  test('hidden before the folder is known, a phone begins its session once it is', () async {
    final run = Harness(platform: 'ios');
    final folder = run.platform.folder = Completer();
    run.init();
    Harness.show();
    Harness.hide();
    expect(run.probe.told, ['start', 'hidden']);
    folder.complete();
    await settle();
    expect(run.probe.told, ['start', 'hidden', 'opened', 'session launch', 'announced', 'inFront', 'looked']);
    expect(run.device.values['run-${run.core.runs.id}'], contains('"isResting":true'));
  });

  test('nothing is begun for an application that uses no module', () async {
    final device = FakeDevice();
    final platform = FakePlatform(device: device);
    Inlet.restartForTest(platform);
    Inlet.init(baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1'), app: () {});
    await settle();
    await Inlet.flush();
    await Inlet.close();
    expect(device.log, isEmpty);
    expect(platform.openedFolder, isNull);
  });

  test('toString of every public class holds no word a person wrote, and no proof', () {
    final texts = [
      const InletRelease('1.0', build: '2', id: 'com.example').toString(),
      InletMessage('a hook threw', error: StateError('Alice')).toString(),
      const CrashOptions(databaseId: 'cdb_1').toString(),
      Inlet.crash.toString(), Inlet.analytics.toString(), Inlet.config.toString(), Inlet.feedback.toString(), Inlet.support.toString(),
    ];
    expect(texts.join(), isNot(contains('Alice')));
  });

  test('of the four that every build says, a missing permission and an address that redirects', () async {
    for (final (mayUse, failure, words) in [
      (false, HttpFailure.network, 'android.permission.INTERNET'),
      (true, HttpFailure.redirect, 'redirect'),
      (true, HttpFailure.network, 'has not answered yet'),
    ]) {
      final run = Harness(platform: 'android')
        ..platform.mayUse = mayUse
        ..platform.answer = (_) => HttpAnswer.none(failure);
      run.init();
      await settle();
      for (var i = 0; i < 5; i += 1) {
        await run.core.client.send('GET', '/x');
      }
      await settle();
      expect(run.said.where((text) => text.contains(words)), hasLength(1), reason: '${run.said}');
      expect(run.said, hasLength(1));
      run.kill();
    }
  });
}

final class _Observer with WidgetsBindingObserver {
  _Observer(this._then);
  final void Function(AppLifecycleState) _then;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => _then(state);
}
