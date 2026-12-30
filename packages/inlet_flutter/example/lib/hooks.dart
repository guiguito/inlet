import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

// The hooks and `getUserToken` are functions of the application, not of a screen: they are asked for as long as the application
// runs, and a screen is gone long before. What they see is kept here for the "Log" screen.

/// What the SDK sends and says, the newest last.
final log = ValueNotifier<List<LogLine>>(const []);

class LogLine {
  LogLine(this.text);
  final String text;
}

void note(String text) {
  final lines = [...log.value, LogLine(text)];
  log.value = lines.length > 100 ? lines.sublist(lines.length - 100) : lines;
}

const _json = JsonEncoder.withIndent('  ');

Map<String, Object?> _sees(String what, Map<String, Object?> payload) {
  note('$what about to leave\n${_json.convert(payload)}');
  return payload;
}

/// Given as `beforeSend` of each module: what comes back is what leaves.
Map<String, Object?>? seeReport(Map<String, Object?> report) => _sees('Crash report', report);
Map<String, Object?>? seeEvent(Map<String, Object?> event) => _sees('Event', event);
Map<String, Object?>? seeSubmission(Map<String, Object?> submission) => _sees('Feedback', submission);
Map<String, Object?>? seeMessage(Map<String, Object?> message) => _sees('Message', message);

/// Who is signed in, and the token your backend made for them with its secret key. Here it is typed on the Support screen.
String? userToken;

Future<String?> askForToken() async => userToken;

var _listened = <StreamSubscription<Object?>>[];

/// After each `Inlet.init`: `close` ends the streams of the modules.
void listen() {
  for (final one in _listened) {
    unawaited(one.cancel());
  }
  _listened = [
    Inlet.debugMessages.listen((message) => note('SDK: ${message.text}')),
    Inlet.crash.sent.listen((report) => note('Crash report ${report.id} is in group ${report.groupId}')),
    Inlet.crash.dropped.listen((report) => note('Crash report ${report.id} dropped: ${report.reason.code}')),
    Inlet.analytics.dropped.listen((event) => note('Event ${event.name} dropped: ${event.reason.code}')),
    Inlet.config.errors.listen((error) => note('Config: ${error.reason.code}')),
    Inlet.support.errors.listen((error) => note('Support: ${error.reason.code} ${error.code ?? ''}')),
  ];
}
