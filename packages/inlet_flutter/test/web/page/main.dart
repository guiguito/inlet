// The page that tool/web.mjs opens: it does what its address says, and prints what it found.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/client.dart';

import '../../support/probe_module.dart';
import 'crash.dart';
import 'feedback.dart';
import 'support.dart';

void tell(Map<String, Object?> what) => Zone.root.print('TRIAL ${jsonEncode(what)}');

void main() {
  final asked = Uri.base.queryParameters;
  if (asked['do'] == 'tabs') return unawaited(tabs(asked['url'] ?? ''));
  if (asked['do'] == 'quick') return unawaited(quick(asked['url'] ?? ''));
  if (asked['do'] == 'feedback') return unawaited(feedback(asked['url'] ?? '', later: asked['later'] == 'yes', tell: tell));
  if (asked['do'] == 'support') return support(asked['url'] ?? '', writes: asked['writes'] == 'yes', tell: tell);
  if (asked['do'] == 'places') return unawaited(places(asked['url'] ?? '', tell: tell));
  if (asked['do'] == 'crash') return unawaited(crashes(asked['url'] ?? '', hasApp: asked['app'] == 'yes', tell: tell));
  final messages = <String>[];
  Inlet.restartForTest(null, probes: (core) => [ProbeModule(core)], probeOptions: {'probe': const ProbeOptions(databaseId: 'prb_one')});
  Inlet.debugMessages.listen((message) => messages.add(message.text));
  final core = Inlet.coreForTest;
  final heard = <String>[];
  final told = <String>[];
  if (asked['do'] == 'errors') {
    core.hearUncaught = (error, _) => heard.add('$error');
    core.platform.listenToPage((error) => told.add(error.message));
  }
  Inlet.init(
    baseUrl: asked['url'] ?? '',
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    app: () async {
      WidgetsFlutterBinding.ensureInitialized();
      runApp(const SizedBox());
      if (asked['do'] == 'errors') {
        Timer(Duration.zero, () => throw StateError('in a timer'));
        unawaited(Future<void>.delayed(Duration.zero, () => throw StateError('in a future')));
      }
    },
  );
  final probe = core.modules.whereType<ProbeModule>().first;
  unawaited(() async {
    while (!core.isInFront) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
    switch (asked['do']) {
      case 'write':
        for (var i = 0; i < 5; i += 1) {
          probe.record('${asked['name']} $i');
        }
        tell({
          'wasm': kIsWasm, 'os': core.platform.os.name, 'browser': core.platform.os.browser, 'session': core.identity.currentSessionId,
          'installation': core.identity.installationFor(isConfig: false), 'ephemeral': core.identity.isEphemeral, 'told': probe.told,
          'waiting': probe.waiting.length, 'rows': probe.waiting,
        });
      case 'send':
        final sent = <double>[];
        final answer = await core.client.send('POST', '/v1/feedback-databases/fdb_1/submission-intents/i/attachments',
            headers: {'X-Inlet-Intent-Token': 'secret'},
            body: Body.form({'questionId': 'q'}, name: 'file', filename: 'a.png', mediaType: 'image/png', bytes: Uint8List(300000)),
            onProgress: sent.add);
        await Future<void>.delayed(Duration.zero);
        tell({'status': answer.status, 'reason': answer.reason, 'body': answer.body, 'progress': sent, 'messages': messages, 'retryAfter': answer.retryAfter.inSeconds});
      case 'leave':
        probe.during = (what) {
          if (what != 'hidden') return;
          final body = Body.json({'name': asked['name'], 'x': 'x' * 25000});
          final sent = [for (var i = 0; i < 3; i += 1) core.client.sendAndLeave('/v1/analytics-databases/adb_1/batch', body) != null];
          tell({'sent': sent});
        };
        tell({'ready': true});
      case 'errors':
        await Future<void>.delayed(const Duration(milliseconds: 500));
        tell({'heard': heard..sort(), 'told': told.length});
    }
  }());
}

/// Analytics and config as an application starts them, to be opened in two tabs.
Future<void> tabs(String url) async {
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    analytics: const AnalyticsOptions(databaseId: 'adb_one'),
    config: const ConfigOptions(databaseId: 'cfg_one'),
    app: () => runApp(const SizedBox()),
  );
  final isReady = await Inlet.config.ready(timeout: const Duration(seconds: 20));
  await Inlet.flush();
  tell({'ready': isReady, 'session': Inlet.analytics.getSessionId(), 'greeting': Inlet.config.getString('greeting')});
}

/// An event, and the page closes a second later, before anything was due.
Future<void> quick(String url) async {
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    analytics: const AnalyticsOptions(databaseId: 'adb_one'),
    app: () => runApp(const SizedBox()),
  );
  while (Inlet.analytics.getSessionId() == null) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
  Inlet.analytics.track('quick');
  tell({'ready': true});
}
