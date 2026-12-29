import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/real_inlet.dart';

Future<String> database() async => (await team('POST', '/v1/projects/${env('PROJECT')}/analytics-databases', {'name': 'Flutter ${DateTime.now().microsecondsSinceEpoch}', 'timezone': 'UTC'}))['id']! as String;

/// A database that was just made may answer that it is not ready, with the time to wait: it is waited out.
Future<List<Map<String, Object?>>> stored(String database, String installation, int atLeast) async {
  var found = <Map<String, Object?>>[];
  for (var i = 0; i < 40 && found.length < atLeast; i += 1) {
    await Inlet.flush(timeout: const Duration(seconds: 2));
    // The download of a profile holds every event of it (AN-125); the list of its events is paged.
    final answer = await team('GET', '/v1/analytics-databases/$database/profiles/installations/$installation/export?limit=1000');
    found = [for (final one in answer['events']! as List<Object?>) one! as Map<String, Object?>];
    await Future<void>.delayed(const Duration(milliseconds: 500));
  }
  return found;
}

void main() {
  test('a session and its events are stored as they were tracked, and what the server refuses is said', () async {
    final folder = testFolder();
    final id = await database();
    start(folder, analytics: AnalyticsOptions(databaseId: id, experiments: const {'door': 'a'}, attribution: 'ad'));
    final dropped = <AnalyticsDrop>[];
    Inlet.analytics.dropped.listen(dropped.add);
    Inlet.setUserId('person_1');
    Inlet.analytics.track('level_done', category: 'game', params: {'level': 3, 'time': 41.5, 'won': true, 'note': 'é😀' * 100});
    Inlet.analytics.screen('menu');
    await Future<void>.delayed(const Duration(seconds: 1));
    final installation = Inlet.analytics.getInstallationId()!;
    final names = [for (final event in await stored(id, installation, 4)) event['name']];
    expect(names, containsAll(['app_installed', 'app_started', 'level_done', 'screen_viewed']));
    expect(dropped, isEmpty);
    final events = await stored(id, installation, 4);
    final done = events.singleWhere((event) => event['name'] == 'level_done').toString();
    expect(done, allOf(contains('41.5'), contains('person_1'), contains('door'), contains('flutter'), contains('ad')));
    Inlet.analytics.track('old', timestamp: DateTime.utc(1970));
    for (var i = 0; i < 20 && dropped.isEmpty; i += 1) {
      await Inlet.flush(timeout: const Duration(seconds: 2));
      await Future<void>.delayed(const Duration(milliseconds: 500));
    }
    expect([dropped.single.reason, dropped.single.code], [AnalyticsDropReason.refused, 'event_too_old']);
    await Inlet.close();
  });

  test('two hundred events leave in batches, and arrive once', () async {
    final folder = testFolder();
    final id = await database();
    start(folder, analytics: AnalyticsOptions(databaseId: id));
    for (var i = 0; i < 200; i += 1) {
      Inlet.analytics.track('e${i % 10}', params: {'number': i});
    }
    await Future<void>.delayed(const Duration(seconds: 1));
    final found = await stored(id, Inlet.analytics.getInstallationId()!, 202);
    expect(found.where((event) => '${event['name']}'.startsWith('e')), hasLength(200));
    await Inlet.close();
  });
}
