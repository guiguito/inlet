// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// What every module says of where it runs (9.3), and nothing that tells one device from another (FL-023).
library;

import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/services.dart' show FlutterVersion;

import 'platform.dart';
import 'text.dart';

const sdkName = 'inlet_flutter';

/// As in pubspec.yaml, which a test compares.
const sdkVersion = '0.1.0';

const sdkFacts = {'name': sdkName, 'version': sdkVersion};

Map<String, String> osFacts(OsFacts os) => {'name': os.name, 'version': ?os.version};

/// For crash.
Map<String, String> get flutterFacts => {'name': 'flutter', 'version': ?FlutterVersion.version};

/// For analytics and support: the browser on the web, and null where it is not known. A config fetch names none.
Map<String, String>? runtimeFacts(OsFacts os) => os.platform != 'web'
    ? flutterFacts
    : os.browser == null
    ? null
    : {'name': os.browser!, 'version': ?os.browserVersion};

/// The first of the person's languages, as a BCP 47 tag, or null. Asked each time: it may change.
String? get localeTag => languageTag('${PlatformDispatcher.instance.locale}');

final _windows = RegExp(r'(\d+\.\d+) \(Build (\d+)\)');
final _apple = RegExp(r'^(?:Version )?(\d+(?:\.\d+)*)');
final _number = RegExp(r'^\d+(?:\.\d+)*');

/// The version that a person reads, of the text that each system gives, or null when it does not begin with a number. Dart's text
/// for Android holds the build and the kind of the device, and never comes here (FL-023).
String? versionOf(String platform, String? text) {
  if (text == null || text.length > 1000) return null;
  switch (platform) {
    case 'windows':
      final found = _windows.firstMatch(text);
      return found == null ? null : '${found[1]}.${found[2]}';
    case 'macos' || 'ios':
      return _apple.firstMatch(text)?[1];
    default:
      return _number.firstMatch(text)?[0];
  }
}

final _os = [
  ('iOS', RegExp(r'(?:iPhone|iPad|iPod)[^)]*? OS (\d+(?:_\d+)*)')),
  ('Windows', RegExp(r'Windows NT (\d+(?:\.\d+)*)')),
  ('Android', RegExp(r'Android (\d+(?:\.\d+)*)')),
  ('ChromeOS', RegExp('CrOS()')),
  ('macOS', RegExp(r'Mac OS X (\d+(?:[_.]\d+)*)')),
  ('Linux', RegExp('Linux()')),
];
const _browsers = [
  ('Edge', r'Edg(?:e|A|iOS)?/(\d+)'),
  ('Opera', r'OPR/(\d+)'),
  ('Chrome', r'(?:Chrome|CriOS)/(\d+)'),
  ('Firefox', r'(?:Firefox|FxiOS)/(\d+)'),
  ('Safari', r'Version/(\d+)'),
];

/// AN-236: what browsers now say whatever the version, which is nothing about the device.
const _frozen = {'macOS': '10.15.7', 'Windows': '10.0', 'Android': '10'};

/// AN-236, of the text by which a browser names itself, which is never sent.
OsFacts browserFacts(String agent) {
  final text = agent.length > 1000 ? agent.substring(0, 1000) : agent;
  var name = 'other';
  String? version;
  for (final (system, pattern) in _os) {
    final found = pattern.firstMatch(text)?[1];
    if (found == null) continue;
    name = system;
    final dotted = found.replaceAll('_', '.');
    if (dotted.isNotEmpty && _frozen[system] != dotted) version = dotted.split('.').first;
    break;
  }
  for (final (browser, pattern) in _browsers) {
    final found = RegExp(pattern).firstMatch(text)?[1];
    if (found != null && (browser != 'Safari' || text.contains('Safari'))) {
      return OsFacts('web', name, version: version, browser: browser, browserVersion: found);
    }
  }
  return OsFacts('web', name, version: version);
}
