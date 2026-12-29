import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/core.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/store.dart';

import 'fake_platform.dart';

export 'fake_platform.dart';

/// One process of an application with the real modules alone, on a device that may outlive it, beside an Inlet that lists analytics
/// and config, takes every batch and answers fetches with [values].
final class App {
  App({FakeDevice? device, FakeClock? clock, String platform = 'linux', int process = 1}) : device = device ?? FakeDevice(), clock = clock ?? FakeClock() {
    this.platform = FakePlatform(device: this.device, platform: platform, process: process)..answer = _serve;
    begin();
  }

  final FakeDevice device;
  final FakeClock clock;
  final memory = Memory();
  late final FakePlatform platform;

  Map<String, Object?> values = {'greeting': 'hello'};
  Map<String, String> experiments = {};
  List<String> live = [];
  int? version = 1;

  /// In place of the whole answer to a fetch.
  HttpAnswer Function(Map<String, Object?> context)? onFetch;
  HttpAnswer Function(Map<String, Object?> batch)? onBatch;
  bool isOnline = true;

  /// A process begins, or a hot restart.
  void begin() => Inlet.restartForTest(platform, clock: clock, memory: memory);

  void init({AnalyticsOptions? analytics, ConfigOptions? config, FeedbackOptions? feedback, SupportOptions? support, String? userId, InletRelease? release = const InletRelease('1.0.0'), Future<InletRelease> Function()? readRelease, void Function()? app}) => Inlet.init(
    baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: release, readRelease: readRelease, userId: userId,
    analytics: analytics, config: config, feedback: feedback, support: support, app: app ?? () {},
  );

  static Map<String, Object?> bodyOf(HttpAsk ask) => jsonDecode(utf8.decode(ask.body.expand((part) => part).toList())) as Map<String, Object?>;

  HttpAnswer _serve(HttpAsk ask) {
    if (!isOnline) return HttpAnswer.none(HttpFailure.network);
    final path = ask.url.path;
    if (path == '/v1/health') return jsonAnswer(200, {'capabilities': ['analytics', 'config']});
    if (path.contains('/analytics-databases/')) {
      final batch = bodyOf(ask);
      return onBatch?.call(batch) ?? jsonAnswer(200, {'accepted': (batch['events']! as List<Object?>).length, 'duplicates': 0, 'rejected': <Object?>[], 'warnings': <Object?>[]});
    }
    final context = bodyOf(ask);
    final etag = 'e${jsonEncode([values, experiments, version])}';
    return onFetch?.call(context) ??
        jsonAnswer(200, context['etag'] == etag
            ? {'notModified': true, 'refreshIntervalSeconds': 600}
            : {'version': version, 'values': values, 'experiments': experiments, 'live': live, 'etag': etag, 'refreshIntervalSeconds': 600, 'warnings': <Object?>[]});
  }

  /// Every event that reached the server, once per request.
  List<Map<String, Object?>> get sent => [
    for (final ask in platform.asked)
      if (ask.url.path.contains('/analytics-databases/'))
        for (final event in bodyOf(ask)['events']! as List<Object?>) event! as Map<String, Object?>,
  ];

  List<String> get names => [for (final event in sent) '${event['name']}'];

  List<Map<String, Object?>> get fetches => [
    for (final ask in platform.asked)
      if (ask.url.path.endsWith('/fetch')) bodyOf(ask),
  ];

  InletCore get core => Inlet.coreForTest;

  /// As a process that is killed: nothing is told, and nothing of it goes on.
  void kill() {
    for (final timer in clock.timers) {
      timer.cancel();
    }
    core.stopListeningForTest();
    memory.values.clear();
    memory.rows.clear();
    memory.gone.clear();
  }

  static void binding() => TestWidgetsFlutterBinding.ensureInitialized();
}
