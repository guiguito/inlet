import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/client.dart';
import 'package:inlet_flutter/src/core/core.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/platform_io.dart';

/// Beside a real Inlet: packages/godot/tools/with-server.mjs gives the addresses.
String env(String name) => Platform.environment['INLET_TEST_$name'] ?? (throw StateError('INLET_TEST_$name is not there: run it with with-server.mjs'));

void main() {
  final said = <String>[];
  Client client(String key) => Client(IoPlatform(), sayPlainly: said.add)..open(env('URL'), key);
  setUp(said.clear);

  test('health lists what the modules ask for', () async {
    final answer = await client(env('PUBLISHABLE')).send('GET', Client.health);
    expect(answer.status, 200);
    expect(answer.body, isA<Map<String, Object?>>().having((body) => body['capabilities'], 'capabilities', containsAll(['analytics', 'config', 'support'])));
  });

  test('a report that the core dressed is taken, and what is wrong is answered with a code', () async {
    final report = {
      'eventId': '0193f2a4-7c1e-7abc-8def-0123456789ab', 'timestamp': DateTime.now().toUtc().toIso8601String(), 'kind': 'exception',
      'exception': {'type': 'StateError', 'message': 'From the core', 'handled': true, 'frames': <Object?>[]}, 'platform': 'other', 'release': {'version': '1.0.0'}, 'sdk': {'name': 'inlet_flutter', 'version': '0.1.0'},
    };
    final path = '/v1/crash-databases/${env('CRASH')}/reports';
    final taken = await client(env('PUBLISHABLE')).send('POST', path, body: Body.json(report));
    expect(taken.status, anyOf(200, 201, 202), reason: '${taken.body}');
    final refused = await client(env('PUBLISHABLE')).send('POST', path, body: Body.json({}));
    expect(refused.status, inInclusiveRange(400, 499));
    expect(refused.body, isA<Map<String, Object?>>().having((body) => body['error'], 'error', isNotNull));
  });

  test('a key and a database that the server refuses are said once each, in every build', () async {
    final wrong = client('ipk_wrong');
    for (var i = 0; i < 2; i += 1) {
      final answer = await wrong.send('POST', '/v1/config-databases/${env('CONFIG')}/fetch', body: Body.json({}));
      expect(answer.status, 401, reason: '${answer.body}');
    }
    final answer = await client(env('PUBLISHABLE')).send('POST', '/v1/config-databases/cfg_000000000000/fetch', body: Body.json({}));
    expect(answer.status, 403, reason: '${answer.body}');
    printOnFailure(jsonEncode(answer.body));
    expect(said.toSet(), [contains('publishableKey'), contains('cfg_000000000000')]);
  });

  test('init against a real Inlet, with a file system of its own', () async {
    final folder = Directory.systemTemp.createTempSync('inlet-contract');
    addTearDown(() => folder.deleteSync(recursive: true));
    TestWidgetsFlutterBinding.ensureInitialized();
    // The binding of a test puts a client of its own in the way.
    HttpOverrides.global = null;
    final platform = _OnDisk(folder.path);
    Inlet.restartForTest(platform);
    Inlet.init(
      baseUrl: '${env('URL')}/', publishableKey: env('PUBLISHABLE'), release: const InletRelease('1.0.0'),
      feedback: FeedbackOptions(databaseId: env('FEEDBACK')), runInTests: true, app: () {},
    );
    final InletCore core = Inlet.coreForTest;
    expect(await core.health.lists('analytics'), isTrue);
    expect(Directory('${folder.path}/inlet-debug').listSync().map((file) => file.path.split('/').last), [startsWith('run-')]);
    await Inlet.close();
    expect(Directory('${folder.path}/inlet-debug').listSync(), isEmpty);
  });
}

final class _OnDisk implements InletPlatform {
  _OnDisk(this._folder);
  final String _folder;
  final _real = IoPlatform();

  @override
  Future<StoreBackend?> openStore(String folder) async => FileBackend('$_folder/$folder');
  @override
  Future<HttpAnswer> send(HttpAsk ask) => _real.send(ask);
  @override
  Future<HttpAnswer>? sendAndLeave(HttpAsk ask) => null;
  @override
  OsFacts get os => _real.os;
  @override
  String get architecture => _real.architecture;
  @override
  bool get isUnderTest => _real.isUnderTest;
  @override
  BuildMode get mode => _real.mode;
  @override
  bool get isMainIsolate => true;
  @override
  int get process => _real.process;
  @override
  void Function() listenToPage(void Function(PageError) hear) => () {};
  @override
  void Function()? listenToVisibility({required void Function() hidden, required void Function() shown, required void Function() left}) => null;
  @override
  PageChannel? openChannel(String name, void Function(String text) hear) => null;
  @override
  Future<bool> mayUseNetwork() => _real.mayUseNetwork();
}
