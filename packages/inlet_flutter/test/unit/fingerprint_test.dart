import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/text.dart';
import 'package:inlet_flutter/src/crash/fingerprint.dart';

import '../support/examples.dart';

void main() {
  for (final example in examples('fingerprint')) {
    if (example.name == 'limits') continue;
    test(example.name, () {
      if (example.input case final String message) return expect(normalizeMessage(message), example.output);
      final envelope = example.input! as Map<String, Object?>;
      final parts = fingerprintParts(envelope);
      expect({'parts': parts, 'hash': fingerprintOf(envelope)}, example.output);
      expect(sha256Hex(parts.map((part) => '${part.length}:$part').join('\n')), fingerprintOf(envelope));
    });
  }
}
