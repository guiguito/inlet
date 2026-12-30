import 'package:flutter/foundation.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:package_info_plus/package_info_plus.dart';

import 'hooks.dart';
import 'settings.dart';

const configDefaults = <String, Object?>{'greeting': 'Hello', 'shop_open': false, 'max_items': 3};

/// The version of this application, as `pubspec.yaml` says it.
Future<InletRelease> readRelease() async {
  final info = await PackageInfo.fromPlatform();
  return InletRelease(info.version, build: info.buildNumber, id: info.packageName);
}

/// `Inlet.init` with what was typed. A module without a database ID does not start.
void startInlet(Settings settings, {VoidCallback? app}) {
  String? id(String field) => settings[field].isEmpty ? null : settings[field];
  final crash = id('crash'), analytics = id('analytics'), config = id('config'), feedback = id('feedback'), support = id('support');
  Inlet.init(
    baseUrl: settings['baseUrl'],
    publishableKey: settings['key'],
    readRelease: readRelease,
    // Why: so that "End the process" on the Errors screen is reported in a debug run too. An application leaves it out, since you
    // end a debug run by killing it, which is then taken for a crash.
    // And `dedupe`, so that each press on that screen is sent: by default a device sends five reports an hour, and the same one once a day.
    crash: crash == null ? null : CrashOptions(databaseId: crash, uncleanExit: true, dedupe: null, beforeSend: seeReport),
    // No installation ID is made until the person says yes. The other modules still write what they need, and carry a session ID:
    // an application that needs a yes for that gives them no options before it has one.
    analytics: analytics == null ? null : AnalyticsOptions(databaseId: analytics, enabled: false, beforeSend: seeEvent),
    config: config == null ? null : ConfigOptions(databaseId: config, defaults: configDefaults, installationId: false),
    feedback: feedback == null ? null : FeedbackOptions(databaseId: feedback, beforeSend: seeSubmission),
    support: support == null ? null : SupportOptions(databaseId: support, getUserToken: askForToken, beforeSend: seeMessage),
    app: app,
  );
  listen();
  // The yes of an earlier start.
  if (settings.agreed == true) applyConsent(true);
}

/// The person's answer, for both of what counts them. A no forgets the installation and what waits with it.
void applyConsent(bool yes) {
  Inlet.analytics.setEnabled(yes, forget: !yes);
  Inlet.config.setInstallationIdEnabled(yes);
}
