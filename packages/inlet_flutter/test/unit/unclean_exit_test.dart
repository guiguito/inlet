import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/crash_case.dart';

/// Long enough for a computer to know that a run is dead.
const _judged = Duration(minutes: 4);

List<Object?> kinds(CrashCase one) => one.reports.map((report) => report['kind']).toList();

void main() {
  test('a killed run is one unclean end, in the version that ran, to the database of that build', () async {
    final first = CrashCase()..init(release: const InletRelease('1.0.0', build: '3'), crash: options(channel: 'beta'), userId: 'alice');
    await first.pass();
    first.core.identity.setAnalyticsOn(true);
    final (session, installation) = (first.core.identity.currentSessionId, first.core.identity.installationFor(isConfig: false));
    await first.clock.pass(const Duration(seconds: 90));

    final next = first.again()..init(release: const InletRelease('2.0.0'), userId: 'bob');
    next.core.identity.setAnalyticsOn(true);
    await next.clock.pass(_judged);
    expect(kinds(next), ['unclean-exit']);
    final report = next.reports.single;
    expect(report['release'], {'version': '1.0.0', 'build': '3', 'channel': 'beta'});
    expect(report['exit'], {'reason': 'unclean-exit', 'lastUptimeMs': 60000});
    expect([report['sessionId'], report['installationId'], report['user'], report['tags']], [session, installation, null, null]);
    expect(next.core.identity.pendingFlags().map((flag) => (flag.sessionId, flag.kind, flag.appVersion)), [(session, 'unclean-exit', '1.0.0')]);

    final third = next.again(process: 3)..start(crash: options(uncleanExit: false));
    await third.clock.pass(_judged);
    // The second was killed, too; the first is not told again.
    expect(kinds(third), isEmpty, reason: 'once a day');
    expect(third.dropped.single.reason, DropReason.dedupe);
  });

  test('a build with another database leaves its report for that build', () async {
    final first = CrashCase()..start();
    await first.pass();
    final next = first.again()..start(crash: options(databaseId: 'cdb_two'));
    await next.clock.pass(_judged);
    expect(next.reports, isEmpty);
    expect(next.kept.map((one) => one['kind']), ['unclean-exit']);
    unawaited(Inlet.close());
    await next.clock.pass(const Duration(seconds: 3));
    final third = CrashCase(device: next.device, clock: next.clock, process: 3)..start();
    await third.clock.pass(_judged);
    expect(third.byDatabase.keys, ['cdb_one']);
    expect(kinds(third), ['unclean-exit']);
    expect(third.kept, isEmpty);
  });

  test('two windows that find it report it once', () async {
    final first = CrashCase()..start();
    await first.pass();
    final next = first.again()..start();
    await next.clock.pass(_judged);
    final id = next.reports.single['eventId'];
    // The same run, found by one that did not see what the other did.
    expect(id, matches(RegExp(r'^[0-9a-f-]{36}$')));
    expect(next.device.values.keys.where((key) => key.startsWith('report-')), isEmpty);
  });

  test('a run that was closed, or asked whether it may quit, is no crash', () async {
    final first = CrashCase()..start();
    await first.pass();
    unawaited(Inlet.close());
    await first.clock.pass(const Duration(seconds: 3));
    final next = first.again()..start();
    await next.clock.pass(_judged);
    expect(next.reports, isEmpty);
    Harness.detach();
    final third = next.again(process: 3)..start();
    await third.clock.pass(_judged);
    expect(third.reports, isEmpty);
    Harness.show();
  });

  test('a debug build that is killed reports no unclean end, but with uncleanExit: true', () async {
    for (final (given, found) in [(null, isEmpty), (true, ['unclean-exit'])]) {
      final first = CrashCase(mode: BuildMode.debug)..start(crash: options(uncleanExit: given));
      await first.pass();
      final next = first.again()..start(crash: options(uncleanExit: given));
      await next.clock.pass(_judged);
      expect(kinds(next), found);
      next.end();
    }
  });

  test('a run that captured nothing, being off, is not watched, and one that is turned off since is not told of', () async {
    final first = CrashCase()..start(crash: options(enabled: false));
    await first.pass();
    final next = first.again()..start();
    await next.clock.pass(_judged);
    expect(next.reports, isEmpty);
    final third = next.again(process: 3)..start(crash: options(enabled: false));
    await third.clock.pass(_judged);
    expect(third.reports, isEmpty);
    expect(third.dropped.single.reason, DropReason.disabled);
  });

  test('on a phone it is known at the next start, in front alone', () async {
    final first = CrashCase(platform: 'android')..start();
    Harness.show();
    await first.pass();
    final next = first.again()..start();
    await next.pass();
    expect(kinds(next), ['unclean-exit']);
    Harness.hide();
    final third = next.again(process: 3)..start();
    await third.pass();
    expect(third.reports, isEmpty);
    Harness.show();
  });

  test('a mark that nobody can read is reported without a duration', () async {
    final first = CrashCase()..start();
    await first.pass();
    final mark = first.device.values.keys.firstWhere((key) => key.startsWith('run-'));
    final next = first.again();
    next.device.values[mark] = '{"isWatched":true,"uptimeMs":"long","watchedFor":"../../etc","release":{"version":7}}';
    next.start();
    await next.clock.pass(_judged);
    expect(next.reports.single['exit'], {'reason': 'unclean-exit-corrupt-sentinel'});
    expect(next.reports.single['release'], {'version': '1.0.0'});
  });

  test('a report of the application about the run before has the identity of that run, and flags its session once', () async {
    final first = CrashCase(platform: 'android')..start();
    Harness.show();
    await first.pass();
    first.core.identity.setAnalyticsOn(true);
    final session = first.core.identity.currentSessionId;
    await first.clock.pass(const Duration(minutes: 1));

    final next = first.again()..start(userId: 'bob');
    next.core.identity.setAnalyticsOn(true);
    // Before the folder is known.
    Inlet.crash.captureReport({'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libapp.so'}}, previousRun: true);
    await next.pass();
    expect(kinds(next).toSet(), {'unclean-exit', 'native'});
    final native = next.reports.firstWhere((one) => one['kind'] == 'native');
    expect([native['sessionId'], native['user'], (native['release']! as Map<String, Object?>)['version']], [session, null, '1.0.0']);
    expect(next.core.identity.pendingFlags().map((flag) => flag.sessionId), [session]);
  });

  test('after a no, a report about the run before has not its installation', () async {
    final first = CrashCase(platform: 'android')..start();
    Harness.show();
    await first.pass();
    first.core.identity.setAnalyticsOn(true);
    final installation = first.core.identity.installationFor(isConfig: false);
    await first.clock.pass(const Duration(minutes: 1));
    final next = first.again()..start();
    await next.pass();
    expect(next.reports.single['installationId'], installation);
    next.core.identity.setAnalyticsOn(true);
    next.core.identity.forget();
    Inlet.crash.captureReport({'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libapp.so'}}, previousRun: true);
    await next.pass();
    expect(next.reports.last['kind'], 'native');
    expect(next.reports.last['installationId'], isNull);
  });

  test('about a run that is not known it has no identity, and flags nothing', () async {
    final device = CrashCase()..start(userId: 'bob');
    await device.pass();
    device.core.identity.setAnalyticsOn(true);
    Inlet.crash.captureReport({'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libapp.so'}}, previousRun: true);
    await device.pass();
    expect(device.reports.single.keys, allOf(isNot(contains('sessionId')), isNot(contains('installationId')), isNot(contains('user'))));
    expect(device.core.identity.pendingFlags(), isEmpty);
  });
}
