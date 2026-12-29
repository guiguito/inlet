// The page that tool/web.mjs opens: it does what its address says, and prints what it found.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/client.dart';

import '../../support/probe_module.dart';

void tell(Map<String, Object?> what) => Zone.root.print('TRIAL ${jsonEncode(what)}');

void main() {
  final asked = Uri.base.queryParameters;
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
