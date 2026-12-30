import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/crash_case.dart';

void main() {
  setUp(() {
    // As an application has them.
    final (flutter, platform) = (FlutterError.onError, PlatformDispatcher.instance.onError);
    addTearDown(() {
      FlutterError.onError = flutter;
      PlatformDispatcher.instance.onError = platform;
    });
    FlutterError.onError = null;
    PlatformDispatcher.instance.onError = null;
  });

  group('what is heard', () {
    test('the handlers that were there before hear every error once, and give Flutter their answer', () async {
      final heard = <String>[];
      var answer = true;
      FlutterError.onError = (details) => heard.add('flutter ${details.exception}');
      PlatformDispatcher.instance.onError = (error, _) {
        heard.add('platform $error');
        return answer;
      };
      final (flutter, platform) = (FlutterError.onError, PlatformDispatcher.instance.onError);
      final device = CrashCase()..start();
      FlutterError.reportError(FlutterErrorDetails(exception: 'one', library: 'widgets library', context: ErrorDescription('building Shop')));
      expect(PlatformDispatcher.instance.onError?.call('two', at('two')), isTrue);
      answer = false;
      expect(PlatformDispatcher.instance.onError?.call('three', at('three')), isFalse);
      expect(heard, ['flutter one', 'platform two', 'platform three']);
      await device.pass();
      expect(device.reports.map((one) => one['kind']), ['render-error', 'exception', 'exception']);
      expect(device.reports.map((one) => (one['exception']! as Map<String, Object?>)['handled']), everyElement(true));
      final closing = Inlet.close();
      expect(FlutterError.onError, same(flutter));
      expect(PlatformDispatcher.instance.onError, same(platform));
      await device.clock.pass(const Duration(seconds: 3));
      await closing;
    });

    test('an error without a handler before is left to the engine', () {
      CrashCase().start();
      expect(PlatformDispatcher.instance.onError?.call('two', StackTrace.current), isFalse);
    });

    test('close and init again and again stack no handlers, also under a tool that came after', () async {
      final device = CrashCase()..start();
      final ours = FlutterError.onError;
      final later = <Object>[];
      void tool(FlutterErrorDetails details) {
        later.add(details.exception);
        ours?.call(details);
      }

      FlutterError.onError = tool;
      for (var i = 0; i < 3; i += 1) {
        unawaited(Inlet.close());
        device.start();
      }
      FlutterError.reportError(const FlutterErrorDetails(exception: 'once'));
      await device.pass();
      expect(later, ['once']);
      expect(device.reports, hasLength(1));
      unawaited(Inlet.close());
      expect(FlutterError.onError, same(tool));
      FlutterError.reportError(const FlutterErrorDetails(exception: 'after'));
      expect(later, ['once', 'after']);
      await device.pass();
      expect(device.reports, hasLength(1));
    });

    test('one error object that passes through several handlers is one report', () async {
      final device = CrashCase()..start();
      try {
        throw StateError('once');
      } on StateError catch (error, stack) {
        final id = Inlet.crash.captureException(error, stackTrace: stack);
        FlutterError.reportError(FlutterErrorDetails(exception: error, stack: stack));
        PlatformDispatcher.instance.onError?.call(error, stack);
        expect(Inlet.crash.captureException(error, stackTrace: stack), id);
      }
      await device.pass();
      expect(device.reports, hasLength(1));
      expect(device.dropped, isEmpty);
    });

    test('a constant that is thrown in two places is two errors', () async {
      final device = CrashCase()..start(crash: options(redaction: keepMessages));
      const same = FormatException('the same');
      Inlet.crash.captureException(same, stackTrace: at('a'));
      Inlet.crash.captureException(same, stackTrace: at('b'));
      await device.pass();
      expect(device.reports, hasLength(2));
    });

    test('two exceptions captured without a trace in two places are two, each at its caller', () async {
      final device = CrashCase()..start(crash: options(redaction: keepMessages, dedupe: null));
      importCart();
      exportCart();
      await device.pass();
      final tops = [for (final report in device.reports) ((report['exception']! as Map<String, Object?>)['frames']! as List<Object?>).first! as Map<String, Object?>];
      expect(tops.map((frame) => frame['function']), ['importCart', 'exportCart']);
      expect(device.dropped, isEmpty);
    });

    test('one captured without a trace, and then heard by a handler, is one report', () async {
      final device = CrashCase()..start();
      final error = Exception('once');
      final id = Inlet.crash.captureException(error);
      PlatformDispatcher.instance.onError?.call(error, at('elsewhere'));
      await device.pass();
      expect(device.reports.map((one) => one['eventId']), [id]);
    });

    test('two errors with the same throwing function on top are two', () async {
      final device = CrashCase()..start(crash: options(appPackages: ['shop']));
      for (final place in ['pay', 'refund']) {
        PlatformDispatcher.instance.onError?.call(StateError('no'), StackTrace.fromString('dart-sdk/lib/errors.dart 307:3  throw_\npackage:shop/a.dart 9:7  $place'));
      }
      await device.pass();
      expect(device.reports, hasLength(2));
      expect(device.dropped, isEmpty);
    });

    test('an error whose toString captures itself, or whose type throws, comes to an end', () async {
      final device = CrashCase()..start();
      final id = Inlet.crash.captureException(_Recursive(), stackTrace: at('a'));
      final other = Inlet.crash.captureException(_Typeless(), stackTrace: at('b'));
      await device.pass();
      expect(device.reports.map((one) => one['eventId']), [id, other]);
      expect(device.reports.map(messageOf), ['<redacted>', '']);
    });

    test('what Flutter calls silent is not captured, and is passed on', () async {
      final heard = <Object>[];
      FlutterError.onError = (details) => heard.add(details.exception);
      final device = CrashCase()..start();
      FlutterError.reportError(const FlutterErrorDetails(exception: 'a picture', silent: true));
      await device.pass();
      expect(heard, ['a picture']);
      expect(device.reports, isEmpty);
    });

    test('without handlers nothing is heard', () {
      CrashCase().start(crash: options(installHandlers: false));
      expect(FlutterError.onError, isNull);
      expect(PlatformDispatcher.instance.onError, isNull);
    });

    test('its echo from the page is none, and what the page alone tells is heard', () async {
      final device = CrashCase(platform: 'web')..start(crash: options(redaction: keepMessages));
      final page = device.platform.page;
      const stack = '    at Object.b (https://shop.example/a.js:12:5)';
      device.core.hearUncaught?.call(StateError('in a timer'), StackTrace.fromString(stack));
      page?.call(const PageError(message: 'Uncaught Error', file: 'https://shop.example/a.js', line: 1, column: 2, stack: stack));
      // Here there is no script: the test runs on the VM.
      page?.call(const PageError(message: 'Uncaught Error: of an extension', file: 'https://other.example/b.js', line: 1, column: 2, stack: ''));
      await device.pass();
      expect(device.reports.map(messageOf), ['Bad state: in a timer']);
      unawaited(Inlet.close());
      expect([device.core.hearUncaught, device.platform.page], [null, null]);
    });
  });

  group('a flood', () {
    test('the same error at 600 frames is one report', () async {
      final device = CrashCase()..start();
      final trace = at('a');
      for (var i = 0; i < 600; i += 1) {
        FlutterError.reportError(FlutterErrorDetails(exception: StateError('at each frame'), stack: trace));
        await device.clock.pass(const Duration(milliseconds: 16));
      }
      await device.pass();
      expect(device.reports, hasLength(1));
      expect(device.dropped.map((one) => one.reason), [DropReason.dedupe]);
    });

    test('thousands of different ones are looked at thirty times a minute, and by hand as many as may wait', () async {
      var asked = 0;
      final device = CrashCase()..start(crash: options(dedupe: null, beforeSend: (envelope) {
        asked += 1;
        return envelope;
      }));
      await device.pass();
      for (var i = 0; i < 2000; i += 1) {
        PlatformDispatcher.instance.onError?.call(StateError('number $i'), at('f$i'));
      }
      expect(asked, 30);
      await settle();
      expect(device.dropped.map((one) => one.reason), [DropReason.queueFull]);
      await device.clock.pass(const Duration(minutes: 1));
      for (var i = 0; i < 2000; i += 1) {
        Inlet.crash.captureMessage('number $i');
      }
      expect(asked, 230);
    });

    test('who hears of a drop and throws, or captures, comes to an end', () async {
      var throws = 0;
      await runZonedGuarded(() async {
        final device = CrashCase()..start(crash: options(beforeSend: (_) => null, redaction: keepMessages));
        Inlet.crash.dropped.listen((one) {
          throws += 1;
          throw StateError('number $throws');
        });
        Inlet.crash.captureMessage('one');
        await device.clock.pass(const Duration(seconds: 1));
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }, (error, stack) => PlatformDispatcher.instance.onError?.call(error, stack));
      expect(throws, inInclusiveRange(2, 40));

      final device = CrashCase()..start(crash: options(enabled: false));
      var captured = 0;
      Inlet.crash.dropped.listen((_) {
        captured += 1;
        Inlet.crash.captureMessage('again');
      });
      Inlet.crash.captureMessage('one');
      await device.clock.pass(const Duration(seconds: 1));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(captured, lessThan(300));
    });
  });

  group('the hooks', () {
    test('a beforeSend that throws lets nothing through and is not captured', () async {
      final device = CrashCase()..start(crash: options(beforeSend: (_) => throw StateError('Alice')));
      final id = Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.reports, isEmpty);
      expect(device.dropped.map((one) => (one.id, one.reason)), [(id, DropReason.beforeSend)]);
      expect(device.said.join(), isNot(contains('Alice')));
      expect(device.said.join(), contains('beforeSend threw StateError'));
    });

    test('one that changes what it was given, or keeps it, changes what leaves alone', () async {
      Map<String, Object?>? kept;
      final context = {'cart': <Object?>[1]};
      final tags = {'a': '1'};
      final device = CrashCase()..start(crash: options(beforeSend: (envelope) {
        kept = envelope;
        envelope.remove('user');
        (envelope['context']! as Map<String, Object?>)['cart'] = 'none';
        envelope['eventId'] = 'mine';
        envelope['kind'] = 'my-kind';
        return envelope;
      }), userId: 'user_1');
      final id = Inlet.crash.captureException(StateError('one'), context: context, tags: tags);
      kept?['kind'] = 'later';
      (kept?['context'] as Map<String, Object?>?)?['cart'] = 'later';
      await device.pass();
      expect(device.reports.single, allOf(containsPair('eventId', id), containsPair('kind', 'my-kind'), containsPair('context', {'cart': 'none'}), isNot(contains('user'))));
      expect([context, tags], [{'cart': [1]}, {'a': '1'}]);
    });

    test('one that gives nonsense drops the report and says why', () async {
      for (final (given, why) in [(<String, Object?>{}, 'eventId'), ({'context': {'at': DateTime(2026)}}, 'timestamp')]) {
        final device = CrashCase()..start(crash: options(beforeSend: (_) => {...given}));
        Inlet.crash.captureMessage('one');
        await device.pass();
        expect(device.reports, isEmpty);
        expect(device.dropped.single.reason, DropReason.bounds, reason: why);
      }
    });

    test('one that captures, by hand or by a handler, is asked once', () async {
      var asked = 0;
      final device = CrashCase()..start(crash: options(beforeSend: (envelope) {
        asked += 1;
        expect(Inlet.crash.captureMessage('inside'), '');
        PlatformDispatcher.instance.onError?.call(StateError('inside'), StackTrace.current);
        return envelope;
      }));
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect((asked, device.reports.length), (1, 1));
    });

    test('one that closes the module, or turns it off, or signs out', () async {
      final device = CrashCase()..start(crash: options(redaction: (words) {
        Inlet.setUserId('user_2');
        return words;
      }, beforeSend: (envelope) {
        unawaited(Inlet.close());
        return envelope;
      }), userId: 'user_1');
      Inlet.crash.captureMessage('one');
      await device.clock.pass(const Duration(seconds: 3));
      expect(device.reports.single['user'], {'id': 'user_1'});

      final other = CrashCase()..start(crash: options(beforeSend: (envelope) {
        Inlet.crash.setEnabled(false);
        return envelope;
      }));
      Inlet.crash.captureMessage('one');
      await other.pass();
      expect(other.reports, isEmpty);
      expect(other.dropped.single.reason, DropReason.disabled);
    });

    test('a redaction that throws gives the marker, and what a message was is said nowhere', () async {
      final device = CrashCase()..start(crash: options(redaction: (words) => throw FormatException(words)));
      Inlet.crash.captureException(StateError('Alice'));
      await device.pass();
      expect(messageOf(device.reports.single), '<redacted>');
      expect('${device.said}${device.device.everything}', isNot(contains('Alice')));
    });
  });

  group('who and when', () {
    test('a report has the user of the error, not of the moment it is written', () async {
      final device = CrashCase()..init(crash: options(dedupe: null), release: null, readRelease: () async => const InletRelease('2.0.0'), userId: 'alice');
      Inlet.crash.captureMessage('of alice');
      Inlet.reset();
      Inlet.setUserId('bob');
      Inlet.crash.captureMessage('of bob');
      Inlet.setUserId(null);
      Inlet.crash.captureMessage('of nobody');
      await device.pass();
      expect(device.reports.map((one) => (one['exception']! as Map<String, Object?>)['type']), ['Message', 'Message', 'Message']);
      expect(device.reports.map((one) => one['user']), [{'id': 'alice'}, {'id': 'bob'}, null]);
      expect(device.reports.map((one) => (one['release']! as Map<String, Object?>)['version']), everyElement('2.0.0'));
    });

    test('an error that captures itself does not extend a session, nor begin one', () async {
      final device = CrashCase()..start();
      await device.pass();
      final first = device.core.identity.currentSessionId;
      PlatformDispatcher.instance.onError?.call('one', at('one'));
      await device.clock.pass(const Duration(minutes: 20));
      PlatformDispatcher.instance.onError?.call('two', at('two'));
      await device.clock.pass(const Duration(minutes: 11));
      PlatformDispatcher.instance.onError?.call('three', at('three'));
      await device.pass();
      expect(device.reports.map((one) => one['sessionId']), [first, first, null]);
      Inlet.crash.captureMessage('by hand');
      await device.pass();
      expect(device.reports.last['sessionId'], allOf(isNotNull, isNot(first)));
    });

    test('identity: false leaves out both IDs, and keeps the user', () async {
      final device = CrashCase()..start(crash: options(identity: false), userId: 'alice');
      await device.pass();
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.reports.single.keys, allOf(contains('user'), isNot(contains('sessionId')), isNot(contains('installationId'))));
    });

    test('the installation goes with a report only while analytics is on, and leaves what waits when it is forgotten', () async {
      final device = CrashCase();
      device.platform.answer = null;
      device.start();
      await device.pass();
      Inlet.crash.captureMessage('without');
      device.core.identity.setAnalyticsOn(true);
      final installation = device.core.identity.installationFor(isConfig: false);
      Inlet.crash.captureException(StateError('with'));
      await device.pass();
      expect(device.kept.map((one) => one['installationId']), [null, installation]);
      device.core.identity.forget();
      expect(device.kept, hasLength(2));
      expect(device.device.everything, isNot(contains('$installation')));
    });

    test('on a phone in the background it leaves without a session, and in front with the one that begins', () async {
      final device = CrashCase(platform: 'android')..start();
      Inlet.crash.captureMessage('before');
      Harness.show();
      await device.pass();
      expect(device.reports.single['sessionId'], isNotNull);
      device.end();

      final hidden = CrashCase(platform: 'android');
      Harness.hide();
      hidden.start();
      Inlet.crash.captureMessage('unseen');
      await hidden.clock.pass(const Duration(seconds: 6));
      expect(hidden.reports.single.containsKey('sessionId'), isFalse);
      Harness.show();
      hidden.end();
    });

    test('a crash flags its session once, whatever becomes of its report', () async {
      final device = CrashCase()..start(crash: options(sampleRate: 0));
      await device.pass();
      device.core.identity.setAnalyticsOn(true);
      final session = device.core.identity.currentSessionId;
      Inlet.crash.captureException(StateError('handled'));
      expect(device.core.identity.pendingFlags(), isEmpty);
      Inlet.crash.captureException(StateError('not handled'), handled: false);
      expect(device.core.identity.pendingFlags().map((flag) => (flag.sessionId, flag.kind)), [(session, 'exception')]);
      Inlet.crash.captureException(StateError('too large'), handled: false, context: {'a': 'x' * 20000});
      expect(device.core.identity.pendingFlags(), hasLength(2));
      await device.pass();
      expect(device.reports, isEmpty);
      expect(device.dropped.map((one) => one.reason), [DropReason.sampled, DropReason.sampled, DropReason.bounds]);
    });

    test('a beforeSend that writes another session into a crash flags the one that crashed', () async {
      final device = CrashCase()..start(crash: options(beforeSend: (envelope) => {...envelope, 'sessionId': '0193f2a4-7c1e-7abc-8def-0123456789ab'}));
      await device.pass();
      device.core.identity.setAnalyticsOn(true);
      Inlet.crash.captureException(StateError('one'), handled: false);
      expect(device.core.identity.pendingFlags().single.sessionId, device.core.identity.currentSessionId);
    });
  });

  group('what is in a report', () {
    test('all of it, and nothing else', () async {
      final device = CrashCase()..init(crash: options(channel: 'beta', tags: {'a': '1'}), release: const InletRelease('1.2.0', build: '7', id: 'com.example'), userId: 'alice');
      Inlet.crash
        ..setTag('b', '2')
        ..setTags({'a': '3'});
      final id = Inlet.crash.captureException(
        StateError('No element'), stackTrace: at('pay'),
        tags: {'c': '4'}, context: {'cart': 3}, fingerprint: ['mine', '{{ default }}'],
      );
      await device.pass();
      expect(device.reports.single, {
        'eventId': id, 'timestamp': '2026-12-29T10:00:00.000Z', 'platform': 'other', 'kind': 'exception', 'sdk': {'name': 'inlet_flutter', 'version': '0.1.0'},
        'release': {'version': '1.2.0', 'build': '7', 'channel': 'beta'}, 'os': {'name': 'linux', 'version': '1', 'arch': 'arm64'},
        'runtime': {'name': 'flutter', 'version': isNotNull}, 'user': {'id': 'alice'}, 'sessionId': isNotNull,
        'exception': {'type': 'StateError', 'message': 'Bad state: No element', 'handled': true, 'frames': [
          {'function': 'pay', 'file': 'package:shop/a.dart', 'line': 1, 'col': 2, 'inApp': true}, {'function': '_rootRun', 'file': '<external>', 'line': 1, 'col': 1, 'inApp': false},
        ]},
        'tags': {'a': '3', 'b': '2', 'c': '4'}, 'context': {'cart': 3}, 'fingerprint': ['mine', '{{ default }}'],
      });
    });

    test('a coded trace goes with it, beside what the application gave', () async {
      final device = CrashCase()..start();
      final coded = StackTrace.fromString("*** *** ***\npid: 4242, tid: 5151, name 1.ui\nos: android arch: arm64 comp: yes sim: no\nbuild_id: 'a93a69d1250d3027e5b3c0c4934939fe'\n    #00 abs 0000007473e7e6ff virt 00000000003a36ff _kDartSnapshotText+0x2936ff\n");
      Inlet.crash.captureException(StateError('one'), stackTrace: coded, context: {'cart': 3});
      Inlet.crash.captureException(ArgumentError('two'), stackTrace: coded, context: {'flutter': 'my own'});
      await device.pass();
      expect(device.reports.first['context'], {'cart': 3, 'flutter': {'buildId': 'a93a69d1250d3027e5b3c0c4934939fe', 'architecture': 'arm64', 'trace': contains('#00')}});
      expect(jsonEncode(device.reports), isNot(contains(RegExp('4242|5151|7473e7e6ff'))));
      expect(device.reports.last['context'], {'flutter': 'my own'});
    });

    test('a context that is no JSON is left out, and the report goes', () async {
      final device = CrashCase()..start();
      final itself = <String, Object?>{};
      itself['me'] = itself;
      Inlet.crash.captureException(StateError('one'), context: itself);
      Inlet.crash.captureException(StateError('two'), stackTrace: at('two'), context: {'at': DateTime(2026)});
      await device.pass();
      expect(device.reports.map((one) => one.containsKey('context')), [false, false]);
      expect(device.said.where((one) => one.contains('no JSON')), [contains('"me"'), contains('"at"')]);
    });

    test('captureReport takes a whole envelope, redacts its message and fills in the rest', () async {
      final device = CrashCase()..start(userId: 'alice');
      final id = Inlet.crash.captureReport({'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libapp.so'}, 'tags': {'a': 1}});
      Inlet.crash.captureReport({'kind': 'exception', 'exception': {'type': 'JavaError', 'message': 'for Alice', 'handled': true}, 'installationId': 'x', 'nonsense': 1});
      Inlet.crash.captureReport({'kind': 'native', 'native': {'fault': Object()}});
      await device.pass();
      expect(device.reports.first, allOf(containsPair('eventId', id), containsPair('kind', 'native'), containsPair('user', {'id': 'alice'}), containsPair('tags', {'a': '1'})));
      expect(messageOf(device.reports.last), '<redacted>');
      expect(device.dropped.single.reason, DropReason.bounds);
    });

    test('its toString holds no word of it', () async {
      final device = CrashCase()..start(crash: options(redaction: keepMessages, beforeSend: (one) => messageOf(one) == 'Bob' ? null : one));
      Inlet.crash
        ..captureMessage('Alice')
        ..captureMessage('Bob');
      await device.pass();
      expect('${device.sent}${device.dropped}', allOf(isNot(contains('Alice')), isNot(contains('Bob')), contains('group')));
    });
  });

  group('what waits, and leaves', () {
    test('it is on the device before the call returns, and what the server answered leaves it', () async {
      final device = CrashCase()..start();
      await device.pass();
      final id = Inlet.crash.captureMessage('one');
      expect(device.kept.single['eventId'], id);
      await device.pass();
      expect(device.kept, isEmpty);
      expect(device.sent.map((one) => (one.id, one.reportId, one.groupId, one.isNewGroup, one.isRegression)), [(id, 'rep_1', 'grp_1', true, false)]);
      expect(device.sent.single.envelope, device.reports.single);
    });

    test('several go together, and the answer tells which', () async {
      final device = CrashCase()..init(release: null, readRelease: () async => const InletRelease('1.0.0'));
      device.answer = (reports) => jsonAnswer(200, {'results': [
        for (final (index, _) in reports.indexed) index == 1 ? {'ok': false, 'index': index, 'error': {'code': 'invalid'}} : {'ok': true, 'index': index, 'reportId': 'rep_$index', 'groupId': 'g', 'isNewGroup': false, 'isRegression': true},
      ]});
      final ids = [for (var i = 0; i < 3; i += 1) Inlet.crash.captureMessage('Alice $i')];
      await device.pass();
      // The same to the server, redacted: once a day.
      expect(device.dropped.map((one) => one.reason), [DropReason.dedupe, DropReason.dedupe]);
      expect(device.sent.map((one) => one.id), [ids.first]);
      for (var i = 0; i < 3; i += 1) {
        Inlet.crash.captureReport({'kind': 'message', 'exception': {'type': 'T$i', 'message': '', 'handled': true}});
      }
      await device.pass();
      expect(device.platform.asked.last.url.path, '/v1/crash-databases/cdb_one/reports/batch');
      expect(device.sent, hasLength(3));
      expect(device.dropped.last.reason, DropReason.refused);
      expect(device.dropped.last.detail, {'code': 'invalid'});
    });

    test('a report that the server refused leaves no mark of its day', () async {
      final device = CrashCase()..start();
      device.answer = (_) => jsonAnswer(403, {'error': {'code': 'nope'}});
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.dropped.map((one) => one.reason), [DropReason.refused]);
      device.answer = null;
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.sent, hasLength(1));
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.dropped.map((one) => one.reason), [DropReason.refused, DropReason.dedupe]);
    });

    test('once a day and five an hour, also after a start, and a clock that was wrong holds nothing', () async {
      final device = CrashCase()..start();
      void capture(String type) => Inlet.crash.captureReport({'kind': 'message', 'exception': {'type': type, 'message': '', 'handled': true}});
      capture('a');
      await device.pass();
      final next = device.again()..start();
      capture('a');
      await next.pass();
      expect(next.dropped.single.reason, DropReason.dedupe);
      for (var i = 0; i < 6; i += 1) {
        capture('b$i');
      }
      await next.pass();
      expect(next.dropped, hasLength(3));
      next.clock.wall -= const Duration(days: 400).inMilliseconds;
      capture('a');
      await next.pass();
      expect(next.dropped, hasLength(3));
      next.clock.wall += const Duration(days: 402).inMilliseconds;
      capture('a');
      await next.pass();
      expect(next.dropped, hasLength(3));
    });

    test('a 429 stops it for as long as it says, a lost connection is tried again, and a page that asks to sign in is no answer', () async {
      final device = CrashCase()..start();
      device.answer = (_) => jsonAnswer(429, {}, retryAfter: '30');
      Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.platform.asked, hasLength(1));
      device.answer = (_) => HttpAnswer(200);
      await device.clock.pass(const Duration(seconds: 25));
      expect(device.platform.asked, hasLength(1));
      await device.clock.pass(const Duration(seconds: 9));
      // After a second, then two, then four, or up to half less.
      expect(device.platform.asked.length, inInclusiveRange(2, 6));
      expect(device.kept, hasLength(1));
      device.answer = null;
      await device.clock.pass(const Duration(seconds: 20));
      expect(device.sent, hasLength(1));
    });

    test('close in the middle of sending loses nothing, and the next init sends it once more with its ID', () async {
      final device = CrashCase()..start();
      final held = Completer<HttpAnswer>();
      device.platform.answer = (_) => held.future;
      final id = Inlet.crash.captureMessage('one');
      await device.pass();
      expect(device.platform.asked, hasLength(1));
      final closing = Inlet.close();
      await device.clock.pass(const Duration(seconds: 3));
      await closing;
      expect(device.kept.single['eventId'], id);
      device.online();
      device.start();
      held.complete(jsonAnswer(201, {'reportId': 'late', 'groupId': 'g'}));
      await device.pass();
      expect(device.reports.map((one) => one['eventId']), [id, id]);
      expect(device.kept, isEmpty);
      expect(device.sent, hasLength(1));
    });

    test('close and init with another database in one turn: each report goes to its own', () async {
      final device = CrashCase()..start();
      final one = Inlet.crash.captureMessage('one');
      unawaited(Inlet.close());
      device.start(crash: options(databaseId: 'cdb_two'));
      final two = Inlet.crash.captureMessage('two');
      await device.clock.pass(const Duration(seconds: 3));
      expect(device.byDatabase, {'cdb_one': [one], 'cdb_two': [two]});
    });

    test('what is captured in a handler of the application as it is hidden leaves at once', () async {
      final device = CrashCase(platform: 'android')..start();
      Harness.show();
      await device.pass();
      Harness.hide();
      Inlet.crash.captureMessage('in the handler');
      await settle();
      expect(device.reports, hasLength(1));
      Harness.show();
      device.end();
    });

    test('a page that is hidden lets it leave in a request that outlives it, once', () async {
      final device = CrashCase(platform: 'web')..start();
      await device.pass();
      device.platform.hidden?.call();
      Inlet.crash.captureMessage('one');
      expect(device.platform.left, hasLength(1));
      expect(device.platform.left.single.length, lessThan(60 * 1024));
      Inlet.crash.captureException(StateError('two'));
      expect(device.platform.left, hasLength(2));
      expect(utf8.decode(device.platform.left.last.body.single), isNot(contains('"Message"')));
    });

    test('the oldest goes when too many wait, and may be reported again', () async {
      final device = CrashCase()..start(crash: options(queueSize: 2, dedupe: const DedupeOptions(perHour: 100)));
      device.platform.answer = null;
      final ids = [
        for (var i = 0; i < 3; i += 1) Inlet.crash.captureReport({'kind': 'message', 'exception': {'type': 'T$i', 'message': '', 'handled': true}}),
      ];
      await device.pass();
      expect(device.kept.map((one) => one['eventId']), ids.skip(1));
      expect(device.dropped.map((one) => (one.id, one.reason)), [(ids.first, DropReason.queueFull)]);
      expect((device.core.store.read(device.core.store.keys('dedupe-').single)?['byFingerprint'] as Map<String, Object?>?)?.length, 2);
    });

    test('one that went since the device is full may be reported again', () async {
      final device = CrashCase()..start();
      device.platform.answer = null;
      Inlet.crash.captureMessage('one');
      await device.pass();
      final store = device.core.store;
      device.device.most = device.device.sizes().values.fold<int>(0, (sum, one) => sum + one) + 100;
      store.write('support-participant-x', {'a': 'x' * 300});
      expect(device.kept, isEmpty);
      await device.pass();
      expect(device.dropped.map((one) => one.reason), [DropReason.queueFull]);
      device.device.most = 5 * 1024 * 1024;
      Inlet.crash.captureMessage('one');
      expect(device.kept, hasLength(1));
    });

    test('off, nothing is captured or sent, and what waits stays unless it is dropped', () async {
      final device = CrashCase()..start();
      device.platform.answer = null;
      Inlet.crash.captureMessage('one');
      await device.pass();
      Inlet.crash.setEnabled(false);
      expect(Inlet.crash.captureMessage('two'), '');
      PlatformDispatcher.instance.onError?.call('three', StackTrace.current);
      device.online();
      final before = device.platform.asked.length;
      await device.clock.pass(const Duration(minutes: 10));
      expect(device.platform.asked, hasLength(before));
      expect(device.dropped.map((one) => one.reason), [DropReason.disabled]);
      Inlet.crash.setEnabled(true);
      await device.pass();
      expect(device.sent, hasLength(1));
      Inlet.crash.captureException(StateError('four'));
      Inlet.crash.setEnabled(false, dropQueue: true);
      expect(device.kept, isEmpty);
      expect(device.core.store.keys('dedupe-'), isEmpty);
    });

    test('a no before the folder is known also drops what an earlier run left', () async {
      final device = CrashCase()..start();
      device.platform.answer = null;
      Inlet.crash.captureMessage('one');
      await device.pass();
      final next = device.again()..start();
      Inlet.crash.setEnabled(false, dropQueue: true);
      await next.clock.pass(const Duration(minutes: 5));
      expect(next.kept, isEmpty);
      expect(next.reports, isEmpty);
    });

    test('what waited without a version is of the next run’s, and is dropped when there never is one', () async {
      final device = CrashCase()..init(release: null, readRelease: () => Completer<InletRelease>().future);
      final id = Inlet.crash.captureMessage('one');
      await device.pass();
      final next = device.again()..init(release: const InletRelease('3.0.0'));
      await next.clock.pass(const Duration(minutes: 5));
      expect(next.reports.map((one) => (one['eventId'], (one['release']! as Map<String, Object?>)['version'])), [(id, '3.0.0')]);

      final never = CrashCase()..init(release: null, readRelease: () async => throw StateError('no'));
      Inlet.crash.captureMessage('one');
      await never.pass();
      expect(never.dropped.single.reason, DropReason.disabled);
      expect(never.kept, isEmpty);
    });

    test('a file that somebody changed is not sent', () async {
      final device = CrashCase()..start();
      device.platform.answer = null;
      Inlet.crash.captureMessage('one');
      await device.pass();
      final key = device.device.values.keys.firstWhere((key) => key.startsWith('report-'));
      device.device.values[key] = '{"envelope":{"eventId":"0193f2a4-7c1e-7abc-8def-0123456789ab"}}';
      device.online();
      await device.clock.pass(const Duration(minutes: 1));
      expect(device.reports, hasLength(1));
      expect(device.device.values.keys.where((key) => key.startsWith('report-')), isEmpty);
    });
  });

  testWidgets('under a test it is silent, and every call gives what it gives', (tester) async {
    Inlet.restartForTest(null);
    final handler = FlutterError.onError;
    Inlet.init(baseUrl: '', publishableKey: '', crash: const CrashOptions(databaseId: ''));
    expect(FlutterError.onError, same(handler));
    expect(Inlet.crash.captureException(StateError('one')), isNotEmpty);
    expect(Inlet.crash.captureMessage('two'), isNotEmpty);
    await Inlet.crash.flush();
    await Inlet.close();
    Inlet.restartForTest(null);
  });

  test('before init, and after close, every call does nothing and says so', () {
    CrashCase();
    expect(Inlet.crash.captureException(StateError('one')), '');
    Inlet.crash
      ..setTag('a', 'b')
      ..setEnabled(true);
  });

  test('a run is watched only where its end would be told of', () async {
    for (final (platform, mode, given, watches) in [
      ('linux', BuildMode.release, options(), true), ('linux', BuildMode.debug, options(), false), ('linux', BuildMode.debug, options(uncleanExit: true), true),
      ('linux', BuildMode.release, options(uncleanExit: false), false), ('linux', BuildMode.release, options(enabled: false), false), ('web', BuildMode.release, options(uncleanExit: true), false),
    ]) {
      final device = CrashCase(platform: platform, mode: mode)..start(crash: given);
      expect(device.core.runs.isWatched, watches, reason: '$platform $mode');
      device.end();
    }
  });
}

@pragma('vm:never-inline')
void importCart() => Inlet.crash.captureException(const FormatException('No cart'));

@pragma('vm:never-inline')
void exportCart() => Inlet.crash.captureException(const FormatException('No cart'));

class _Recursive implements Exception {
  static int _asked = 0;

  @override
  String toString() {
    // Without an end here, a mistake would freeze the test.
    if (_asked++ > 20) return 'Alice';
    Inlet.crash.captureException(_Recursive(), stackTrace: at('inside $_asked'));
    return 'Alice';
  }
}

class _Typeless implements Exception {
  @override
  Type get runtimeType => throw StateError('Alice');
}
