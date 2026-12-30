import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/harness.dart' show Harness;
import '../support/support_server.dart';
import '../support/app.dart';

final png = Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 1, 2, 3]);
const plain = SupportOptions(databaseId: 'sup_one');
const second = Duration(seconds: 1);

/// What the SDK said and what went wrong, of the whole test: a tear-down looks for proofs and words in it.
final said = <String>[];

(App, SupportServer) process({FakeDevice? device, FakeClock? clock, String platform = 'linux', SupportServer? beside}) {
  final app = App(device: device, clock: clock, platform: platform);
  final server = SupportServer(app);
  if (beside != null) {
    // The same Inlet, asked by another process.
    app.platform.answer = beside.serve;
  }
  final messages = Inlet.debugMessages.listen((message) => said.add('$message ${message.error}'));
  addTearDown(messages.cancel);
  return (app, beside ?? server);
}

Future<(App, SupportServer)> started({SupportOptions options = plain, FakeDevice? device, FakeClock? clock, String? userId, String platform = 'linux', SupportServer? beside}) async {
  final (app, server) = process(device: device, clock: clock, platform: platform, beside: beside);
  app.support(options, userId: userId);
  hear();
  await settle();
  return (app, server);
}

final reasons = <String>[];
void hear() {
  final errors = Inlet.support.errors.listen((error) {
    reasons.add(error.reason.code);
    said.add('$error');
  });
  addTearDown(errors.cancel);
}

SupportSnapshot get list => Inlet.support.snapshot.value;
List<String> shown(Conversation one) => [for (final entry in one.snapshot.value.entries) '${entry.status.code} ${entry.text}'];
void nothing() {}
Iterable<String> waiting(FakeDevice device) => device.values.keys.where((key) => key.startsWith('message-'));

