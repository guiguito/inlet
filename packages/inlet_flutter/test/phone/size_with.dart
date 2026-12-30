/// 9.5: the same with the five modules, each used, so that none of it is left out of a release.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

void main() {
  Inlet.init(
    baseUrl: 'https://inlet.example.com',
    publishableKey: 'ipk_size',
    release: const InletRelease('1.0.0'),
    crash: const CrashOptions(databaseId: 'cdb_size'),
    analytics: const AnalyticsOptions(databaseId: 'adb_size'),
    config: const ConfigOptions(databaseId: 'cfg_size'),
    feedback: const FeedbackOptions(databaseId: 'fdb_size'),
    support: const SupportOptions(databaseId: 'sup_size'),
    app: () => runApp(GestureDetector(onTap: _tapped, child: const ColoredBox(color: Color(0xFF204060)))),
  );
}

Future<void> _tapped() async {
  Inlet.analytics.track(Inlet.config.getString('word', 'tapped'));
  Inlet.crash.captureMessage('tapped');
  final session = (await Inlet.feedback.createSession()).value;
  await session?.submit();
  final talk = Inlet.support.openConversation(text: 'tapped');
  talk.snapshot.addListener(() => debugPrint('${talk.snapshot.value.entries.length}'));
}
