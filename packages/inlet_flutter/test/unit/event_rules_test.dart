import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/analytics/event_rules.dart';

import '../support/examples.dart';

void main() {
  test('the examples of events, as the TypeScript code writes them', () {
    for (final (:name, :input, :output) in examples('events')) {
      // What is no object never gets this far in Dart.
      if (input is! Map<String, Object?>) continue;
      final result = validateEvent(input);
      final expected = output! as Map<String, Object?>;
      if (expected['ok'] == true) {
        expect(result.event, expected['event'], reason: name);
        expect(result.warnings, expected['warnings'], reason: name);
      } else {
        expect(result.event, isNull, reason: name);
        expect(result.code, expected['code'], reason: name);
        expect(result.field, expected['field'], reason: name);
      }
    }
  });

  test('a param of a kind JSON does not have is refused, and never turned into text', () {
    for (final value in <Object?>[DateTime.now(), double.nan, double.infinity, () {}, <int>{1}, Object()]) {
      final result = validateEvent({
        'eventId': '0193f2a4-7c1e-7abc-8def-0123456789ab', 'timestamp': '2026-12-29T10:00:00.000Z', 'name': 'a', 'userId': 'u',
        'app': {'version': '1'}, 'sdk': {'name': 's', 'version': '1'}, 'params': {'p': value},
      });
      expect((result.code, result.field), ('invalid_event', 'params.p'), reason: '$value');
    }
  });
}
