import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/real_inlet.dart';

Future<String> database() async => (await team('POST', '/v1/projects/${env('PROJECT')}/crash-databases', {'name': 'Flutter ${DateTime.now().microsecondsSinceEpoch}'}))['id']! as String;

Future<List<Map<String, Object?>>> groups(String database) async =>
    [for (final one in (await team('GET', '/v1/crash-databases/$database/groups'))['groups']! as List<Object?>) one! as Map<String, Object?>];

/// As a trace of an obfuscated release, longer than any.
String coded(int frames) => [
  '*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***', 'pid: 4242, tid: 515151, name 1.ui', 'os: android arch: arm64 comp: yes sim: no', "build_id: 'a93a69d1250d3027e5b3c0c4934939fe'",
  'isolate_dso_base: 7473adb000, vm_dso_base: 0', 'isolate_instructions: 7473beb000, vm_instructions: 0',
  for (var i = 0; i < frames; i += 1) '    #${'$i'.padLeft(2, '0')} abs 0000007473e7e6ff virt 00000000003a36ff _kDartSnapshotText+0x2936ff',
].join('\n');

void main() {
  test('what went wrong becomes a group with its name, and the server tells of it', () async {
    final id = await database();
    start(testFolder(), crash: CrashOptions(databaseId: id, channel: 'beta', tags: const {'area': 'shop'}, appPackages: const ['shop']));
    final sent = <SentReport>[], dropped = <DroppedReport>[];
    Inlet.crash.sent.listen(sent.add);
    Inlet.crash.dropped.listen(dropped.add);
    Inlet.setUserId('person_1');
    final report = Inlet.crash.captureException(FormatException('Unexpected character', 'Alice', 1), stackTrace: StackTrace.fromString('#0      Shop.pay (package:shop/shop.dart:12:5)'));
    await Inlet.crash.flush();
    expect(dropped, isEmpty);
    expect((sent.single.id, sent.single.isNewGroup, sent.single.isRegression), (report, true, false));
    final group = (await groups(id)).single;
    expect('$group', allOf(contains('FormatException'), contains('Shop.pay')));
    final stored = await team('GET', '/v1/crash-databases/$id/reports/${sent.single.reportId}');
    expect('$stored', allOf(contains('Unexpected character (at character 2)'), contains('person_1'), contains('inlet_flutter'), contains('area'), contains('beta'), isNot(contains('Alice'))));
    await Inlet.close();
  });

  test('a trace of 300 frames beside a context of 12 KiB is accepted by the server', () async {
    final id = await database();
    start(testFolder(), crash: CrashOptions(databaseId: id));
    final sent = <SentReport>[], dropped = <DroppedReport>[];
    Inlet.crash.sent.listen(sent.add);
    Inlet.crash.dropped.listen(dropped.add);
    Inlet.crash.captureException(StateError('No element'), stackTrace: StackTrace.fromString(coded(300)), context: {'cart': 'é' * 6100});
    await Inlet.crash.flush();
    expect(dropped.map((one) => (one.reason, one.detail)), isEmpty);
    final stored = '${await team('GET', '/v1/crash-databases/$id/reports/${sent.single.reportId}')}';
    expect(stored, allOf(contains('+0x2936ff'), contains('a93a69d1250d3027e5b3c0c4934939fe'), isNot(contains('4242')), isNot(contains('7473e7e6ff'))));
    await Inlet.close();
  });

  test('several go in one request, each kind that the SDK knows is taken, and what the server refuses is not sent again', () async {
    final id = await database();
    final folder = testFolder();
    start(folder, crash: CrashOptions(databaseId: id, dedupe: null));
    final sent = <SentReport>[], dropped = <DroppedReport>[];
    Inlet.crash.sent.listen(sent.add);
    Inlet.crash.dropped.listen(dropped.add);
    FlutterError.reportError(FlutterErrorDetails(exception: StateError('No element'), stack: StackTrace.current, library: 'widgets library', context: ErrorDescription('building Shop')));
    Inlet.crash
      ..captureMessage('Sync failed')
      ..captureReport({'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libapp.so', 'dumpBytes': 3}})
      ..captureReport({'kind': 'unclean-exit', 'exit': {'reason': 'unclean-exit', 'lastUptimeMs': 5}})
      ..captureReport({'kind': 'my-kind', 'fingerprint': ['door', '{{ default }}']});
    await Inlet.crash.flush();
    expect(sent, hasLength(5));
    expect({for (final one in sent) one.groupId}, hasLength(5));
    await Inlet.close();

    start(folder, crash: const CrashOptions(databaseId: 'cdb_000000000000'));
    Inlet.crash.dropped.listen(dropped.add);
    Inlet.crash.captureMessage('Nowhere');
    await Inlet.crash.flush();
    await Future<void>.delayed(Duration.zero);
    expect(dropped.map((one) => one.reason), [DropReason.refused]);
    await Inlet.close();
  });

  test('a report that waited in a run that ended arrives with the next, once', () async {
    final id = await database();
    final folder = testFolder();
    start(folder, crash: CrashOptions(databaseId: id));
    Inlet.crash.setEnabled(true);
    final report = Inlet.crash.captureMessage('One');
    // It ends before anything left: the store has it, and `close` is given no time.
    Inlet.crash.setEnabled(false);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    await Inlet.close();
    start(folder, version: '2.0.0', crash: CrashOptions(databaseId: id));
    final sent = <SentReport>[];
    Inlet.crash.sent.listen(sent.add);
    for (var i = 0; i < 20 && sent.isEmpty; i += 1) {
      await Inlet.crash.flush();
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    expect(sent.map((one) => one.id), [report]);
    expect(await groups(id), hasLength(1));
    await Inlet.close();
  });
}
