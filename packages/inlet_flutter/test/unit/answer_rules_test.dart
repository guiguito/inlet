import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/feedback/answer_rules.dart';

import '../support/examples.dart';

void main() {
  test('the examples of answers, as the TypeScript code writes them', () {
    for (final (:name, :input, :output) in examples('answers')) {
      final given = input! as Map<String, Object?>;
      final definition = given['definition']! as Map<String, Object?>;
      final form = readForm({'formVersion': 1, 'pages': definition['pages']});
      final result = validateAnswers(form?.pages ?? const [], given['answers']! as Map<String, Object?>);
      final expected = output! as Map<String, Object?>;
      expect(result.details.isEmpty, expected['ok'], reason: name);
      if (expected['ok'] == true) {
        expect(result.answers, expected['answers'], reason: name);
      } else {
        expect([for (final detail in result.details) detail.code], expected['codes'], reason: name);
      }
    }
  });

  test('a form of a shape nobody expected is none, and odd fields are left out', () {
    for (final body in [
      null, 'x', 3, <Object?>[], <String, Object?>{},
      {'formVersion': 0, 'pages': [<String, Object?>{}]},
      {'formVersion': 1, 'pages': <Object?>[]},
      {'formVersion': 1, 'pages': ['no']},
      {'formVersion': 1, 'pages': [{'elements': 'no'}]},
      {'formVersion': 1, 'pages': [{'elements': [{'id': 1, 'type': 'text'}]}]},
      {'formVersion': '1', 'pages': [{'elements': <Object?>[]}]},
    ]) {
      expect(readForm(body), isNull, reason: '$body');
    }
    final form = readForm({
      'formVersion': 1,
      'pages': [{'elements': [{'id': 'a', 'type': 'choice', 'options': [3, {'id': 'o', 'label': 4}], 'maxCount': 'x', 'label': 7, 'maxLength': -1}, {'id': 'b', 'type': 'new'}]}],
    });
    final [choice, unknown] = form!.pages.single.elements;
    expect([choice.label, choice.options.single.id, choice.maxCount, choice.maxLength, unknown.isQuestion], ['', 'o', 5, null, false]);
  });

  test('an answer of a million characters and a thousand options is read at once', () {
    final form = readForm({
      'formVersion': 1,
      'pages': [{'elements': [
        {'id': 'm', 'type': 'choice', 'selection': 'multi', 'options': [for (var i = 0; i < 20000; i += 1) {'id': 'o$i'}]},
        {'id': 'e', 'type': 'email'},
      ]}],
    });
    final watch = Stopwatch()..start();
    final result = validateAnswers(form!.pages, {
      'm': {'optionIds': [for (var i = 0; i < 20000; i += 1) 'o$i']},
      'e': {'value': '${'a.' * 500000}@'},
    });
    expect(result.details.single.code, 'invalid_email');
    expect(watch.elapsed, lessThan(const Duration(seconds: 2)));
  });
}
