import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/context.dart';
import 'package:inlet_flutter/src/core/json.dart';
import 'package:inlet_flutter/src/core/text.dart';

import '../support/examples.dart';

void main() {
  for (final file in ['text', 'halves']) {
    test('the examples of the shared code: $file', () {
      for (final (:name, :input, :output) in examples(file)) {
        final given = switch ((name.split(':').first, input)) {
          ('truncate', [final String text, final int most]) => truncateText(text, most),
          ('uuid', final String text) => normalizeUuid(text) ?? '',
          ('placeholder', final String text) => isPlaceholderUserId(text),
          ('sha256', final String text) => sha256Hex(text),
          ('sanitize', final String text) => sanitizeText(text),
          ('number', final String text) => writeJson(double.parse(text)),
          _ => fail('no function for $name'),
        };
        expect(given, output, reason: name);
      }
    });
  }

  test('random identifiers', () {
    expect(uuidV7(0x0193F2A47C1E), startsWith('0193f2a4-7c1e-7'));
    final form = RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
    final made = {for (var i = 0; i < 200; i += 1) ...[uuidV7(5), uuidV4()]};
    expect(made, hasLength(400));
    expect(made.every(form.hasMatch), isTrue);
    expect(normalizeUuid('0193f2a4-7c1e-7abc-8def-0123456789ab\n'), isNull);
    expect(normalizeUuid(7), isNull);
  });

  test('locales', () {
    for (final (from, to) in [
      ('fr_CA', 'fr-CA'), ('en_US.UTF-8', 'en-US'), ('de_DE@euro', 'de-DE'), ('zh_hant_tw', 'zh-Hant-TW'), ('C', null), ('', null), ('und', null),
      ('en_US_POSIX', 'en-US-POSIX'), ('fr CA', null), ('es_419', 'es-419'),
    ]) {
      expect(languageTag(from), to, reason: from);
    }
  });

  test('the version of the system is one a person reads, or none', () {
    for (final (platform, text, version) in [
      ('macos', 'Version 27.0 (Build 26A428)', '27.0'),
      ('ios', 'Version 26.5 (Build 23F1)', '26.5'),
      ('windows', '"Windows 11 Pro" 10.0 (Build 26100)', '10.0.26100'),
      ('linux', '24.04', '24.04'),
      ('linux', 'rolling', null),
      ('android', '15', '15'),
      ('android', '14; sdk_gphone64', '14'),
      ('android', 'UpsideDownCake', null),
      ('android', null, null),
      ('windows', 'Windows', null),
    ]) {
      expect(versionOf(platform, text), version, reason: '$text');
    }
  });

  test('a browser is known by its name and major version, and says nothing of what it froze', () {
    for (final (agent, os, version, browser) in [
      ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', 'macOS', null, 'Chrome 143'),
      ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15', 'macOS', null, 'Safari 26'),
      ('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1', 'iOS', '18', 'Safari 18'),
      ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0', 'Windows', null, 'Edge 143'),
      ('Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0', 'Linux', null, 'Firefox 146'),
      ('Mozilla/5.0 (Linux; Android 13; SM-1) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36', 'Android', '13', 'Chrome 143'),
      ('', 'other', null, 'null null'),
    ]) {
      final facts = browserFacts(agent);
      expect((facts.platform, facts.name, facts.version, '${facts.browser} ${facts.browserVersion}'), ('web', os, version, browser), reason: agent);
    }
  });

  test('JSON is written as inlet-sdk does', () {
    for (final (value, text) in <(Object?, String?)>[
      (3.0, '3'), (-0.0, '0'), (3, '3'), (0.1, '0.1'), (5.5, '5.5'), (double.nan, 'null'), (double.infinity, 'null'), (1e-7, '1e-7'), (1e21, '1e+21'),
      ({'a': [1, 2.5, true, null, <String, Object?>{}]}, '{"a":[1,2.5,true,null,{}]}'),
      ('a\u0000b\uD83D', '"ab\uFFFD"'),
      (DateTime(2026), null),
    ]) {
      expect(writeJson(value), text, reason: '$value');
    }
    final endless = <Object?>[];
    endless.add(endless);
    expect(writeJson(endless), isNull);
    expect(readJson('{"a": 1'), isNull);
    expect(readJson('${'[' * 500}${']' * 500}'), isNull);
    expect(readJson('[' * 100000), isNull);
    expect(readObject('[1]'), isNull);
    expect(readJsonBytes([0xFF]), isNull);
  });

  test('a long text takes a time that grows with its length', () {
    final watch = Stopwatch()..start();
    for (final text in ['a' * 1000000, ' ' * 1000000, '${' ' * 500000}a${' ' * 500000}b', '\uD83D' * 1000000, 'aa_' * 300000, '1.' * 500000, 'Mac OS X ' * 100000]) {
      truncateText(text, 500001);
      sanitizeText(text);
      normalizeUuid(text);
      isPlaceholderUserId(text);
      languageTag(text);
      versionOf('macos', text);
      browserFacts(text);
    }
    expect(watch.elapsedMilliseconds, lessThan(3000));
  });

  test('the version that is sent is that of pubspec.yaml', () {
    expect(File('pubspec.yaml').readAsStringSync(), contains('\nversion: $sdkVersion\n'));
  });

  test('what tells a device or a home folder is read nowhere, and dart:io, dart:ffi and package:web in the platform files alone', () {
    for (final file in Directory('lib').listSync(recursive: true).whereType<File>()) {
      final text = file.readAsStringSync();
      final name = file.uri.pathSegments.last;
      expect(text, isNot(matches(RegExp(r'Platform\.(localHostname|script|resolvedExecutable|executable|packageConfig)\b'))), reason: name);
      expect(RegExp('operatingSystemVersion').allMatches(text).length, name == 'platform_io.dart' ? 3 : 0, reason: name);
      expect(RegExp(r'Platform\.environment(?!\[.FLUTTER_TEST)').hasMatch(text), isFalse, reason: name);
      if (!name.startsWith('platform_')) {
        expect(text, isNot(matches(RegExp("import '(dart:(io|ffi|js_interop|ui_web)|package:web)"))), reason: name);
      }
    }
  });
}
