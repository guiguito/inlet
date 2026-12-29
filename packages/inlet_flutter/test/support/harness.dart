import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/core.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';

import 'fake_platform.dart';
import 'probe_module.dart';

export 'fake_platform.dart';
export 'probe_module.dart';

/// One process of an application, on a device that may outlive it.
final class Harness {
  Harness({FakeDevice? device, bool hasDevice = true, String platform = 'linux', BuildMode mode = BuildMode.release, int process = 1, FakeClock? clock, bool isUnderTest = false})
    : device = device ?? FakeDevice(),
      clock = clock ?? FakeClock() {
    this.platform = FakePlatform(device: hasDevice ? this.device : null, platform: platform, mode: mode, process: process, isUnderTest: isUnderTest);
    begin();
  }

  final FakeDevice device;
  final FakeClock clock;
  final memory = Memory();
  late final FakePlatform platform;
  final said = <String>[];

  /// Before [begin].
  void Function(Object, StackTrace)? hear;
  String databaseId = 'prb_one';

  /// The process begins, or a hot restart: nothing that Dart held is left.
  void begin() {
    Inlet.restartForTest(platform, clock: clock, memory: memory, probes: (core) => [ProbeModule(core, hear: hear)], probeOptions: {'probe': ProbeOptions(databaseId: databaseId)});
    final messages = Inlet.debugMessages.listen((message) => said.add(message.text));
    addTearDown(messages.cancel);
  }

  void useDatabase(String id) {
    databaseId = id;
    Inlet.useProbeForTest({'probe': ProbeOptions(databaseId: id)});
  }

  void init({InletRelease? release = const InletRelease('1.0.0'), Future<InletRelease> Function()? readRelease, String key = 'ipk_x', String baseUrl = 'https://inlet.example', void Function()? app, String? userId}) =>
      Inlet.init(baseUrl: baseUrl, publishableKey: key, release: release, readRelease: readRelease, app: app ?? () {}, userId: userId);

  InletCore get core => Inlet.coreForTest;
  ProbeModule get probe => core.modules.whereType<ProbeModule>().first;

  /// The server takes everything.
  void online() => platform.answer = (ask) => jsonAnswer(201, {'capabilities': ['probe']});

  /// The bodies that were sent.
  List<Map<String, Object?>> get bodies => [
    for (final ask in platform.asked)
      if (ask.body.isNotEmpty) jsonDecode(utf8.decode(ask.body.expand((part) => part).toList())) as Map<String, Object?>,
  ];

  /// The names that arrived, by the database in the address.
  List<String> arrived([String database = 'prb_one']) => [
    for (final ask in platform.asked)
      if (ask.url.path.endsWith(database))
        for (final row in (jsonDecode(utf8.decode(ask.body.expand((part) => part).toList())) as Map<String, Object?>)['rows']! as List<Object?>)
          (row! as Map<String, Object?>)['name']! as String,
  ];

  /// As a process that is killed: nothing is told, and nothing of it goes on.
  void kill() {
    for (final timer in clock.timers) {
      timer.cancel();
    }
    removeListeners();
    memory.values.clear();
    memory.rows.clear();
    memory.gone.clear();
  }

  void removeListeners() => core.stopListeningForTest();

  static WidgetsBinding get binding => TestWidgetsFlutterBinding.ensureInitialized();

  static void go(List<AppLifecycleState> states) => states.forEach(binding.handleAppLifecycleStateChanged);

  static void hide() => go(const [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]);
  static void show() => go([if (binding.lifecycleState != null) ...const [AppLifecycleState.hidden, AppLifecycleState.inactive], AppLifecycleState.resumed]);
  static void detach() => go(const [AppLifecycleState.detached]);
}
