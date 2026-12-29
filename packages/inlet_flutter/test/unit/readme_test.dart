import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// FL-091, FL-093: every Dart snippet of the README and of the interface is analysed, those that can be run are run, and every option
/// of the README's tables exists in the code, and the reverse.
///
/// A comment `<!-- dart: kind -->` before each block says what the block is:
/// `file` a whole file; `arguments` some of `Inlet.init`; `top` declarations; `statements` the inside of a function;
/// `elements` some of a list of widgets; `expression` a widget. `, not run` for what needs a device, a tree or ends the process.
void main() {
  final readme = File('README.md').readAsStringSync();
  final blocks = [
    for (final match in RegExp(r'(?:<!-- dart: ([a-z]+)(, not run)? -->\n)?```dart\n(.*?)\n```', dotAll: true).allMatches(readme))
      (kind: match[1], isRun: match[2] == null, code: match[3]!),
  ];
  final interface = [
    for (final one in jsonDecode(File('../godot/tests/examples/flutter-snippets.json').readAsStringSync()) as List<Object?>) one! as Map<String, Object?>,
  ];

  test('every Dart block says what it is', () {
    expect(blocks.length, greaterThan(30));
    expect([for (final block in blocks) if (block.kind == null) block.code.split('\n').first], isEmpty);
  });

  test('every snippet of the README and of the interface is analysed, and run', () async {
    final folder = Directory('readme_snippets_tmp');
    if (folder.existsSync()) folder.deleteSync(recursive: true);
    folder.createSync();
    addTearDown(() => folder.deleteSync(recursive: true));
    void put(String name, String text) => File('${folder.path}/$name').writeAsStringSync(text);
    put('readme_stubs.dart', File('test/support/readme_stubs.dart').readAsStringSync());

    final imports = <String>[];
    final runs = <String>[];
    for (final (at, block) in blocks.indexed) {
      final name = 'readme_$at';
      put('$name.dart', _fileOf(block.kind!, block.code));
      imports.add("import '$name.dart' as $name;");
      if (!block.isRun) continue;
      final run = switch (block.kind) {
        'file' => '$name.main();',
        'arguments' || 'statements' || 'elements' => 'await $name.snippet();',
        'expression' => 'await tester.pumpWidget(await $name.snippet());',
        _ => null,
      };
      if (run != null) runs.add(run);
    }

    for (final (at, one) in interface.indexed) {
      if (one['name'] == 'defaults') {
        put('inlet_config_defaults.dart', one['in']! as String);
        continue;
      }
      final name = 'interface_$at';
      put('$name.dart', '${one['in']}\n$_myApp');
      imports.add("import '$name.dart' as $name;");
      runs.add('$name.main();');
      runs.addAll([
        for (final (function, call) in const [
          ('importCount', "importCount('x')"),
          ('onConsent', 'onConsent()'),
          ('onWithdraw', 'onWithdraw()'),
          ('onCheckout', 'onCheckout()'),
          ('showsNewCheckout', 'showsNewCheckout'),
          ('send', "await NAME.send('question', 'words')"),
          ('write', "write('words')"),
          ('getUserToken', 'await NAME.getUserToken()'),
          ('onSignedIn', "onSignedIn('user_42')"),
          ('onSignedOut', 'onSignedOut()'),
        ])
          if (RegExp('^(?:[\\w<>?]+ )+(?:get )?$function\\b', multiLine: true).hasMatch(one['in']! as String))
            function == 'showsNewCheckout' ? 'expect($name.$call, isFalse);' : call.contains('NAME') ? '${call.replaceAll('NAME', name)};' : '$name.$call;',
      ]);
    }

    final defaults = interface.singleWhere((one) => one['name'] == 'defaults');
    put('defaults.json', jsonEncode(defaults['out']));
    put('run_test.dart', '''
// ignore_for_file: unused_import, deprecated_member_use
import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'inlet_config_defaults.dart';
${imports.join('\n')}

void main() {
  testWidgets('the snippets run', (tester) async {
    ${runs.join('\n    ')}
    await tester.pumpWidget(const SizedBox());
    await Inlet.close();
    expect(tester.takeException(), isNull);
  });

  test('the defaults of the interface are the values they were made from', () {
    expect(configDefaults, jsonDecode(File('${folder.path}/defaults.json').readAsStringSync()));
  });
}
''');

    final sdk = Platform.environment['FLUTTER_ROOT']!;
    final analysed = await Process.run('$sdk/bin/dart', ['analyze', folder.path]);
    expect(analysed.exitCode, 0, reason: '${analysed.stdout}${analysed.stderr}');
    final ran = await Process.run('$sdk/bin/flutter', ['--suppress-analytics', '--no-version-check', 'test', '--no-pub', '${folder.path}/run_test.dart']);
    expect(ran.exitCode, 0, reason: '${ran.stdout}${ran.stderr}');
  }, timeout: const Timeout(Duration(minutes: 5)));

  test('every option of the tables exists in the code, and every one of the code is in its table', () {
    List<String> parameters(String file, RegExp from) {
      final source = File('lib/src/$file').readAsStringSync();
      final start = from.firstMatch(source)!.end;
      final list = source.substring(start, source.indexOf('})', start));
      return [for (final line in list.split('\n')) if (RegExp(r'(?:this\.|super\.|\s)(\w+)\s*(?:=[^=]*)?,?\s*$').firstMatch(line) case final found?) found[1]!];
    }

    List<String> table(String heading) {
      final section = readme.substring(readme.indexOf('\n## $heading\n'));
      final rows = section.substring(section.indexOf('| Option | Default |')).split('\n').skip(2).takeWhile((row) => row.startsWith('|'));
      return [for (final row in rows) for (final name in RegExp(r'`(\w+)`').allMatches(row.split('|')[1])) name[1]!];
    }

    for (final (heading, file, options) in [
      ('Install', 'inlet.dart', 'static void init'),
      ('Crash reports', 'crash/crash.dart', 'const CrashOptions'),
      ('UX analytics', 'analytics/analytics.dart', 'const AnalyticsOptions'),
      ('Remote config', 'config/config.dart', 'const ConfigOptions'),
      ('Feedback', 'feedback/feedback.dart', 'const FeedbackOptions'),
      ('Customer support', 'support/support.dart', 'const SupportOptions'),
    ]) {
      final inCode = parameters(file, RegExp('$options\\(\\{'))..sort();
      expect(inCode, contains(heading == 'Install' ? 'baseUrl' : 'databaseId'), reason: '$heading: the code was not read');
      expect(table(heading)..sort(), inCode, reason: heading);
    }
  });
}

