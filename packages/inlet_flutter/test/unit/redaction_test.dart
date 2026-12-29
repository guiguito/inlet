import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/crash/envelope.dart';
import 'package:inlet_flutter/src/crash/redaction.dart' show redactByShape;

import '../support/examples.dart';
import '../support/provoke.dart';

typedef Said = ({String name, String text, List<Object?> on, bool isReplaced});

/// As the module cuts it, whose own error is not here: the type, and `Instance of`, are not of the message.
String wordsOf(Said one) => one.name.startsWith('js, ') ? one.text : one.text.replaceFirst(RegExp(r'^(?!SyntaxError|LateInit)\w*(?:Error|Exception)(?:: |$)'), '');

void main() {
  final said = <Said>[
    for (final row in (jsonDecode(File('test/support/dart_shapes.json').readAsStringSync()) as List<Object?>).cast<Map<String, Object?>>())
      if (row case {'name': final String name, 'text': final String text, 'on': final List<Object?> on} when !name.startsWith(RegExp('trace: |page: ')))
        (name: name, text: text, on: on, isReplaced: on.any((one) => '$one'.contains('obfuscated') || '$one'.startsWith(RegExp('js|wasm')))),
  ];

  group('examples: ', () {
    for (final example in examples('patterns')) {
      test(example.name, () => expect(redactPatterns('${example.input}'), example.output));
    }
  });

  test('no error of Dart or Flutter lets through the text it was given, on the VM, as JavaScript and as WebAssembly', () {
    expect({for (final one in said) ...one.on}, containsAll(['android 3.41.9, obfuscated', 'android 3.50.4, obfuscated', 'js 3.41.9, webkit', 'android 3.41.9, debug', 'wasm 3.50.4, chromium']));
    for (final one in said) {
      for (final words in [one.text, wordsOf(one)]) {
        for (final isReplaced in [false, true]) {
          expect(redactByShape(words, areNamesReplaced: isReplaced), isNot(contains(personal)), reason: '${one.name}: ${one.text}');
        }
      }
    }
  });

  test('what Dart and Flutter say of a mistake is still told', () {
    // Their own words are all that these quote, or an application made them.
    final quoted = RegExp(r'^(?:own |js, |tree: (?:build that throws|future builder|layout that throws|paint that throws)|flutter error|font$|future (?:error|wait)|num\.parse|jsonEncode, toJson)');
    final lost = <String>{};
    for (final one in said) {
      if (quoted.hasMatch(one.name)) continue;
      final words = wordsOf(one);
      // As JavaScript, a number that is none is quoted without a word.
      if (words.isEmpty || words.contains(RegExp('^(?:12 )?$person'))) continue;
      if (redactByShape(words, areNamesReplaced: one.isReplaced) == '<redacted>') lost.add('${one.name}, ${one.on.first}: ${words.split('\n').first}');
    }
    expect(lost, isEmpty);
  });

  test('names replaced by the compiler are the same marker in two builds, on the VM and on the web', () {
    for (final (kind, from) in [('android', '3.41.9, obfuscated'), ('js', '3.50.4, chromium'), ('wasm', '3.50.4, chromium')]) {
      for (final one in said.where((one) => one.on.contains('$kind $from') && !one.name.startsWith('js, '))) {
        final kept = redactByShape(wordsOf(one), areNamesReplaced: true);
        expect(kept, isNot(contains('minified:')), reason: one.text);
        expect(kept, isNot(matches(RegExp(r"'(?!String|int|Null|utf)[A-Za-z$][\w$]{0,3}={0,2}'"))), reason: '${one.name}: $kept');
      }
    }
    String of(String type, String name) => redactByShape("Class '$type' has no instance method '$name'.", areNamesReplaced: true);
    expect(of('aB', 'c'), of('Xy', 'zz9'));
  });

  test('here, as a debug build says it', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    var count = 0;
    for (final MapEntry(key: name, value: work) in provocations.entries) {
      final error = await errorOf(work);
      if (error == null) continue;
      count += 1;
      final (:type, :words) = tellOf(error, areNamesReplaced: false);
      expect(defaultRedaction(words), isNot(contains(personal)), reason: '$name: $error');
      expect(type, matches(RegExp(r'^[A-Z]\w+$')), reason: '$name: $error');
    }
    expect(count, greaterThan(180));
  }, timeout: const Timeout(Duration(minutes: 3)));

  test('a message of the application is redacted, also one that is like one of Dart', () {
    for (final (words, kept) in [
      ('Alice is signed out', '<redacted>'),
      ('ALICE is signed out', '<redacted>'),
      ('zoe is null', '<redacted>'),
      ('No Alice found.', '<redacted>'),
      ("type 'int' is not a subtype of type 'Alice Smith'", "type 'int' is not a subtype of type '<str>'"),
      ('Bad state: No element\nof Alice', 'Bad state: No element'),
      ('Bad state: No elements for Alice', '<redacted>'),
      ('RangeError (Alice): Invalid value: Not in inclusive range 0..3: 5', 'RangeError (<str>): Invalid value: Not in inclusive range 0..3: <n>'),
      ('RangeError (index): Invalid value: Not in inclusive range 0..3: 0612345678', 'RangeError (index): Invalid value: Not in inclusive range 0..3: <n>'),
      ('RangeError (index): Index out of range: index should be less than 3: 4821', 'RangeError (index): Index out of range: index should be less than 3: <n>'),
      ('Invalid argument(s): 123456', 'Invalid argument(s): <n>'),
      ('Invalid argument: 4821', 'Invalid argument: <n>'),
      ('Value not in range: 42', 'Value not in range: <n>'),
      ('Invalid value in input: 65', 'Invalid value in input: <n>'),
      ("Invalid character in cookie name, code unit: '65' (at character 4)", "Invalid character in cookie name, code unit: '<n>' (at character 4)"),
      ('HTTP request failed, statusCode: 404, https://alice.example', 'HTTP request failed, statusCode: 404, <str>'),
      ('PlatformException(Alice, Bob, null, null)', 'PlatformException(<str>, <str>)'),
      ('PlatformException(33612345678, x, null, null)', 'PlatformException(<str>, <str>)'),
      ("Cannot open file, path = '/home/alice/a (OS Error: b, errno = 5)' (OS Error: No such file or directory, errno = 2)", 'Cannot open file (errno 2)'),
      ('Cannot open file for Alice', '<redacted>'),
      ('Handshake error in client (OS Error: \n\tCERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate(handshake.cc:393))', 'Handshake error in client (CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate)'),
      ("ClientException with SocketException: Failed host lookup: 'alice.example' (OS Error: nope, errno = 8), uri=https://alice.example/a", "ClientException with SocketException: Failed host lookup: '<str>' (errno 8)"),
      ('MissingPluginException(No implementation found for method getAll on channel plugins.flutter.io/shared_preferences)', 'MissingPluginException(No implementation found for method getAll on channel plugins.flutter.io/shared_preferences)'),
      ("'file:///Users/alice/shop/lib/main.dart': Failed assertion: line 3 pos 5: 'alice': Alice", "'<str>': Failed assertion: line 3 pos 5: <str>"),
      ("'package:flutter/src/rendering/box.dart': Failed assertion: line 3 pos 5: 'hasSize': Alice", "'package:flutter/src/rendering/box.dart': Failed assertion: line 3 pos 5: 'hasSize': <str>"),
      ('', ''),
      ('   ', ''),
    ]) {
      expect(redactByShape(words, areNamesReplaced: false), kept, reason: words);
    }
  });

  test('the other three policies', () {
    expect(keepMessages(' As it is\n'), ' As it is\n');
    final policy = redactExcept([RegExp(r'^Sync failed after \d+ tries$')]);
    expect([policy(' Sync failed after 3 tries '), policy('Sync failed for Alice'), policy('')], ['Sync failed after 3 tries', '<redacted>', '']);
  });

  test('a long message takes a time that grows with its length alone', () {
    final watch = Stopwatch()..start();
    for (final text in ["type '" * 170, 'x: ' * 330, "'package:flutter/${'a' * 900}", "Class '${"' has no instance method '" * 40}", '${'required ' * 110}!', '<' * 1000]) {
      redactByShape(text, areNamesReplaced: false);
      redactByShape("type '$text' is not a subtype of type '$text'", areNamesReplaced: false);
    }
    expect(watch.elapsedMilliseconds, lessThan(400));
  });

  test('what an error is called, and says', () {
    Told told(Object error, {bool areNamesReplaced = false}) => tellOf(error, areNamesReplaced: areNamesReplaced);
    expect(told(QuillfeatherException()), (type: 'QuillfeatherException', words: 'The order of $person failed'));
    expect(told(_Private<int>()), (type: 'Private', words: ''));
    expect(told(Exception('Nope')), (type: 'Exception', words: 'Nope'));
    expect(told(const FormatException('Nope')), (type: 'FormatException', words: 'Nope'));
    expect(told(StateError('Nope')), (type: 'StateError', words: 'Bad state: Nope'));
    expect(told('Nope'), (type: 'String', words: 'Nope'));
    expect(told('Exception: Nope'), (type: 'Exception', words: 'Nope'));
    expect(told(_Mute()), (type: 'Mute', words: ''));
    expect(told(TimeoutException('Nope')).type, 'TimeoutException');
    // As a build whose names are two letters.
    expect(told(QuillfeatherException(), areNamesReplaced: true).type, 'Exception');
    expect(told(_Mute(), areNamesReplaced: true).type, 'Error');
    expect(told(RangeError.index(1, const <int>[]), areNamesReplaced: true).type, 'IndexError');
    expect(told(const SocketException('Nope'), areNamesReplaced: true), (type: 'SocketException', words: 'Nope'));
    expect(told(const PathNotFoundException('/home/alice', OSError('Nope', 2), 'Cannot open file'), areNamesReplaced: true).type, 'PathNotFoundException');
    expect(cutWords('word ' * 400).length, inInclusiveRange(990, 1000));
  });
}

class _Private<T> implements Exception {}

class _Mute extends Error {
  @override
  String toString() => throw StateError('no');
}
