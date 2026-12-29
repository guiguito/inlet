import 'package:flutter_test/flutter_test.dart';

import '../support/examples.dart';

void main() {
  test('the examples shared with the other SDKs are found', () {
    for (final file in ['text', 'fingerprint', 'patterns', 'events', 'answers']) {
      expect(examples(file), isNotEmpty, reason: file);
    }
  });
}
