import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/client.dart';
import 'package:inlet_flutter/src/core/health.dart';
import 'package:inlet_flutter/src/core/late_notifier.dart';
import 'package:inlet_flutter/src/core/pacer.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/fake_platform.dart';

void main() {
  late FakePlatform platform;
  late FakeClock clock;
  late Client client;
  final said = <String>[];
  setUp(() {
    platform = FakePlatform();
    clock = FakeClock();
    said.clear();
    client = Client(platform, sayPlainly: said.add)..open('https://inlet.example/base', 'ipk_x');
  });

  test('a request has the key, the type and the proofs, and health has none', () async {
    platform.answer = (_) => jsonAnswer(200, {'a': 1});
    final answer = await client.send('POST', '/v1/x', headers: {'Inlet-Participant': 'a\r\nb: c'}, body: Body.json({'n': 3.0}));
    expect(answer.isOk, isTrue);
    expect(answer.body, {'a': 1});
    final ask = platform.asked.single;
    expect('${ask.url}', 'https://inlet.example/base/v1/x');
    expect(ask.headers, {'Authorization': 'Bearer ipk_x', 'Content-Type': 'application/json', 'Inlet-Participant': 'ab: c'});
    expect(utf8.decode(ask.body.single), '{"n":3}');
    await client.send('GET', Client.health);
    expect(platform.asked.last.headers, isEmpty);
  });

  test('Retry-After in seconds, and anything else as none', () async {
    for (final (text, seconds) in [('30', 30), ('-5', 0), ('soon', 0), ('99999999999', 86400), ('1e999', 0)]) {
      platform.answer = (_) => jsonAnswer(429, null, retryAfter: text);
      expect((await client.send('GET', '/x')).retryAfter, Duration(seconds: seconds));
    }
  });

  test('a body that is no JSON is its bytes, and a large one is read all the same', () async {
    platform.answer = (_) => HttpAnswer(200, headers: {'content-type': 'image/png'}, bytes: Uint8List.fromList([1, 2]));
    final picture = await client.send('GET', '/x');
    expect(picture.body, isNull);
    expect(picture.bytes, [1, 2]);
    platform.answer = (_) => jsonAnswer(200, {'a': 'x' * 100000});
    expect((await client.send('GET', '/x')).body, {'a': 'x' * 100000});
    platform.answer = (_) => HttpAnswer(502, headers: {'content-type': 'application/json'}, bytes: utf8.encode('<html>'));
    expect((await client.send('GET', '/x')).body, isNull);
  });

  test('a browser that says no more is asked once, without a header, whether it is a redirect', () async {
    platform.answer = (ask) => HttpAnswer.none(ask.headers.isEmpty ? HttpFailure.redirect : HttpFailure.unclear);
    for (var i = 0; i < 3; i += 1) {
      expect((await client.send('GET', '/x')).reason, 'network');
    }
    expect(platform.asked.where((ask) => ask.headers.isEmpty), hasLength(1));
    expect(said.single, contains('redirect'));
  });

  test('a redirect is named also when the first failure was for want of a network', () async {
    platform.answer = (_) => HttpAnswer.none(HttpFailure.unclear);
    await client.send('GET', '/x');
    platform.answer = (ask) => HttpAnswer.none(ask.headers.isEmpty ? HttpFailure.redirect : HttpFailure.unclear);
    await client.send('GET', '/x');
    expect(said.single, contains('redirect'));
  });

  test('once health has answered it is not asked again whether it redirects', () async {
    platform.answer = (ask) => ask.headers.isEmpty ? jsonAnswer(200, {}) : HttpAnswer.none(HttpFailure.unclear);
    await client.send('GET', '/x');
    await client.send('GET', '/x');
    expect(platform.asked.where((ask) => ask.headers.isEmpty), hasLength(1));
  });

  test('closed, it answers at once, also to what is on its way', () async {
    final answer = Completer<HttpAnswer>();
    platform.answer = (_) => answer.future;
    final waiting = client.send('GET', '/x');
    client.close();
    answer.complete(jsonAnswer(200, {}));
    expect((await waiting).status, 0);
    expect((await client.send('GET', '/x')).reason, 'network');
    expect(client.sendAndLeave('/x', Body.json({})), isNull);
  });

  test('a key and a database that are refused are said, each once, and nothing else is', () async {
    for (final (status, code) in [(401, 'unauthenticated'), (404, 'config_database_not_found'), (403, 'config_database_inaccessible'), (401, 'invalid_user_token'), (404, 'form_not_published'), (500, 'x')]) {
      platform.answer = (_) => jsonAnswer(status, {'error': {'code': code}});
      await client.send('POST', '/v1/config-databases/cfg_1/fetch');
    }
    expect(said, [contains('publishableKey'), contains('cfg_1'), contains('cfg_1')]);
    expect(said.join(), isNot(contains('ipk_x')));
  });

  test('a refusal that is not Inlet’s is no answer: a proxy, or a server that starts', () async {
    for (final (status, body) in [(404, '404 page not found'), (403, '<html>'), (407, ''), (400, '{"message":"no"}'), (401, '{"error":"no"}'), (404, '{"error":{"message":"no"}}')]) {
      for (final type in ['text/plain', 'application/json']) {
        platform.answer = (_) => HttpAnswer(status, headers: {'content-type': type}, bytes: utf8.encode(body));
        final answer = await client.send('POST', '/x');
        expect((answer.status, answer.reason), (0, 'network'), reason: '$status $body');
      }
    }
    expect(said.toSet().single, 'https://inlet.example/base answered 404, but not as an Inlet does. Give the address without /v1 or a path.');
    for (final status in [413, 429, 500, 503]) {
      platform.answer = (_) => HttpAnswer(status, headers: const {'retry-after': '7'});
      final answer = await client.send('POST', '/x');
      expect((answer.status, answer.retryAfter.inSeconds), (status, 7));
    }
    platform.answer = (_) => jsonAnswer(404, {'error': {'code': 'form_not_published'}});
    expect((await client.send('POST', '/x')).status, 404);
  });

  test('an address that answers something else than an Inlet is named, and one that starts, or is Inlet’s, is not', () async {
    for (final (answer, isNamed) in [
      (HttpAnswer(200, headers: const {'content-type': 'text/html'}, bytes: utf8.encode('<html>')), true),
      (jsonAnswer(200, {'status': 'ok'}), true),
      (jsonAnswer(404, {'error': {'code': 'not_found'}}), true),
      (HttpAnswer(502), false),
      (HttpAnswer(429), false),
      (jsonAnswer(200, {'capabilities': ['config']}), false),
    ]) {
      said.clear();
      client = Client(platform, sayPlainly: said.add)..open('https://inlet.example', 'ipk_x');
      platform.answer = (_) => answer;
      await client.send('GET', Client.health);
      await client.send('GET', Client.health);
      expect(said.toSet(), isNamed ? {'https://inlet.example answered ${answer.status}, but not as an Inlet does. Give the address without /v1 or a path.'} : isEmpty);
    }
  });

  test('an Inlet behind a proxy that refuses one request is not taken for another server', () async {
    platform.answer = (ask) => ask.url.path.endsWith('/health') ? jsonAnswer(200, {'capabilities': <String>[]}) : HttpAnswer(403);
    for (var i = 0; i < 4; i += 1) {
      expect((await client.send('POST', '/x')).reason, 'network');
    }
    expect(said, isEmpty);
    expect(platform.asked.where((ask) => ask.url.path.endsWith('/health')), hasLength(1));
  });

  test('what carries an installation ends at a forget, and nothing else does', () async {
    final answers = <String, Completer<HttpAnswer>>{};
    platform.answer = (ask) {
      final answer = answers[ask.url.path] = Completer();
      ask.cancel = () => answer.complete(HttpAnswer.none(HttpFailure.network));
      return answer.future;
    };
    final with_ = client.send('POST', '/with', body: Body.json({'reports': [{'installationId': 'x'}]}));
    final without = client.send('POST', '/without', body: Body.json({'text': 'installation'}));
    final picture = client.send('POST', '/picture', body: Body.form({}, name: 'f', filename: 'f', mediaType: 'image/png', bytes: utf8.encode('"installationId"')));
    client.endWhatCarriesAnInstallation();
    expect((await with_).reason, 'network');
    for (final path in ['/base/without', '/base/picture']) {
      expect(answers[path]!.isCompleted, isFalse);
      answers[path]!.complete(jsonAnswer(200, {}));
    }
    expect([(await without).status, (await picture).status], [200, 200]);
  });

  test('a form of fields and a file', () {
    final body = Body.form({'a"\r\n': '1'}, name: 'file', filename: 'é".png', mediaType: 'image/png', bytes: Uint8List.fromList([1, 2, 3]));
    final text = utf8.decode(body.parts.first);
    final boundary = body.type.split('boundary=').last;
    expect(text, startsWith('--$boundary\r\nContent-Disposition: form-data; name="a%22%0D%0A"\r\n\r\n1\r\n--$boundary\r\n'));
    expect(text, endsWith('name="file"; filename="é%22.png"\r\nContent-Type: image/png\r\n\r\n'));
    expect(body.parts[1], [1, 2, 3]);
    expect(body.length, body.parts.fold(0, (sum, part) => sum + part.length));
  });

  test('health is asked once for all, again after ten minutes for what is not listed, and at once when a person does something', () async {
    final health = Health(clock, client, say: said.add);
    platform.answer = (_) => HttpAnswer.none(HttpFailure.network);
    expect(await Future.wait([health.lists('config'), health.lists('support')]), [false, false]);
    expect(await health.lists('config'), isFalse);
    expect(platform.asked, hasLength(1));
    expect(health.isKnown, isFalse);
    health.hurry();
    platform.answer = (_) => jsonAnswer(200, {'capabilities': ['config', 3]});
    expect(await health.lists('config'), isTrue);
    expect(await health.lists('support'), isFalse);
    expect(await health.lists('support'), isFalse);
    health.hurry();
    expect(await health.lists('support'), isFalse);
    expect(platform.asked, hasLength(2));
    expect(said, hasLength(1));
    await clock.pass(const Duration(minutes: 10));
    platform.answer = (_) => jsonAnswer(200, {'capabilities': ['support']});
    expect(await health.lists('support'), isTrue);
  });

  test('what the server asked to wait before health is asked again, nothing shortens', () async {
    final health = Health(clock, client, say: said.add);
    platform.answer = (_) => jsonAnswer(503, null, retryAfter: '30');
    await health.lists('config');
    health.hurry();
    await health.lists('config');
    expect(platform.asked, hasLength(1));
    expect(health.left, greaterThanOrEqualTo(const Duration(seconds: 30)));
  });

  test('waits double up to five minutes, a pause is what the server says, and no clock set back holds them', () async {
    final pacer = Pacer(clock);
    for (final most in [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
      pacer.failed();
      expect(pacer.left.inMilliseconds, inInclusiveRange(most * 500, most * 1000));
    }
    clock.wall -= const Duration(days: 9).inMilliseconds;
    await clock.pass(const Duration(minutes: 5));
    expect(pacer.isOpen, isTrue);
    pacer.paused(Duration.zero);
    expect(pacer.left.inSeconds, inInclusiveRange(60, 66));
    pacer.answered();
    expect(pacer.isOpen, isTrue);
  });

  test('listeners are told after the call that changed the value, never inside it', () async {
    final listening = <bool>[];
    final notifier = LateNotifier(0, onListened: listening.add);
    final seen = <int>[];
    void listener() {
      seen.add(notifier.value);
      if (notifier.value == 2) notifier.value = 3;
    }

    notifier.addListener(listener);
    notifier
      ..value = 1
      ..value = 2;
    expect(notifier.value, 2);
    expect(seen, isEmpty);
    await settle();
    expect(seen, [2, 3]);
    notifier.value = 3;
    await settle();
    expect(seen, hasLength(2));
    notifier.value = 4;
    notifier.close();
    await settle();
    expect(seen, hasLength(2), reason: 'never after it was closed');
    notifier.removeListener(listener);
    expect(listening, [true]);
    expect('$notifier', 'LateNotifier<int>');
  });
}
