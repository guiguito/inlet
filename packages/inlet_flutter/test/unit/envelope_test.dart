import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/crash/envelope.dart';

import '../support/examples.dart';

Map<String, Object?> _whole([Map<String, Object?> more = const {}]) => {
  'eventId': '0193F2A47C1E7ABC8DEF0123456789AB', 'timestamp': '2026-12-29T10:00:00.000Z', 'kind': 'exception', 'platform': 'other',
  'sdk': {'name': 'inlet_flutter', 'version': '0.1.0'}, 'release': {'version': '1.0.0', 'build': null},
  'exception': {'type': 'StateError', 'message': 'm' * 300, 'handled': true, 'frames': [for (var i = 0; i < 40; i += 1) {'function': 'f' * 200, 'line': -4, 'col': 2.0, 'inApp': true, 'other': 1}]},
  ...more,
};

void main() {
  test('the bounds are those of the server', () {
    final limits = examples('fingerprint').firstWhere((one) => one.name == 'limits').output! as Map<String, Object?>;
    final (:envelope, :problem) = fitEnvelope(_whole({
      'tags': {for (var i = 0; i < 30; i += 1) 'tag $i': 'v' * 300}, 'fingerprint': [for (var i = 0; i < 12; i += 1) 'p' * 200], 'user': {'id': 'u' * 200},
    }));
    expect(problem, isNull);
    expect(envelope['eventId'], '0193f2a4-7c1e-7abc-8def-0123456789ab');
    expect(envelope['release'], {'version': '1.0.0'});
    final exception = envelope['exception']! as Map<String, Object?>;
    expect('${exception['message']}'.length, limits['messageMaxLength']);
    final frames = exception['frames']! as List<Object?>;
    expect(frames.length, limits['framesMax']);
    expect(frames.first, {'function': 'f' * 128, 'line': 0, 'col': 2, 'inApp': true});
    expect((envelope['tags']! as Map<String, Object?>).length, limits['tagsMax']);
    expect((envelope['fingerprint']! as List<Object?>).length, limits['fingerprintPartsMax']);
    expect('${(envelope['fingerprint']! as List<Object?>).first}'.length, limits['fingerprintPartMaxLength']);
    expect('${(envelope['user']! as Map<String, Object?>)['id']}'.length, limits['userIdMaxLength']);
  });

  test('nonsense is left out, or said', () {
    final (:envelope, :problem) = fitEnvelope(_whole({'os': 5, 'user': 'alice', 'tags': ['a'], 'platform': 'flutter', 'sessionId': 'alice', 'unknown': 1, 'fingerprint': 'x'}));
    expect(problem, isNull);
    expect(envelope.keys, ['eventId', 'timestamp', 'kind', 'sdk', 'release', 'exception']);
    for (final time in ['2026-02-31T10:00:00Z', '2025-02-29T10:00:00Z', '2026-04-31T10:00:00Z', '2026-12-29T10:00Z']) {
      expect(fitEnvelope(_whole({'timestamp': time})).problem, contains('timestamp'), reason: time);
    }
    for (final time in ['2024-02-29T10:00:00Z', '2026-12-31T10:00:00.123456+01:00']) {
      expect(fitEnvelope(_whole({'timestamp': time})).problem, isNull, reason: time);
    }
    for (final (wrong, why) in [
      ({'eventId': 'x'}, 'eventId'), ({'timestamp': 'yesterday'}, 'timestamp'), ({'kind': 'Not A Kind'}, 'kind'), ({'release': {'build': '1'}}, 'version'),
      ({'exception': null}, 'exception'), ({'os': {'version': '1'}}, 'os'), ({'kind': 'native', 'native': {'fault': 'x'}}, 'native'), ({'kind': 'unclean-exit'}, 'exit'),
      ({'context': {'when': DateTime(2026)}}, 'JSON'), ({'context': {'a': 'x' * 16384}}, '16 KiB'),
      ({'context': [for (var i = 0; i < 70; i += 1) 0].fold<Object?>(1, (inner, _) => {'a': inner})}, 'nests'),
    ]) {
      expect(fitEnvelope(_whole(wrong)).problem, contains(why), reason: '$wrong');
    }
  });

  test('half a character and U+0000 are in nothing that is sent', () {
    final (:envelope, problem: _) = fitEnvelope(_whole({'tags': {'a\uD83D': 'b\u0000'}, 'context': {'c\uDE00': 'd\uD83D'}}));
    expect(jsonEncode(envelope), isNot(contains(RegExp(r'\\u0000|\\ud83d|\\ude00'))));
  });

  test('what ends a session', () {
    expect(isCrash({'kind': 'exception', 'exception': {'handled': true}}), isFalse);
    expect(isCrash({'kind': 'exception', 'exception': {'handled': false}}), isTrue);
    expect(isCrash({'kind': 'render-error', 'exception': {'handled': false}}), isFalse);
    expect(['unhandled-rejection', 'native', 'unclean-exit', 'renderer-gone', 'message', 'child-exit'].map((kind) => isCrash({'kind': kind})), [true, true, true, true, false, false]);
  });
}
