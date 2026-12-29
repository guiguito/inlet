import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/platform_io.dart';

/// Beside a real Inlet: packages/godot/tools/with-server.mjs gives the addresses.
String env(String name) => Platform.environment['INLET_TEST_$name'] ?? (throw StateError('INLET_TEST_$name is not there: run it with with-server.mjs'));

/// What the team does, with the secret key.
Future<Map<String, Object?>> team(String method, String path, [Map<String, Object?>? body]) async {
  final client = HttpClient();
  try {
    final request = await client.openUrl(method, Uri.parse('${env('URL')}$path'));
    request.headers.set('authorization', 'Bearer ${env('SECRET')}');
    if (body != null) {
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode(body));
    }
    final response = await request.close();
    final text = await utf8.decodeStream(response);
    expect(response.statusCode, inInclusiveRange(200, 299), reason: '$method $path: $text');
    return text.isEmpty ? const {} : jsonDecode(text) as Map<String, Object?>;
  } finally {
    client.close();
  }
}

/// A run of an application on the real platform, with a folder of its own.
OnDisk start(Directory folder, {CrashOptions? crash, AnalyticsOptions? analytics, ConfigOptions? config, FeedbackOptions? feedback, SupportOptions? support, String? userId, String version = '1.0.0'}) {
  final platform = OnDisk(folder.path);
  Inlet.restartForTest(platform);
  Inlet.init(
    baseUrl: env('URL'), publishableKey: env('PUBLISHABLE'), release: InletRelease(version),
    crash: crash, analytics: analytics, config: config, feedback: feedback, support: support, userId: userId, runInTests: true, app: () {},
  );
  return platform;
}

/// The real client, and a folder given here: a test has no `path_provider`.
final class OnDisk implements InletPlatform {
  OnDisk(this._folder);
  final String _folder;
  final _real = IoPlatform();

  /// Whose answer is lost on its way back, the server having heard it.
  bool Function(HttpAsk ask)? loses;

  @override
  Future<StoreBackend?> openStore(String folder) async => FileBackend('$_folder/$folder');
  @override
  Future<HttpAnswer> send(HttpAsk ask) async {
    final answer = await _real.send(ask);
    return loses?.call(ask) ?? false ? HttpAnswer.none(HttpFailure.network) : answer;
  }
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

/// A folder for one test, and Flutter's binding without the client of its own that stands in the way of every request.
Directory testFolder() {
  TestWidgetsFlutterBinding.ensureInitialized();
  HttpOverrides.global = null;
  final folder = Directory.systemTemp.createTempSync('inlet-contract');
  addTearDown(() => folder.deleteSync(recursive: true));
  return folder;
}
