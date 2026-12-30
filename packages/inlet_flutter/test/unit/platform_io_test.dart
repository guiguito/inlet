import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/context.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/platform_io.dart';

void main() {
  late HttpServer server;
  late IoPlatform platform;
  final asked = <HttpRequest>[];
  FutureOr<void> Function(HttpRequest) answer = (_) {};
  setUp(() async {
    asked.clear();
    platform = IoPlatform();
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      asked.add(request);
      await answer(request);
    });
  });
  tearDown(() async {
    await server.close(force: true);
  });
  Uri at(String path) => Uri.parse('http://127.0.0.1:${server.port}$path');
  Future<void> say(HttpRequest request, int status, [String body = '']) async {
    request.response.statusCode = status;
    request.response.write(body);
    await request.response.close();
  }

  test('a body in parts arrives whole, with its progress', () async {
    var got = 0;
    answer = (request) async {
      await for (final chunk in request) {
        got += chunk.length;
      }
      request.response.headers.set('retry-after', '7');
      await say(request, 201, '{}');
    };
    final progress = <double>[];
    final parts = [utf8.encode('head'), Uint8List(1000000), utf8.encode('tail')];
    final result = await platform.send(HttpAsk('POST', at('/x'), headers: {'X': 'y'}, body: parts, onProgress: progress.add));
    expect(result.status, 201);
    expect(result.headers['retry-after'], '7');
    expect(got, 1000008);
    expect(progress.length, greaterThan(10));
    expect(progress, orderedEquals([...progress]..sort()));
    expect(progress.last, 1);
    expect(asked.single.headers.value('user-agent'), '$sdkName/$sdkVersion');
    expect(asked.single.headers.contentLength, 1000008);
  });

  test('a redirect is refused and named, for an upload too, and the second address hears nothing', () async {
    for (final status in [301, 302, 303, 307, 308]) {
      for (final body in [<Uint8List>[], [Uint8List(200000)]]) {
        asked.clear();
        answer = (request) async {
          await request.drain<void>();
          request.response.headers.set('location', '/elsewhere');
          await say(request, status);
        };
        final result = await platform.send(HttpAsk(body.isEmpty ? 'GET' : 'POST', at('/x'), body: body));
        expect(result.failure, HttpFailure.redirect);
        expect(asked.map((request) => request.uri.path), ['/x']);
      }
    }
  });

  test('a time limit holds before an answer and in the middle of one', () async {
    answer = (_) {};
    expect((await platform.send(HttpAsk('GET', at('/x'), timeout: const Duration(milliseconds: 100)))).failure, HttpFailure.timeout);
    answer = (request) async {
      request.response.write('a');
      await request.response.flush();
    };
    expect((await platform.send(HttpAsk('GET', at('/x'), timeout: const Duration(milliseconds: 100)))).failure, HttpFailure.timeout);
  });

  test('a lost connection, a wrong header and a name that is nobody’s are network, and nothing is thrown', () async {
    answer = (request) async => (await request.response.detachSocket(writeHeaders: false)).destroy();
    expect((await platform.send(HttpAsk('GET', at('/x')))).failure, HttpFailure.network);
    expect((await platform.send(HttpAsk('GET', at('/x'), headers: {'a b': 'c'}))).failure, HttpFailure.network);
    expect((await platform.send(HttpAsk('GET', Uri.parse('http://127.0.0.1:1/x')))).failure, HttpFailure.network);
    answer = (_) {};
    final ask = HttpAsk('GET', at('/x'));
    final waiting = platform.send(ask);
    final other = platform.send(HttpAsk('GET', at('/y')));
    await Future<void>.delayed(const Duration(milliseconds: 50));
    ask.cancel?.call();
    expect((await waiting).failure, HttpFailure.network);
    expect(ask.cancel, isNull);
    await say(asked.singleWhere((request) => request.uri.path == '/y'), 200);
    expect((await other).status, 200, reason: 'another client of the same process goes on');
  });

  test('an application’s HttpOverrides hold, also those it sets later', () async {
    answer = (request) => say(request, 200);
    expect((await platform.send(HttpAsk('GET', at('/x')))).status, 200);
    final overrides = _Overrides();
    await HttpOverrides.runWithHttpOverrides(() => platform.send(HttpAsk('GET', at('/x'))), overrides);
    expect(overrides.made, 1);
  });

  test('an application’s HttpOverrides that throw are no answer, and the next request goes when they do not', () async {
    answer = (request) => say(request, 200);
    expect((await platform.send(HttpAsk('GET', at('/x')))).status, 200);
    for (final isLate in [false, true]) {
      final overrides = _Broken(isLate: isLate);
      Future<HttpAnswer> send() => HttpOverrides.runWithHttpOverrides(() => platform.send(HttpAsk('GET', at('/x'))), overrides);
      expect((await send()).failure, HttpFailure.network);
      expect((await send()).failure, HttpFailure.network, reason: 'never by the client from before');
      overrides.isReady = true;
      expect((await send()).status, 200);
    }
  });

  test('a redirect and a body that never ends leave no connection open', () async {
    for (final status in ['302 Found\r\nLocation: /y', '200 OK']) {
      final raw = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      final closed = Completer<void>();
      raw.listen((socket) {
        // The rest never comes.
        socket.write('HTTP/1.1 $status\r\nContent-Length: 10\r\n\r\na');
        socket.listen((_) {}, onDone: () {
          socket.destroy();
          closed.complete();
        }, onError: (Object _) {});
      });
      final result = await platform.send(HttpAsk('GET', Uri.parse('http://127.0.0.1:${raw.port}/x'), timeout: const Duration(milliseconds: 200)));
      expect(result.failure, status.startsWith('302') ? HttpFailure.redirect : HttpFailure.timeout);
      await expectLater(closed.future.timeout(const Duration(seconds: 3)), completes, reason: status);
      await raw.close();
    }
  });

  test('a permission that is missing is told from a network that is', () async {
    expect(await platform.mayUseNetwork(), isTrue);
    expect([1, 13, 61, 111, null].map(IoPlatform.isForbidden), [true, true, false, false, false]);
  });

  test('what this machine says of itself', () {
    expect(platform.os.platform, Platform.operatingSystem);
    expect(platform.os.version, anyOf(isNull, matches(r'^\d+(\.\d+)*$')));
    expect(platform.architecture, anyOf('arm64', 'x64'));
    expect(platform.isUnderTest, isTrue);
    expect(platform.isMainIsolate, isTrue);
    expect(platform.process, pid);
    expect(localeTag, anyOf(isNull, matches(r'^[a-z]{2,8}(-[A-Za-z0-9]+)*$')));
  });
}

final class _Broken extends HttpOverrides {
  _Broken({required this.isLate});

  /// Its client is made, and refuses a setter.
  final bool isLate;
  bool isReady = false;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    if (isReady) return super.createHttpClient(context);
    if (isLate) return _Refusing();
    throw StateError('the certificate is not loaded');
  }
}

final class _Refusing implements HttpClient {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}

final class _Overrides extends HttpOverrides {
  int made = 0;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    made += 1;
    return super.createHttpClient(context);
  }
}