void main() {
  App.binding();
  setUp(() {
    said.clear();
    reasons.clear();
    Harness.show();
  });
  tearDown(() async {
    await settle();
    expect(said.join('\n'), isNot(matches('isp_|iut_|ipk_|Hello|private')));
  });

  group('writing', () {
    test('a message is shown at once, sent once and in its order', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello\nthere', subject: null);
      one.send('and this');
      expect(shown(one), ['sending Hello\nthere', 'sending and this']);
      expect([list.conversations.single.number, list.conversations.single.subject], [0, 'Hello']);
      final own = list.conversations.single.id;
      await app.clock.pass(second);
      expect(shown(one), ['sent Hello\nthere', 'sent and this']);
      expect(server.texts, ['Hello\nthere', 'and this']);
      expect(server.asked.first.headers.containsKey('Inlet-Participant'), isFalse);
      expect(server.asked[1].headers['Inlet-Participant'], server.secrets.single);
      expect(list.conversations.single.number, 1);
      expect(identical(Inlet.support.conversation(own), one), isTrue, reason: 'its first ID goes on leading to it');
      expect(waiting(app.device), isEmpty);
      final body = server.stored.first.body;
      expect(body.keys.toSet(), {'messageId', 'text', 'context', 'sessionId'});
      expect(body['context'], containsPair('sdk', {'name': 'inlet_flutter', 'version': '0.1.0'}));
      expect(reasons, isEmpty);
    });

    test('also after a kill, before or after the server had it, and pictures that were lost are said', () async {
      final (app, server) = await started();
      server.losesAnswers = 1;
      final one = Inlet.support.openConversation(text: 'Hello');
      one.send('second');
      await settle();
      expect(server.texts, ['Hello']);
      one
        ..addImage(png)
        ..send('with a picture');
      app.kill();
      final (again, _) = await started(device: app.device, clock: app.clock, beside: server);
      await again.clock.pass(const Duration(minutes: 4));
      expect(server.texts, ['Hello', 'second']);
      expect(server.conversations, hasLength(1));
      final found = Inlet.support.conversation(list.conversations.first.id);
      expect(shown(found), ['sent Hello', 'sent second', 'failed with a picture']);
      final lost = found.snapshot.value.entries.last as PendingEntry;
      expect(lost.reason, SupportErrorReason.imagesLost);
      found.discard(lost.messageId);
      expect(shown(found), hasLength(2));
      expect(waiting(app.device), isEmpty);
    });

    test('what was written before the folder and the version are known waits, on the device too, and takes the version', () async {
      final (app, server) = process();
      final version = Completer<InletRelease>();
      app.support(SupportOptions(databaseId: 'sup_one', beforeSend: (message) => message..['text'] = '${message['text']} ${((message['context']! as Map<String, Object?>)['app']! as Map<String, Object?>)['version']}'), readRelease: () => version.future);
      final one = Inlet.support.openConversation(text: 'Hello');
      expect(shown(one), ['sending Hello']);
      await settle();
      expect(server.asked, isEmpty);
      expect(waiting(app.device), hasLength(1));
      app.kill();
      final (_, _) = await started(device: app.device, clock: app.clock, options: SupportOptions(databaseId: 'sup_one', beforeSend: (message) => message..['text'] = '${message['text']} filtered'), beside: server);
      await app.clock.pass(const Duration(minutes: 4));
      expect(server.texts, ['Hello filtered']);
    });

    test('beforeSend changes, drops, and lets nothing leave when it throws; the bounds hold after it', () async {
      var how = 0;
      final (app, server) = await started(options: SupportOptions(databaseId: 'sup_one', beforeSend: (message) {
        how += 1;
        return switch (how) { 1 => null, 2 => throw StateError('mine'), 3 => {...message, 'text': 'x' * 10001}, _ => {...message, 'text': 'changed', 'other': 1, 'email': 'ana@', 'subject': 's' * 300} };
      }));
      for (var i = 0; i < 4; i += 1) {
        Inlet.support.openConversation(text: 'message $i');
      }
      await app.clock.pass(second);
      expect(server.texts, ['changed']);
      expect(server.stored.single.body.keys, isNot(contains('email')));
      expect('${server.stored.single.body['subject']}', hasLength(200));
      expect(reasons, ['refused', 'refused']);
      expect(list.conversations, hasLength(3));
    });

    test('what the server would refuse is said at once: no text, too long, a twenty-first, six pictures, what is no picture', () async {
      final (_, server) = await started();
      server.isOff = true;
      final one = Inlet.support.openConversation(text: ' \n');
      one.send('x' * 10001);
      expect(one.snapshot.value.entries.map((entry) => entry.status), everyElement(EntryStatus.failed));
      for (var i = 0; i < 20; i += 1) {
        one.send('$i');
      }
      expect(one.snapshot.value.entries.where((entry) => entry.status == EntryStatus.sending), hasLength(20));
      one.send('too many');
      expect(shown(one).where((entry) => entry.startsWith('failed')), hasLength(3));
      final other = Inlet.support.openConversation(text: 'six', images: [for (var i = 0; i < 6; i += 1) png]);
      expect(shown(other), ['failed six']);
      final third = Inlet.support.openConversation(text: 'none', images: [Uint8List(3)]);
      expect(shown(third), ['failed none']);
      expect(one.addImage('no picture'), isNotEmpty);
      expect(one.snapshot.value.images.single.state, SupportImageState.failed);
    });

    test('attributes go with a message when they changed, are bounded, and go back as the person leaves', () async {
      final (app, server) = await started(options: const SupportOptions(databaseId: 'sup_one', attributes: {'plan': 'pro'}));
      Inlet.support.setAttributes({'level': 3, 'bad key': 1, 'long': 'x' * 257});
      final one = Inlet.support.openConversation(text: 'a');
      await app.clock.pass(second);
      one.send('b');
      await app.clock.pass(second);
      Inlet.support.setAttributes({'level': null});
      one.send('c');
      await app.clock.pass(second);
      expect([for (final each in server.stored) each.body['attributes']], [{'plan': 'pro', 'level': 3}, null, {'plan': 'pro'}]);
    });

    test('a 5xx, a page of somebody else’s network and no network keep it; a 429 waits as asked; a person who writes hurries', () async {
      final (app, server) = await started();
      server.next['/conversations'] = HttpAnswer(200, headers: const {'content-type': 'text/html'}, bytes: utf8.encode('<html>'));
      final one = Inlet.support.openConversation(text: 'Hello');
      await settle();
      expect(shown(one), ['sending Hello']);
      server.next['/conversations'] = jsonAnswer(403, {'message': 'a proxy'});
      await app.clock.pass(second);
      expect(shown(one), ['sending Hello']);
      server.next['/conversations'] = jsonAnswer(429, {'error': {'code': 'rate_limit_exceeded'}}, retryAfter: '30');
      await app.clock.pass(const Duration(seconds: 3));
      expect(reasons.last, 'rate-limited');
      final before = server.asked.length;
      one.send('hurry');
      await app.clock.pass(const Duration(seconds: 20));
      expect(server.asked.length, before);
      await app.clock.pass(const Duration(seconds: 15));
      expect(server.texts, ['Hello', 'hurry']);
    });

    test('a server that answers another thing never brings it down', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      for (final body in [
        <Object?>[], 'text', 3, {'conversation': 1}, {'conversation': {'id': 'cnv_1', 'state': 'open'}, 'entry': {'id': 1}},
        {'conversation': {'id': '../x', 'state': 'open'}, 'entry': {'id': 'e', 'position': 1}}, {'error': {'code': 'isp_secret'}},
      ]) {
        server.always = jsonAnswer(201, body);
        await app.clock.pass(const Duration(minutes: 6));
        expect(shown(one), ['sending Hello']);
      }
      server.always = null;
      await app.clock.pass(const Duration(minutes: 6));
      expect(shown(one), ['sent Hello']);
      one.snapshot.addListener(nothing);
      for (final body in [
        {'cursor': 'x', 'conversation': {'id': 'cnv_9', 'state': 'odd', 'unread': -4, 'rating': 7, 'lastEntry': 'x'}, 'entries': [{'id': 'e', 'position': 'first'}]},
        {'cursor': 4, 'polls': {'shownSeconds': 'often'}}, {'notModified': 'yes'}, <Object?>[1],
      ]) {
        server.always = jsonAnswer(200, body);
        await app.clock.pass(const Duration(minutes: 6));
      }
      server.always = null;
      await app.clock.pass(const Duration(minutes: 6));
      expect(shown(one), ['sent Hello']);
      expect(one.snapshot.value.status, SupportStatus.ready);
    });

    test('a blocked person is told so, and reads what they have; a closed conversation goes on in another', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'first');
      await app.clock.pass(second);
      server.conversations.single.isClosed = true;
      one.send('later');
      await app.clock.pass(second);
      expect(server.conversations, hasLength(2));
      expect(shown(one), ['sent later']);
      expect(list.conversations.map((each) => each.subject), ['later', 'first']);
      server.blocked.add(server.conversations.first.owner);
      one.send('Hello?');
      await app.clock.pass(second);
      expect((one.snapshot.value.entries.last as PendingEntry).reason, SupportErrorReason.blocked);
      expect(list.canWrite, isFalse);
    });

    test('what waited for seven days is dropped, and a clock that was ahead costs nothing', () async {
      final (app, server) = await started();
      server.isOff = true;
      Inlet.support.openConversation(text: 'old');
      await settle();
      app.kill();
      app.clock.wall += const Duration(days: 6).inMilliseconds;
      final (again, _) = await started(device: app.device, clock: app.clock, beside: server);
      Inlet.support.openConversation(text: 'new');
      await settle();
      again.kill();
      app.clock.wall += const Duration(days: 2).inMilliseconds;
      final (third, _) = await started(device: app.device, clock: app.clock, beside: server);
      await app.clock.pass(const Duration(minutes: 5));
      expect(waiting(app.device), hasLength(1));
      Inlet.support.openConversation(text: 'ahead');
      await settle();
      third.kill();
      app.clock.wall -= const Duration(days: 30).inMilliseconds;
      server.isOff = false;
      await started(device: app.device, clock: app.clock, beside: server);
      await app.clock.pass(const Duration(minutes: 5));
      expect(server.texts, ['new', 'ahead']);
      expect(waiting(app.device), isEmpty);
    });

    test('a device that refuses to store keeps it in memory, and one without a folder too', () async {
      final (app, server) = process();
      app.device.isRefusing = true;
      server.isOff = true;
      app.support(plain);
      Inlet.support.openConversation(text: 'Hello');
      await settle();
      server.isOff = false;
      await app.clock.pass(const Duration(minutes: 1));
      expect(server.texts, ['Hello']);
      Inlet.support.snapshot.addListener(nothing);
      await app.clock.pass(second);
      expect(list.conversations.single.number, 1);
    });
  });

  group('who is there', () {
    test('nothing is sent as nobody while a token is due, and a token for somebody else is not used', () async {
      late SupportServer server;
      var how = 'throws';
      Future<String?> token() async => how == 'throws' ? throw StateError('no backend') : server.token(how);
      final (app, made) = await started(options: SupportOptions(databaseId: 'sup_one', getUserToken: token), userId: 'ana');
      server = made;
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(const Duration(minutes: 1));
      expect([server.asked.length, one.snapshot.value.status, reasons.toSet()], [0, SupportStatus.waitingForToken, {'token-unavailable'}]);
      how = 'bob';
      await app.clock.pass(const Duration(minutes: 10));
      expect(server.asked, isEmpty);
      how = 'ana';
      one.send('again');
      await app.clock.pass(second);
      expect(server.texts, ['Hello', 'again']);
      expect(server.conversations.single.owner, 'u:ana');
      expect(server.asked.every((each) => !each.headers.containsKey('Inlet-Participant')), isTrue);
    });

    test('null is nobody, who writes as the device; a token is asked for before its end, and once more when refused', () async {
      late SupportServer server;
      String? user;
      var asks = 0;
      Future<String?> token() async {
        asks += 1;
        final of = user;
        return of == null ? null : server.token(of);
      }
      final (app, made) = await started(options: SupportOptions(databaseId: 'sup_one', getUserToken: token), userId: 'ana');
      server = made;
      Inlet.support.openConversation(text: 'as the device');
      await app.clock.pass(second);
      expect(server.conversations.single.owner, startsWith('dev'));
      expect(asks, 1);
      user = 'ana';
      await app.clock.pass(const Duration(minutes: 2));
      final one = Inlet.support.conversation(list.conversations.single.id)..send('as Ana');
      await app.clock.pass(second);
      expect([server.conversations.single.owner, asks], ['u:ana', 2]);
      expect(app.device.values.keys.where((key) => key.startsWith('support-participant')), isEmpty);
      await app.clock.pass(const Duration(minutes: 59, seconds: 30));
      one.send('later');
      await app.clock.pass(second);
      expect(asks, 3);
      server.signature = 2;
      one.send('with another key');
      await app.clock.pass(second);
      expect([asks, server.texts.length, reasons], [4, 4, <String>[]]);
    });

    test('a change of person drops the snapshot in the call, and keeps their messages unseen until they return', () async {
      late SupportServer server;
      Future<String?> token() async => server.token(Inlet.coreForTest.identity.userId!);
      final (app, made) = await started(options: SupportOptions(databaseId: 'sup_one', getUserToken: token), userId: 'ana');
      server = made;
      Inlet.support.snapshot.addListener(nothing);
      final one = Inlet.support.openConversation(text: 'private');
      one.snapshot.addListener(nothing);
      await app.clock.pass(second);
      server.reply(server.conversations.single.id, 'private too');
      await app.clock.pass(const Duration(minutes: 2));
      expect([list.unread, shown(one).length], [1, 2]);
      server.isOff = true;
      one
        ..addImage(png)
        ..send('private and waiting')
        ..addImage(png);
      Inlet.setUserId('bob');
      expect([list.conversations, list.unread, shown(one), one.snapshot.value.images], [<Object>[], 0, <Object>[], <Object>[]]);
      one.send('Hello from the wrong person');
      expect(one.snapshot.value.entries, isEmpty);
      server.isOff = false;
      await app.clock.pass(const Duration(minutes: 2));
      expect(server.texts, ['private', 'private too']);
      expect(list.conversations, isEmpty);
      Inlet.support.openConversation(text: 'of Bob');
      await app.clock.pass(second);
      Inlet.setUserId('ana');
      expect(list.conversations, isEmpty);
      await app.clock.pass(const Duration(minutes: 2));
      expect(server.conversations.map((each) => each.owner), ['u:ana', 'u:bob']);
      expect(shown(one), ['sent private', 'sent private too', 'failed private and waiting'], reason: 'its picture is gone');
    });

    test('a slow token, and an answer that comes late, are of the person who left', () async {
      late SupportServer server;
      final asked = <Completer<String?>>[];
      Future<String?> token() {
        asked.add(Completer());
        return asked.last.future;
      }
      final (app, made) = await started(options: SupportOptions(databaseId: 'sup_one', getUserToken: token), userId: 'ana');
      server = made;
      Inlet.support.snapshot.addListener(nothing);
      Inlet.support.openConversation(text: 'private');
      await settle();
      Inlet.setUserId('bob');
      asked.first.complete(server.token('ana'));
      await settle();
      expect(server.asked, isEmpty);
      asked.last.complete(server.token('bob'));
      final answer = Completer<void>();
      server.travel = (one) => one.method == 'GET' ? answer.future : Future.value();
      await app.clock.pass(second);
      expect(server.reads, 1);
      Inlet.setUserId(null);
      server.travel = null;
      answer.complete();
      await app.clock.pass(const Duration(minutes: 2));
      expect(server.reads, 1);
      expect([list.conversations, list.status], [<Object>[], SupportStatus.idle]);
      expect(server.texts, isEmpty);
    });

    test('an opening that is on its way as somebody signs in, out, or forgets keeps its conversation one', () async {
      for (final what in ['in', 'out', 'forget']) {
        late SupportServer server;
        Future<String?> token() async => server.token(Inlet.coreForTest.identity.userId!);
        final (app, made) = await started(options: SupportOptions(databaseId: 'sup_one', getUserToken: what == 'in' ? token : null), userId: what == 'out' ? 'ana' : null);
        server = made;
        final answer = Completer<void>();
        server.travel = (one) => answer.future;
        final one = Inlet.support.openConversation(text: 'Hello');
        await settle();
        expect(server.texts, ['Hello'], reason: what);
        if (what == 'in') Inlet.setUserId('ana');
        if (what == 'out') Inlet.setUserId(null);
        if (what == 'forget') unawaited(Inlet.support.forget());
        if (what != 'forget') one.send('second');
        answer.complete();
        server.travel = null;
        await app.clock.pass(const Duration(seconds: 5));
        if (what == 'in') {
          expect([server.conversations.length, server.conversations.first.owner, shown(one)], [1, 'u:ana', ['sent Hello', 'sent second']], reason: '$reasons');
        } else {
          expect(shown(one), isEmpty);
          expect(app.device.values.keys.where((key) => key.startsWith('support-participant')), isEmpty);
        }
        if (what == 'out') {
          // Back again: the server knows the message, and gives a secret that reads it.
          Inlet.setUserId('ana');
          await app.clock.pass(const Duration(seconds: 5));
          expect([server.conversations.length, list.conversations.single.number], [1, 1]);
        }
        app.kill();
      }
    });

    test('the secret is bound to who signs in first, a sign-out ends it, and one of nobody survives a sign-out said again', () async {
      final (app, server) = await started();
      Inlet.support.snapshot.addListener(nothing);
      Inlet.support.openConversation(text: 'as nobody');
      await app.clock.pass(second);
      Inlet.setUserId(null);
      await app.clock.pass(const Duration(minutes: 2));
      expect(list.conversations, hasLength(1));
      Inlet.setUserId('ana');
      await app.clock.pass(second);
      expect(list.conversations, hasLength(1));
      Inlet.setUserId('bob');
      await app.clock.pass(const Duration(minutes: 2));
      expect(list.conversations, isEmpty);
      Inlet.setUserId('ana');
      await app.clock.pass(second);
      expect(list.conversations, hasLength(1));
      Inlet.reset();
      expect(app.device.everything, isNot(contains(server.secrets.single)));
      Inlet.setUserId('ana');
      await app.clock.pass(const Duration(minutes: 2));
      expect(list.conversations, isEmpty);
    });

    test('a sign-out before the store is open, after close, and before init, is kept', () async {
      for (final when in ['opening', 'closed', 'before']) {
        final (app, server) = await started(userId: 'ana');
        Inlet.support.openConversation(text: 'private');
        await app.clock.pass(second);
        expect(app.device.everything, contains(server.secrets.single));
        if (when == 'closed') {
          final closing = Inlet.close();
          await app.clock.pass(const Duration(seconds: 3));
          await closing;
          Inlet.setUserId(null);
        } else {
          app.kill();
          process(device: app.device, clock: app.clock, beside: server);
          if (when == 'before') Inlet.setUserId(null);
          Inlet.init(baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1'), support: plain, app: () {});
          if (when == 'opening') Inlet.setUserId(null);
          await settle();
        }
        expect(app.device.everything, isNot(contains(server.secrets.single)), reason: when);
      }
    });

    test('forget deletes the secret and what waits, also when the device refuses at first, and before it is open', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(second);
      server.isOff = true;
      one.send('private');
      await settle();
      app.device.keepsAll = true;
      unawaited(Inlet.support.forget());
      expect([list.conversations, shown(one)], [<Object>[], <Object>[]]);
      app.device.keepsAll = false;
      server.isOff = false;
      await app.clock.pass(const Duration(minutes: 2));
      expect(server.texts, ['Hello']);
      expect(app.device.everything, isNot(anyOf(contains(server.secrets.single), contains('private'))));
      // An earlier run left something, and the next forgets before it can read.
      server.isOff = true;
      Inlet.support.openConversation(text: 'private');
      await settle();
      app.kill();
      process(device: app.device, clock: app.clock, beside: server);
      final folder = Completer<void>();
      final next = App(device: app.device, clock: app.clock)..platform.folder = folder;
      next.platform.answer = server.serve;
      next.support(plain);
      final forgetting = Inlet.support.forget();
      Inlet.support.openConversation(text: 'afterwards');
      folder.complete();
      await settle();
      await forgetting;
      server.isOff = false;
      await app.clock.pass(const Duration(minutes: 5));
      expect(server.texts, ['Hello', 'afterwards']);
    });

    test('a secret that the server ended opens another conversation for what waits', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'first');
      await app.clock.pass(second);
      server.endSecrets();
      one.send('second');
      await app.clock.pass(second);
      expect(shown(one), ['sent second']);
      expect([server.conversations.length, reasons], [2, ['refused']]);
    });

    test('where tokens are required, a device waits, and says so', () async {
      final (app, server) = process();
      server.requiresTokens = true;
      app.support(plain);
      hear();
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(second);
      expect((one.snapshot.value.entries.single as PendingEntry).reason, SupportErrorReason.tokenUnavailable);
    });
  });

  test('a process killed as it made the device holds back the next for no longer than a request', () async {
    final (app, server) = await started();
    final never = Completer<void>();
    server.travel = (_) => never.future;
    Inlet.support.openConversation(text: 'Hello');
    await settle();
    expect(app.device.values.keys.where((key) => key.startsWith('support-lock')), hasLength(1));
    app.kill();
    server.travel = null;
    await started(device: app.device, clock: app.clock, beside: server);
    Inlet.support.openConversation(text: 'next');
    await app.clock.pass(const Duration(seconds: 22));
    expect(server.texts, ['Hello', 'next']);
    await app.clock.pass(const Duration(minutes: 4));
    expect([server.texts, app.device.values.keys.where((key) => key.startsWith('support-lock'))], [['Hello', 'next'], <Object>[]]);
  });

  test('hooks that sign out, forget, write or close within themselves do no harm', () async {
    for (final what in ['out', 'forget', 'write', 'close']) {
      var isFirst = true;
      late SupportServer server;
      final (app, made) = await started(userId: 'ana', options: SupportOptions(databaseId: 'sup_one', beforeSend: (message) {
        if (isFirst) {
          isFirst = false;
          if (what == 'out') Inlet.setUserId(null);
          if (what == 'forget') unawaited(Inlet.support.forget());
          if (what == 'write') Inlet.support.openConversation(text: 'within');
          if (what == 'close') unawaited(Inlet.close());
        }
        return message;
      }));
      server = made;
      Inlet.support.openConversation(text: 'private');
      await app.clock.pass(const Duration(seconds: 5));
      expect(server.texts.toSet(), switch (what) { 'write' => {'private', 'within'}, 'close' => {'private'}, _ => <String>{} }, reason: what);
      if (what != 'write') expect(list.conversations, isEmpty, reason: what);
      expect(waiting(app.device), what == 'out' ? hasLength(1) : isEmpty, reason: what);
      app.kill();
    }
  });

  test('no future waits for ever for a store that is not there yet, as in an app that awaits before its binding', () async {
    final (app, _) = process();
    app.platform.folder = Completer();
    app.init(support: plain, config: const ConfigOptions(databaseId: 'cfg_one'), feedback: const FeedbackOptions(databaseId: 'fdb_one'));
    final ended = <String>[];
    final calls = <String, Future<Object?> Function()>{
      'forget': Inlet.support.forget, 'support.refresh': Inlet.support.refresh, 'support.flush': Inlet.support.flush, 'config.refresh': Inlet.config.refresh,
      'ready': Inlet.config.ready, 'getForm': Inlet.feedback.getForm, 'refreshForm': Inlet.feedback.refreshForm, 'createSession': Inlet.feedback.createSession,
      'flush': Inlet.flush,
    };
    for (final MapEntry(:key, :value) in calls.entries) {
      unawaited(value().then((_) => ended.add(key)));
    }
    await app.clock.pass(const Duration(seconds: 6));
    expect(ended.toSet(), calls.keys.toSet());
  });

  test('what an earlier run wrote before it knew the version leaves as its person is back, before what they write then', () async {
    final (app, server) = process();
    app.support(plain, userId: 'ana', readRelease: () => Completer<InletRelease>().future);
    Inlet.support.openConversation(text: 'first');
    await settle();
    app.kill();
    await started(device: app.device, clock: app.clock, beside: server);
    await app.clock.pass(const Duration(minutes: 4));
    Inlet.setUserId('ana');
    Inlet.support.conversation(list.conversations.single.id).send('second');
    await app.clock.pass(const Duration(seconds: 2));
    expect(server.texts, ['first', 'second']);
  });

  test('what a closed window left is taken by one that stays open', () async {
    final (app, server) = await started();
    server.isOff = true;
    Inlet.support.openConversation(text: 'left');
    await settle();
    app.kill();
    await started(device: app.device, clock: app.clock, beside: server);
    // It still lives: its mark moves each minute.
    final mark = app.device.values.keys.firstWhere((key) => key.startsWith('run-') && !key.endsWith(Inlet.coreForTest.runs.id));
    server.isOff = false;
    for (var i = 0; i < 5; i += 1) {
      app.device.values[mark] = jsonEncode({'touches': i, 'at': app.clock.now()});
      await app.clock.pass(const Duration(minutes: 1));
    }
    expect(server.texts, isEmpty);
    app.device.remove(mark);
    await app.clock.pass(const Duration(minutes: 1, seconds: 2));
    expect(server.texts, ['left']);
  });

  test('a secret that cannot be read for a moment is not written over', () async {
    final (app, server) = await started();
    final key = 'support-participant-${Inlet.coreForTest.ending('sup_one')}';
    app.device.values[key] = '{"secr';
    final one = Inlet.support.openConversation(text: 'Hello')..snapshot.addListener(nothing);
    await app.clock.pass(second);
    one.send('again');
    await app.clock.pass(second);
    expect([app.device.values[key], server.conversations.length, shown(one)], ['{"secr', 1, ['sent Hello', 'sent again']]);
  });

  test('a picture on its way holds the others for as long as it may take', () async {
    final (app, server) = await started();
    server.travel = (_) => Completer<void>().future;
    Inlet.support.openConversation(text: 'with', images: [png]);
    await settle();
    expect(server.uploads, hasLength(1));
    app.kill();
    server.travel = null;
    await started(device: app.device, clock: app.clock, beside: server);
    Inlet.support.openConversation(text: 'next');
    await app.clock.pass(const Duration(seconds: 100));
    expect(server.texts, isEmpty);
    await app.clock.pass(const Duration(seconds: 25));
    expect(server.texts, ['next']);
  });

  test('a page that answers for the server is no file', () async {
    final (app, server) = await started();
    final one = Inlet.support.openConversation(text: 'Hello')..snapshot.addListener(nothing);
    await app.clock.pass(second);
    server.files['sat_1'] = png;
    server.reply(server.conversations.single.id, 'see', attachments: [{'id': 'sat_1', 'name': 'x', 'type': null, 'bytes': 7, 'width': null, 'height': null}]);
    await app.clock.pass(const Duration(seconds: 6));
    server.next['/sat_1'] = HttpAnswer(200, headers: const {'content-type': 'text/html'}, bytes: utf8.encode('<html>'));
    final page = await one.loadImage('sat_1');
    expect([page.bytes, page.reason], [null, SupportErrorReason.network]);
    server.next['/sat_1'] = HttpAnswer(200, headers: const {'content-type': 'Application/octet-stream; x=y'}, bytes: png);
    expect((await one.loadImage('sat_1')).bytes, png);
  });

  group('two runs', () {
    test('close and init in one turn send each message once, to its own database', () async {
      final (app, server) = await started();
      server.isOff = true;
      Inlet.support.openConversation(text: 'one');
      await settle();
      server.isOff = false;
      unawaited(Inlet.close());
      app.support(const SupportOptions(databaseId: 'sup_two'));
      Inlet.support.openConversation(text: 'two');
      await app.clock.pass(const Duration(seconds: 5));
      unawaited(Inlet.close());
      app.support(plain);
      await app.clock.pass(const Duration(minutes: 5));
      expect(server.texts..sort(), ['one', 'two']);
      final to = [for (final ask in app.platform.asked) if (ask.method == 'POST') '${ask.url.pathSegments[2]} ${App.bodyOf(ask)['text']}'];
      expect(to.toSet(), {'sup_one one', 'sup_two two'});
    });

    test('one that closes sends nothing more once somebody signs out or forgets in the next', () async {
      for (final what in ['out', 'other', 'forget']) {
        final (app, server) = await started(userId: 'ana');
        server.isOff = true;
        Inlet.support.openConversation(text: 'private');
        await settle();
        final answers = Completer<void>();
        server.isOff = false;
        server.travel = (_) => answers.future;
        unawaited(Inlet.close());
        await settle();
        app.support(plain, userId: what == 'other' ? 'bob' : null);
        if (what == 'out') Inlet.setUserId(null);
        if (what == 'forget') unawaited(Inlet.support.forget());
        answers.complete();
        server.travel = null;
        await app.clock.pass(const Duration(seconds: 5));
        expect(app.device.values.keys.where((key) => key.startsWith('support-participant')), isEmpty, reason: what);
        Inlet.support.snapshot.addListener(nothing);
        await app.clock.pass(second);
        expect(list.conversations, isEmpty, reason: what);
        if (what == 'forget') expect(waiting(app.device), isEmpty);
        app.kill();
      }
    });

    test('two runs that find what a dead one left make one conversation', () async {
      final (dead, server) = await started();
      server.isOff = true;
      final one = Inlet.support.openConversation(text: 'one');
      one.send('two');
      await settle();
      dead.kill();
      // The first takes it, and is killed while the server is away; so does the next, which writes too.
      final (second, _) = await started(device: dead.device, clock: dead.clock, beside: server);
      await dead.clock.pass(const Duration(minutes: 4));
      expect(list.conversations, hasLength(1));
      expect(waiting(dead.device).map((key) => key.split('-')[1]).toSet(), {second.core.runs.id}, reason: 'all of it is under one run');
      final (_, _) = await started(device: dead.device, clock: dead.clock, beside: server);
      expect(list.conversations, isEmpty, reason: 'the second lives');
      server.isOff = false;
      await dead.clock.pass(const Duration(minutes: 4));
      expect(server.texts, ['one', 'two']);
      expect(server.conversations, hasLength(1));
    });
  });

  group('reading', () {
    test('asking begins with a listener, holds its intervals, and stops with the last one, while hidden, and once solved', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(const Duration(minutes: 5));
      expect(server.reads, 0);
      one.snapshot.addListener(nothing);
      await app.clock.pass(const Duration(minutes: 1));
      expect(server.reads, inInclusiveRange(11, 14));
      one.snapshot.removeListener(nothing);
      Inlet.support.snapshot.addListener(nothing);
      var before = server.reads;
      await app.clock.pass(const Duration(minutes: 10));
      expect(server.reads - before, inInclusiveRange(9, 13));
      Harness.hide();
      before = server.reads;
      await app.clock.pass(const Duration(minutes: 10));
      expect(server.reads, before);
      Harness.show();
      await settle();
      expect(server.reads, before + 1);
      server.solve(server.conversations.single.id);
      await app.clock.pass(const Duration(minutes: 2));
      before = server.reads;
      await app.clock.pass(const Duration(minutes: 10));
      expect(server.reads, before);
      Inlet.support.snapshot.removeListener(nothing);
      await app.clock.pass(const Duration(minutes: 2));
      final timers = app.clock.made;
      await app.clock.pass(const Duration(minutes: 10));
      expect(app.clock.made - timers, lessThanOrEqualTo(11), reason: 'the mark of the run alone');
    });

    test('a person who never wrote costs no request, whoever listens', () async {
      final (app, server) = await started();
      Inlet.support.snapshot.addListener(nothing);
      Inlet.support.conversation('cnv_1').snapshot.addListener(nothing);
      await Inlet.support.refresh();
      await app.clock.pass(const Duration(minutes: 5));
      expect([server.asked, app.platform.asked], [<Object>[], <Object>[]]);
    });

    test('a listener is told in a microtask, never in the call, once, and not after close', () async {
      final (app, server) = await started();
      final told = <int>[];
      void tell() => told.add(list.conversations.length);
      Inlet.support.snapshot.addListener(tell);
      final one = Inlet.support.openConversation(text: 'Hello')..send('two');
      expect(told, isEmpty);
      await Future<void>.microtask(() {});
      expect(told, [1]);
      final held = Inlet.support.snapshot;
      one.snapshot.addListener(tell);
      await app.clock.pass(second);
      server.reply(server.conversations.single.id, 'private');
      final before = told.length;
      final closing = Inlet.close();
      expect([held.value.conversations, one.snapshot.value.entries], [<Object>[], <Object>[]]);
      await app.clock.pass(const Duration(seconds: 5));
      await closing;
      one.send('into nothing');
      expect(await one.rate(RatingAnswer.yes), isA<SupportResult>().having((it) => it.reason, 'reason', SupportErrorReason.notFound));
      await settle();
      expect(told.length, before);
    });

    test('a reply is counted, read, and the team is told, also when that did not arrive at first', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      one.snapshot.addListener(nothing);
      Inlet.support.snapshot.addListener(nothing);
      await app.clock.pass(second);
      server.reply(server.conversations.single.id, 'Try **this**');
      await app.clock.pass(const Duration(seconds: 6));
      final reply = one.snapshot.value.entries.last as SentEntry;
      expect([reply.isReply, reply.author, reply.markdown, list.unread], [true, 'Sam', 'Try **this**', 1]);
      server.next['/read'] = HttpAnswer(502);
      one.markRead();
      one.markRead();
      expect(list.unread, 0);
      await app.clock.pass(const Duration(seconds: 20));
      expect([server.conversations.single.read, list.unread], [2, 0]);
    });

    test('a conversation that was merged goes on under its new ID, and one that is gone is said and not asked for again', () async {
      final (app, server) = await started();
      final a = Inlet.support.openConversation(text: 'a');
      final b = Inlet.support.openConversation(text: 'b');
      await app.clock.pass(second);
      a.snapshot.addListener(nothing);
      server.merge(server.conversations.first.id, server.conversations.last.id);
      await app.clock.pass(const Duration(seconds: 12));
      expect(shown(a), ['sent a', 'sent b']);
      expect(list.conversations.map((one) => one.subject), ['b']);
      expect(a.snapshot.value.conversation, b.snapshot.value.conversation);
      final gone = Inlet.support.conversation('cnv_gone');
      gone.snapshot.addListener(nothing);
      await app.clock.pass(const Duration(minutes: 1));
      expect(gone.snapshot.value.status, SupportStatus.unavailable);
      expect(server.asked.where((one) => one.path.contains('cnv_gone')), hasLength(1));
    });

    test('of two tabs one asks for both, and one takes nothing that is another person’s', () async {
      final (app, server) = await started(platform: 'web');
      Inlet.support.openConversation(text: 'Hello');
      Inlet.support.snapshot.addListener(nothing);
      await app.clock.pass(second);
      expect(server.reads, 1);
      final told = jsonDecode(app.platform.toldTabs.single) as Map<String, Object?>;
      expect(app.platform.toldTabs.single, isNot(contains(server.secrets.single)));
      // The other tab goes on asking from the same place.
      final cursor = (told['answer']! as Map<String, Object?>)['cursor'];
      String from(String who) => jsonEncode({
        ...told, 'who': who, 'at': app.clock.now(), 'path': '/conversations?cursor=$cursor',
        'answer': {'cursor': 'c2', 'canWrite': true, 'polls': server.polls, 'conversations': [{'id': 'cnv_other', 'state': 'open', 'subject': 'of $who'}]},
      });
      app.platform.hearTab!(from('somebody else'));
      expect(list.conversations.single.subject, 'Hello');
      for (var i = 0; i < 10; i += 1) {
        await app.clock.pass(const Duration(seconds: 50));
        final now = i == 0 ? from('${told['who']}') : jsonEncode({...told, 'at': app.clock.now(), 'path': '/conversations?cursor=c2', 'answer': {'notModified': true, 'polls': server.polls}});
        app.platform.hearTab!(now);
        app.platform.hearTab!('nonsense');
      }
      expect([server.reads, list.conversations.single.subject], [1, 'of ${told['who']}']);
      await app.clock.pass(const Duration(minutes: 2));
      expect(server.reads, greaterThan(1), reason: 'the other tab is gone');
    });

    test('a page that does not keep the secret writes none, and tells no other page', () async {
      final (app, server) = await started(platform: 'web', options: const SupportOptions(databaseId: 'sup_one', keepSecret: false));
      final one = Inlet.support.openConversation(text: 'Hello');
      one.snapshot.addListener(nothing);
      await app.clock.pass(const Duration(seconds: 12));
      one.send('again');
      await app.clock.pass(second);
      expect(server.conversations, hasLength(1));
      expect([app.device.everything.contains('isp_'), app.platform.toldTabs, app.platform.hearTab], [false, <Object>[], null]);
    });

    test('whether it was solved is asked, answered once more after a failure, and a No opens it', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      one.snapshot.addListener(nothing);
      await app.clock.pass(second);
      expect((await one.rate(RatingAnswer.yes)).reason, SupportErrorReason.refused);
      server.solve(server.conversations.single.id);
      await app.clock.pass(const Duration(seconds: 6));
      expect(one.snapshot.value.canRate, isTrue);
      server.isOff = true;
      expect((await one.rate(RatingAnswer.no)).reason, SupportErrorReason.network);
      server.isOff = false;
      expect((await one.rate(RatingAnswer.no, comment: 'private')).isOk, isTrue);
      expect([one.snapshot.value.rating?.answer, one.snapshot.value.conversation?.state], [RatingAnswer.no, ClientState.open]);
    });

    test('a deployment without support is asked again after ten minutes, and what waits is kept', () async {
      final (app, server) = process();
      server.capabilities = ['crash'];
      app.support(plain);
      hear();
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(const Duration(minutes: 5));
      expect([one.snapshot.value.status, reasons, server.asked], [SupportStatus.unavailable, ['capability-missing'], <Object>[]]);
      server.capabilities = ['support'];
      await app.clock.pass(const Duration(minutes: 7));
      expect(server.texts, ['Hello']);
    });
  });

  group('images', () {
    test('nothing of a picture leaves before its message is sent, nor after release', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      await app.clock.pass(second);
      final recorder = ui.PictureRecorder();
      ui.Canvas(recorder).drawColor(const ui.Color(0xFF00AA44), ui.BlendMode.src);
      final image = await recorder.endRecording().toImage(4, 4);
      one.addImage(image);
      image.dispose();
      final second_ = one.addImage(png, name: 'map.png');
      await Future<void>.delayed(const Duration(milliseconds: 50));
      await app.clock.pass(const Duration(minutes: 1));
      expect(server.uploads, isEmpty);
      expect(one.snapshot.value.images.map((each) => each.state), [SupportImageState.added, SupportImageState.added]);
      one
        ..removeImage(second_)
        ..release();
      expect(one.snapshot.value.images, isEmpty);
      one.send('without');
      await app.clock.pass(second);
      expect(server.uploads, isEmpty);
      one
        ..addImage(png, name: 'map.png')
        ..send('with')
        ..release();
      await app.clock.pass(second);
      expect(server.uploads, hasLength(1));
      expect(server.to('POST', '/uploads').single.body, allOf(contains('filename="map.png"'), contains('Content-Type: image/png')));
      expect((one.snapshot.value.entries.last as SentEntry).attachments, hasLength(1));
      expect(app.device.everything, isNot(contains('137, 80')));
    });

    test('one that is refused fails its message, one that is refused for now is left out and said', () async {
      final (app, server) = await started();
      server.next['/uploads'] = jsonAnswer(400, {'error': {'code': 'unsupported_image_format'}});
      final one = Inlet.support.openConversation(text: 'refused', images: [png]);
      await app.clock.pass(second);
      expect(shown(one), ['failed refused']);
      server.refusesImages = true;
      final other = Inlet.support.openConversation(text: 'limited', images: [png]);
      await app.clock.pass(second);
      expect(shown(other), ['sent limited']);
      expect(other.snapshot.value.images.single.state, SupportImageState.failed);
      expect(reasons, ['refused', 'rate-limited']);
      other.send('next');
      expect(other.snapshot.value.images, isEmpty);
    });

    test('an upload that expired is made once more', () async {
      final (app, server) = await started();
      server.next['/conversations'] = HttpAnswer(502);
      final one = Inlet.support.openConversation(text: 'Hello', images: [png]);
      await settle();
      expect(server.uploads, hasLength(1));
      app.clock.wall += const Duration(hours: 2).inMilliseconds;
      await app.clock.pass(const Duration(seconds: 5));
      expect([server.uploads.length, shown(one)], [2, ['sent Hello']]);
    });

    test('a file that the server did not take for a picture is never said to be one', () async {
      final (app, server) = await started();
      final one = Inlet.support.openConversation(text: 'Hello');
      one.snapshot.addListener(nothing);
      await app.clock.pass(second);
      List<int> webp(int size) => [...'RIFF'.codeUnits, 0, 0, 0, 0, ...'WEBPVP8X'.codeUnits, 10, 0, 0, 0, 0, 0, 0, 0, size & 255, size >> 8, 0, 9, 0, 0];
      server.files.addAll({'sat_ok': webp(9), 'sat_file': webp(9), 'sat_huge': webp(60000 & 0xFFFF)..setAll(27, [255, 255, 0]), 'sat_png': png});
      Map<String, Object?> file(String id, {bool isImage = true}) => {'id': id, 'name': 'x', 'type': 'image/webp', 'bytes': 30, 'width': isImage ? 10 : null, 'height': isImage ? 10 : null};
      server.reply(server.conversations.single.id, 'see', attachments: [file('sat_ok'), file('sat_file', isImage: false), file('sat_huge'), file('sat_png')]);
      await app.clock.pass(const Duration(seconds: 6));
      final loaded = [for (final id in ['sat_ok', 'sat_file', 'sat_huge', 'sat_png']) await one.loadImage(id)];
      expect(loaded.map((each) => each.isImage), [true, false, false, false]);
      expect(loaded.every((each) => each.isOk), isTrue);
      expect((await one.loadImage('sat_other')).reason, SupportErrorReason.notFound);
      expect('${loaded.first}', 'SupportFile(an image)');
    });
  });

  test('no public class says what somebody wrote', () async {
    final (app, server) = await started();
    final one = Inlet.support.openConversation(text: 'Hello', email: 'private@example.com', images: [png]);
    final before = one.snapshot.value;
    await app.clock.pass(second);
    server.reply(server.conversations.single.id, 'Hello');
    await Inlet.support.refresh();
    for (final what in [before, before.entries.single, one, one.snapshot, list, Inlet.support.snapshot, list.conversations.single, list.conversations.single.lastEntry, Inlet.support, plain]) {
      said.add('$what');
    }
  });

  test('a conversation says its ID, that of the server once it is opened', () async {
    final (app, _) = await started();
    final one = Inlet.support.openConversation(text: 'Hello');
    final before = one.id;
    expect(before, isNotEmpty);
    await app.clock.pass(second);
    expect(one.id, list.conversations.single.id);
    expect(Inlet.support.conversation(before).id, one.id);
    expect('$one', isNot(contains('Hello')));
  });

  testWidgets('markRead and send in initState and in a build throw nothing, and a rebuilt widget keeps its conversation', (tester) async {
    final (app, server) = await tester.runAsync(started) ?? (throw StateError(''));
    Inlet.support.openConversation(text: 'Hello');
    await tester.runAsync(() => app.clock.pass(second));
    final id = list.conversations.single.id;
    Widget screen() => Directionality(textDirection: TextDirection.ltr, child: ValueListenableBuilder(
      valueListenable: Inlet.support.conversation(id).snapshot,
      builder: (context, now, _) {
        Inlet.support.conversation(id).markRead();
        return Text('${now.entries.length}');
      },
    ));
    await tester.pumpWidget(screen());
    server.reply(id, 'answer');
    await tester.pumpWidget(screen());
    await tester.runAsync(() => app.clock.pass(const Duration(seconds: 6)));
    await tester.pump();
    expect(find.text('2'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    final before = server.reads;
    await tester.runAsync(() => app.clock.pass(const Duration(minutes: 2)));
    expect(server.reads, before);
  });

  test('under a test nothing is asked for, no timer runs and every future ends', () async {
    final app = App();
    app.platform.isUnderTest = true;
    app.support(const SupportOptions(databaseId: ''));
    final one = Inlet.support.openConversation(text: 'Hello', images: [png]);
    one.snapshot.addListener(nothing);
    await Inlet.support.refresh();
    await Inlet.support.forget();
    await Inlet.support.flush();
    expect((await one.rate(RatingAnswer.yes)).isOk, isFalse);
    expect((await one.loadImage('x')).isOk, isFalse);
    await Inlet.close();
    expect([app.platform.asked, app.clock.made, app.device.log], [<Object>[], 0, <Object>[]]);
  });
}
