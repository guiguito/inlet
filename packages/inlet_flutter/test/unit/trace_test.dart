import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/crash/envelope.dart';
import 'package:inlet_flutter/src/crash/trace.dart';

import '../support/provoke.dart' show personal;

const _init = '''
#0      CrashModule.start (package:inlet_flutter/src/crash/crash.dart:300:40)
#1      InletModule.begin (package:inlet_flutter/src/core/module.dart:134:5)
#2      Inlet.init (package:inlet_flutter/src/inlet.dart:150:10)
#3      startShop (package:shop_core/start.dart:8:9)
#4      main (package:shop/main.dart:5:3)
#5      _runMain.<anonymous closure> (dart:ui/hooks.dart:341:23)
#6      _delayEntrypointInvocation.<anonymous closure> (dart:isolate-patch/isolate_patch.dart:313:19)
''';

void main() {
  /// What releases really gave: test/support/dart_shapes.json.
  final traces = {
    for (final row in (jsonDecode(File('test/support/dart_shapes.json').readAsStringSync()) as List<Object?>).cast<Map<String, Object?>>())
      if (row case {'name': final String name, 'text': final String text, 'on': final List<Object?> on} when name.startsWith('trace: '))
        for (final one in on) '$one ${name.substring(7)}': text,
  };
  String trace(String on, String which) => traces['$on $which'] ?? fail('No trace of $on');

  test('the application’s package is the one that holds main, also when a package of the team calls init', () {
    final home = Home.of(_init);
    expect([home.package, home.packages], ['shop', {'shop'}]);
    expect(Home.of(_init, appPackages: ['shop', 'shop_core']).packages, {'shop', 'shop_core'});
    // Called from a widget, Flutter is outermost.
    expect(Home.of('$_init#7      _InkResponseState.handleTap (package:flutter/src/material/ink_well.dart:1:2)').package, 'shop');
    expect(Home.of('').packages, isEmpty);
  });

  test('without the frame of main it is the innermost, as another tool may have called back', () {
    const callback = '''
#0      Inlet.init (package:inlet_flutter/src/inlet.dart:150:10)
#1      start.<anonymous closure> (package:shop/start.dart:5:3)
#2      ToolFlutter.init (package:tool_flutter/tool.dart:80:20)
<asynchronous suspension>
''';
    expect(Home.of(callback).package, 'shop');
    expect(Home.of('$callback#3      main (package:shop_app/main.dart:4:3)').package, 'shop_app');
    expect(Home.of('$callback#3      main.<anonymous closure> (package:shop_app/main.dart:4:3)').package, 'shop_app');
    expect(Home.of('package:inlet_flutter/src/inlet.dart 1:2  init\npackage:shop/main.dart 4:3  main\npackage:tool/zone.dart 1:1  run').package, 'shop');
  });

  test('a plain trace gives a file of the application by its package, and of others the function alone', () {
    final frames = readTrace('''
#0      Shop.pay.<anonymous closure> (package:shop/src/shop.dart:12:5)
<asynchronous suspension>
#1      new Till (package:shop_core/till.dart:7)
#2      _rootRunUnary (dart:async/zone.dart:1399:13)
#3      main (file:///Users/alice/shop/test/a_test.dart:3:4)
===== asynchronous gap ===========================
nonsense
''', Home.of(_init)).frames;
    expect(frames, [
      {'function': 'Shop.pay.<anonymous closure>', 'file': 'package:shop/src/shop.dart', 'line': 12, 'col': 5, 'inApp': true},
      {'function': 'new Till', 'file': '<external>', 'line': 7, 'inApp': false},
      {'function': '_rootRunUnary', 'file': '<external>', 'line': 1399, 'col': 13, 'inApp': false},
      {'function': 'main', 'file': '<external>', 'line': 3, 'col': 4, 'inApp': false},
    ]);
  });

  test('the SDK is not where it went wrong', () {
    final frames = readTrace(_init, Home.of(_init)).frames;
    expect(frames.first, {'function': 'startShop', 'file': '<external>', 'line': 8, 'col': 9, 'inApp': false});
  });

  test('a debug build in a browser', () {
    final frames = readTrace('dart-sdk/lib/_internal/js_dev_runtime/private/ddc_runtime/errors.dart 307:3  throw_\npackages/shop/main.dart 9:7                pay\npackage:flutter/src/gestures/tap.dart 1:2  handleTap', Home.of(_init)).frames;
    expect([for (final frame in frames) (frame['function'], frame['file'], frame['line'])], [('throw_', external, 307), ('pay', 'package:shop/main.dart', 9), ('handleTap', external, 1)]);
  });

  test('thirty frames of three hundred', () {
    final long = [for (var i = 0; i < 300; i += 1) '#$i      f$i (package:shop/a.dart:$i:1)'].join('\n');
    expect(readTrace(long, Home.of(_init)).frames, hasLength(30));
    expect(readTrace(long, Home.of(_init), most: 1).frames.single['function'], 'f0');
  });

  group('a coded trace', () {
    for (final version in ['3.41.9', '3.50.4']) {
      test('gives offsets, and a text that the decoder of Dart reads, without an address, a process or a thread: $version', () {
        final text = trace('android $version, obfuscated', 'thrown');
        final (:frames, :coded) = readTrace(text, Home.of(text));
        expect(frames, isNotEmpty);
        for (final frame in frames) {
          expect(frame, {'function': matches(RegExp(r'^\+0x[0-9a-f]+$')), 'inApp': true});
        }
        expect(coded, {'buildId': matches(RegExp(r'^[0-9a-f]{32}$')), 'architecture': 'arm64', 'trace': isA<String>()});
        final kept = '${coded?['trace']}';
        for (final found in RegExp(r'pid: (\d+), tid: (\d+)|(?:abs|isolate_dso_base:|isolate_instructions:) ([0-9a-f]+)').allMatches(text)) {
          for (final secret in [found[1], found[2], found[3]?.replaceFirst(RegExp('^0+'), '')]) {
            if (secret != null && secret.length > 3) expect(kept, isNot(contains(secret)));
          }
        }
        // The first frame says where the instructions begin: `virt` less its offset.
        final first = RegExp(r'virt ([0-9a-f]+) _kDart\w+\+0x([0-9a-f]+)').firstMatch(kept);
        final start = int.parse('${first?[1]}', radix: 16) - int.parse('${first?[2]}', radix: 16);
        expect(kept, contains('isolate_instructions: ${start.toRadixString(16)}, vm_instructions: '));
        expect(kept, contains('isolate_dso_base: 0, vm_dso_base: 0'));
        expect(readTrace(text, Home.of(text), most: 1).frames.single, frames.first);
      });
    }

    String long(int count) => [
      '*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***', 'pid: 4242, tid: 515151, name 1.ui', 'os: android arch: arm64 comp: yes sim: no', "build_id: 'a93a69d1250d3027e5b3c0c4934939fe'",
      'isolate_dso_base: 7473adb000, vm_dso_base: 0', 'isolate_instructions: 7473beb000, vm_instructions: 0',
      for (var i = 0; i < count; i += 1) '    #${'$i'.padLeft(2, '0')} abs 0000007473e7e6ff virt 00000000003a36ff _kDartSnapshotText+0x2936ff',
    ].join('\n');

    Map<String, Object?> envelope(Map<String, Object?> context) => {
      'eventId': '0193f2a4-7c1e-7abc-8def-0123456789ab', 'timestamp': '2026-12-29T10:00:00.000Z', 'kind': 'message', 'sdk': {'name': 'a', 'version': '1'},
      'release': {'version': '1'}, 'exception': {'type': 'a', 'message': 'b'}, 'context': context,
    };

    test('of three hundred frames is held to 6 KiB, and gives way to the context of the application', () {
      final coded = readTrace(long(300), Home.of('')).coded;
      final whole = '${coded?['trace']}';
      expect(jsonEncode(whole).length, inInclusiveRange(5000, 6144));
      Map<String, Object?> fitted(int size) {
        final (envelope: found, :problem) = fitEnvelope(envelope({'flutter': {...?coded}, 'own': 'x' * size}));
        expect(problem, isNull);
        expect(jsonEncode(found['context']).length, lessThanOrEqualTo(16384));
        return found['context']! as Map<String, Object?>;
      }

      expect((fitted(9000)['flutter']! as Map<String, Object?>)['trace'], whole);
      final shorter = '${(fitted(12288)['flutter']! as Map<String, Object?>)['trace']}';
      expect(whole, startsWith(shorter));
      expect(shorter, contains(' #00 '));
      expect(fitted(16300).keys, ['own']);
      expect(fitEnvelope(envelope({'flutter': {...?coded}, 'own': 'x' * 16384})).problem, 'context exceeds 16 KiB');
    });

    test('with a part of the virtual machine’s own', () {
      final (:frames, :coded) = readTrace('*** *** ***\n    #00 abs 01 virt 0000000000001050 _kDartVmSnapshotInstructions+0x50\n    #01 abs 02 virt 0000000000002100 _kDartIsolateSnapshotInstructions+0x100\n', Home.of(''));
      expect(frames.map((frame) => frame['function']), ['+0x100']);
      expect(coded?['trace'], contains('isolate_instructions: 2000, vm_instructions: 1000'));
    });
  });

  group('a trace of the web', () {
    for (final version in ['3.41.9', '3.50.4']) {
      for (final browser in ['chromium', 'firefox', 'webkit']) {
        for (final kind in ['js', 'wasm']) {
          test('gives the file’s base name and never the page’s address: $kind, $browser, $version', () {
            final home = Home.of(trace('$kind $version, $browser', 'of main'));
            final frames = readTrace(trace('$kind $version, $browser', 'thrown'), home).frames;
            expect(frames.length, greaterThan(3));
            expect('$frames', isNot(contains('localhost')));
            for (final frame in frames) {
              expect(frame, containsPair('inApp', true));
              expect(frame['file'], kind == 'wasm' && browser == 'chromium' ? 'main.dart.wasm' : 'main.dart.js');
              if (frame['line'] == null) expect(frame['function'], matches(RegExp(r'^wasm-function\[\d+\]:0x[0-9a-f]+$')));
            }
          });
        }
      }
    }

    final home = Home.of('at a (https://shop.example/main.dart.js:1:2)\n    at a (https://shop.example/main.dart.js:1:2)');

    test('a part that is loaded later is the application’s, and another script is not', () {
      final frames = readTrace('Error\n    at Object.b (https://shop.example/a/main.dart.js_1.part.js?v=alice#x:12:5)\n    at chrome-extension://abc/inject.js:3:4\n    at Array.map (<anonymous>)\nfoo@https://shop.example/other.js:1:2', home).frames;
      expect(frames, [
        {'function': 'Object.b', 'file': 'main.dart.js_1.part.js', 'line': 12, 'col': 5, 'inApp': true},
        {'file': '<external>', 'line': 3, 'col': 4, 'inApp': false},
        {'function': 'foo', 'file': '<external>', 'line': 1, 'col': 2, 'inApp': false},
      ]);
    });

    test('a message that stands before the trace is no frame', () {
      expect(readTrace('Error: No customer Zoe Quillfeather\nzoe@quillfeather.example\n    at Zoe Quillfeather (quillfeather.example)\nat zoe (quill:1:2)', home).frames, isEmpty);
    });
  });

  test('nothing personal of what the releases gave is in a frame', () {
    for (final text in traces.values) {
      expect('${readTrace(text, Home.of(text))}', isNot(contains(personal)));
    }
  });

  test('a trace is read in a time that grows with its length alone', () {
    final watch = Stopwatch()..start();
    for (final text in ['a' * 200000, '${' ' * 900}\n' * 200, '    at ${'a (' * 300}\n' * 200, '#0 ${'a (' * 320}\n' * 200, '${'handler' * 140}@\n' * 200]) {
      readTrace(text, Home.of(text));
    }
    expect(watch.elapsedMilliseconds, lessThan(1500));
  });
}