const _myApp = '''
class MyApp extends StatelessWidget {
  const MyApp({super.key});

  @override
  Widget build(BuildContext context) => const SizedBox();
}
''';

/// A file that the snippet can be analysed and called in.
String _fileOf(String kind, String code) {
  if (kind == 'file') return '$code\n$_myApp';
  String unless(String name, String argument) => RegExp('^$name:', multiLine: true).hasMatch(code) ? '' : '$argument,';
  final body = switch (kind) {
    'arguments' =>
      '''
Future<void> snippet() async {
  Inlet.init(
    baseUrl: 'https://inlet.example.com',
    ${unless('publishableKey', "publishableKey: 'ipk_x'")}
    ${RegExp(r'^(release|readRelease):', multiLine: true).hasMatch(code) ? '' : "release: const InletRelease('1.4.0'),"}
    $code
    ${unless('app', 'app: () {}')}
  );
}''',
    'statements' =>
      '''
Future<dynamic> snippet() async {
  ${code.contains('session.') && !code.contains('final session') ? 'final session = (await Inlet.feedback.createSession()).value!;' : ''}
  $code
}''',
    'elements' => 'Future<void> snippet() async {\n  <Widget>[\n$code\n  ];\n}',
    'expression' =>
      '''
Future<Widget> snippet() async {
  ${code.contains('session') ? 'final session = (await Inlet.feedback.createSession()).value!;' : ''}
  return MaterialApp(home: Scaffold(body: $code));
}''',
    _ => code,
  };
  // What a snippet may name, from the application and from the packages that the text names.
  return '''
// ignore_for_file: deprecated_member_use, unused_import, unused_local_variable, unused_element, avoid_print
import 'dart:io';
import 'dart:isolate';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'readme_stubs.dart';

$body
''';
}
