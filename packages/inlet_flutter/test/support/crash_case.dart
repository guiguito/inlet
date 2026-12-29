import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/core.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import 'harness.dart';

export 'harness.dart';

CrashOptions options({
  String databaseId = 'cdb_one',
  bool enabled = true,
  String? channel,
  double sampleRate = 1,
  Map<String, Object?>? Function(Map<String, Object?>)? beforeSend,
  RedactionPolicy redaction = defaultRedaction,
  DedupeOptions? dedupe = const DedupeOptions(),
  int queueSize = 200,
  Map<String, String> tags = const {},
  bool identity = true,
  bool installHandlers = true,
  bool? uncleanExit,
  List<String>? appPackages = const ['shop'],
}) => CrashOptions(
  databaseId: databaseId, enabled: enabled, channel: channel, sampleRate: sampleRate, beforeSend: beforeSend, redaction: redaction, dedupe: dedupe,
  queueSize: queueSize, tags: tags, identity: identity, installHandlers: installHandlers, uncleanExit: uncleanExit, appPackages: appPackages,
);

/// A trace whose place is a function of the application.
StackTrace at(String function) => StackTrace.fromString('#0      $function (package:shop/a.dart:1:2)\n#1      _rootRun (dart:async/zone.dart:1:1)');

String messageOf(Map<String, Object?> envelope) => switch (envelope['exception']) {
  {'message': final String message} => message,
  _ => '',
};

/// One run of an application with the crash module, whose server takes everything.
final class CrashCase {
  CrashCase({FakeDevice? device, FakeClock? clock, String platform = 'linux', BuildMode mode = BuildMode.release, int process = 1})
    : _harness = Harness(device: device, clock: clock, platform: platform, mode: mode, process: process) {
    // Without the probe, which turns analytics on.
    Inlet.useProbeForTest(const {});
    online();
    addTearDown(end);
  }

  final Harness _harness;
  final sent = <SentReport>[];
  final dropped = <DroppedReport>[];

  /// Of a request of reports, when it is not to take them.
  HttpAnswer Function(List<Map<String, Object?>> reports)? answer;
  var _count = 0;

  FakeDevice get device => _harness.device;
  FakeClock get clock => _harness.clock;
  FakePlatform get platform => _harness.platform;
  List<String> get said => _harness.said;
  InletCore get core => _harness.core;

  static List<Map<String, Object?>> _reportsOf(HttpAsk ask) => switch (jsonDecode(utf8.decode(ask.body.expand((part) => part).toList()))) {
    {'reports': final List<Object?> all} => all.cast<Map<String, Object?>>(),
    final Object? one => [one! as Map<String, Object?>],
  };

  void online() => platform.answer = (ask) {
    final reports = _reportsOf(ask);
    if (answer case final answer?) return answer(reports);
    Map<String, Object?> taken() => {'reportId': 'rep_${++_count}', 'groupId': 'grp_$_count', 'isNewGroup': true, 'isRegression': false};
    return reports.length == 1 ? jsonAnswer(201, taken()) : jsonAnswer(200, {'results': [for (var i = 0; i < reports.length; i += 1) {'ok': true, 'index': i, ...taken()}]});
  };

  void start({CrashOptions? crash, String? userId}) => init(crash: crash, userId: userId);

  void init({CrashOptions? crash, InletRelease? release = const InletRelease('1.0.0'), Future<InletRelease> Function()? readRelease, String? userId}) {
    Inlet.init(baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: release, readRelease: readRelease, userId: userId, crash: crash ?? options(), app: () {});
    Harness.binding;
    Inlet.crash.sent.listen(sent.add);
    Inlet.crash.dropped.listen(dropped.add);
  }

  Future<void> pass() => clock.pass(const Duration(milliseconds: 500));

  /// Killed, and begun again on the same device.
  CrashCase again({int process = 2}) {
    _harness.kill();
    return CrashCase(device: device, clock: clock, platform: platform.os.platform, mode: platform.mode, process: process);
  }

  void end() => _harness.kill();

  /// What was sent, one after the other.
  List<Map<String, Object?>> get reports => [for (final ask in platform.asked) if (ask.url.path.contains('/reports')) ..._reportsOf(ask)];

  Map<String, List<Object?>> get byDatabase {
    final found = <String, List<Object?>>{};
    for (final ask in platform.asked) {
      (found[ask.url.pathSegments[2]] ??= []).addAll(_reportsOf(ask).map((one) => one['eventId']));
    }
    return found;
  }

  /// The envelopes on the device.
  List<Map<String, Object?>> get kept => [
    for (final key in device.values.keys.where((key) => key.startsWith('report-')).toList()..sort())
      (jsonDecode(device.values[key] ?? '') as Map<String, Object?>)['envelope']! as Map<String, Object?>,
  ];
}
