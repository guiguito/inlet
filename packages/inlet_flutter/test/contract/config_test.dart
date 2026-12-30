import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/real_inlet.dart';

Future<void> publish(String database, Map<String, Object?> template) async {
  final draft = await team('GET', '/v1/config-databases/$database/draft');
  final saved = await team('PUT', '/v1/config-databases/$database/draft', {'template': template, 'revision': draft['revision']});
  await team('POST', '/v1/config-databases/$database/publish', {'revision': saved['revision']});
}

Map<String, Object?> template(int health, {bool hasSplit = false}) => {
  'conditions': [
    if (hasSplit) {'id': 'cnd_split1', 'name': 'Doors', 'kind': 'split', 'experiment': 'door', 'unit': 'installation', 'rules': <Object?>[], 'variants': [{'key': 'red', 'weight': 10000}, {'key': 'blue', 'weight': 0}]},
  ],
  'parameters': [
    {'key': 'boss_health', 'type': 'number', 'default': health},
    {'key': 'door_colour', 'type': 'string', 'default': 'grey', if (hasSplit) 'conditional': [{'condition': 'cnd_split1', 'variant': 'red', 'value': 'red'}, {'condition': 'cnd_split1', 'variant': 'blue', 'value': 'blue'}]},
    {'key': 'shop_open', 'type': 'boolean', 'default': true, 'live': true},
    {'key': 'waves', 'type': 'json', 'default': {'first_wave': [1, 2, 3], 'itemName': 'Orc'}},
  ],
};

void main() {
  test('a published version, a split and an unpublication reach the client', () async {
    final folder = testFolder();
    final name = 'Flutter ${DateTime.now().microsecondsSinceEpoch}';
    final id = (await team('POST', '/v1/projects/${env('PROJECT')}/config-databases', {'name': name}))['id']! as String;
    await publish(id, template(240));
    final options = ConfigOptions(databaseId: id, defaults: const {'boss_health': 300}, attributes: const {'level': 3});
    start(folder, config: options);
    final errors = <ConfigError>[];
    Inlet.config.errors.listen(errors.add);
    expect(await Inlet.config.ready(timeout: const Duration(seconds: 10)), isTrue);
    expect(Inlet.config.getInt('boss_health'), 240);
    expect(Inlet.config.getJson('waves'), {'first_wave': [1, 2, 3], 'itemName': 'Orc'});
    expect(Inlet.config.getInstallationId(), isNotNull);
    expect(Inlet.config.getDetails('boss_health').version, 1);
    // The same again: nothing changed.
    expect(await Inlet.config.refresh(), isTrue);
    expect(Inlet.config.activate(), isEmpty);
    await publish(id, template(100, hasSplit: true));
    await Inlet.config.refresh();
    expect(Inlet.config.getInt('boss_health'), 240, reason: 'it waits');
    expect(Inlet.config.activate(), unorderedEquals(['boss_health', 'door_colour']));
    expect([Inlet.config.getInt('boss_health'), Inlet.config.getString('door_colour'), Inlet.config.getExperiments()], [100, 'red', {'door': 'red'}]);
    // The next launch has it from the start.
    await Inlet.close();
    start(folder, config: options);
    Inlet.config.errors.listen(errors.add);
    await Inlet.config.ready(timeout: const Duration(seconds: 10));
    expect(Inlet.config.getInt('boss_health'), 100);
    await team('POST', '/v1/config-databases/$id/unpublish', {'confirm': name});
    await Inlet.config.refresh();
    expect([Inlet.config.getInt('boss_health', 300), Inlet.config.getExperiments()], [300, <String, String>{}]);
    expect(errors, isEmpty);
    await Inlet.close();
  });
}
