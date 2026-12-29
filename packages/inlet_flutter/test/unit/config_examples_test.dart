import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/app.dart';
import '../support/examples.dart';

/// RC-112, FL-100: what each read gives for a remote value and a default of each type, as the other SDKs read them.
void main() {
  setUpAll(App.binding);

  test('every read gives what the shared examples say', () async {
    for (final example in examples('config')) {
      final {'defaults': defaults as Map<String, Object?>, 'values': values as Map<String, Object?>} = example.input! as Map<String, Object?>;
      final app = App()..values = values;
      app.init(config: ConfigOptions(databaseId: 'cfg_one', defaults: defaults));
      expect(await Inlet.config.ready(), isTrue, reason: example.name);
      final details = Inlet.config.getDetails('key');
      expect({
        'value': details.value,
        'source': details.source.code,
        'bool': Inlet.config.getBoolean('key'),
        'number': Inlet.config.getNumber('key'),
        'string': Inlet.config.getString('key'),
        'json': Inlet.config.getJson('key'),
      }, example.output, reason: example.name);
      await Inlet.close();
      app.kill();
    }
  });
}
