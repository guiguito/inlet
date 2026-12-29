import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/text.dart';

import '../support/real_inlet.dart';

final database = env('SUPPORT');
final reasons = <String>[];
void nothing() {}

/// Another run of the application, once the one before has left.
Future<OnDisk> run(Directory folder, {String? userId, Map<String, Object?> attributes = const {}, bool hasTokens = false}) async {
  await Inlet.close();
  reasons.clear();
  final disk = start(folder, userId: userId, support: SupportOptions(databaseId: database, attributes: attributes, getUserToken: hasTokens ? token : null));
  final errors = Inlet.support.errors.listen((error) => reasons.add('$error'));
  addTearDown(errors.cancel);
  return disk;
}

String user = '';
Future<String?> token() async => (await team('POST', '/v1/projects/${env('PROJECT')}/user-tokens', {'userId': user}))['token']! as String;

SupportSnapshot get list => Inlet.support.snapshot.value;

Future<void> until(bool Function() isDone, String why, {int seconds = 40}) async {
  final watch = Stopwatch()..start();
  while (!isDone()) {
    if (watch.elapsed.inSeconds > seconds) fail('$why: ${list.status.code} $reasons');
    await Future<void>.delayed(const Duration(milliseconds: 50));
  }
}

Future<void> sent(Conversation one, int count) => until(() {
  final entries = one.snapshot.value.entries;
  return entries.length >= count && entries.every((entry) => entry.status == EntryStatus.sent);
}, 'sent $count');

Future<Map<String, Object?>> seen(Conversation one) => team('GET', '/v1/support-databases/$database/conversations/${one.snapshot.value.conversation!.id}');

Future<void> reply(Conversation one, String markdown, {String then = 'wait', List<String> files = const []}) async {
  final entries = (await seen(one))['entries']! as List<Object?>;
  final last = entries.map((entry) => (entry! as Map<String, Object?>)['position']! as int).reduce((a, b) => a > b ? a : b);
  await team('POST', '/v1/support-databases/$database/conversations/${one.snapshot.value.conversation!.id}/replies', {'markdown': markdown, 'lastSeen': last, 'then': then, 'attachmentIds': files});
}

Iterable<String> files(Directory folder, String kind) => folder.listSync(recursive: true).whereType<File>().map((file) => file.path).where((path) => path.contains(kind));

void main() {
  test('a person writes, is answered, reads and rates, and the next run finds it', () async {
    final folder = testFolder();
    await run(folder, attributes: {'plan': 'pro'});
    final one = Inlet.support.openConversation(text: 'The door stays shut 😀', subject: 'Third level', email: 'person@example.com', name: 'Zoé')
      ..send('It worked yesterday.')
      ..snapshot.addListener(nothing);
    Inlet.support.snapshot.addListener(nothing);
    await sent(one, 2);
    await reply(one, 'Try the **[key](https://example.com/key)**.', then: 'solve');
    await until(() => one.snapshot.value.entries.length == 3 && list.unread == 1, 'answered', seconds: 90);
    final answer = one.snapshot.value.entries.last as SentEntry;
    expect([answer.isReply, answer.markdown, answer.text], [true, 'Try the **[key](https://example.com/key)**.', 'Try the key (https://example.com/key).']);
    one.markRead();
    expect(list.unread, 0);
    await until(() => one.snapshot.value.canRate, 'asked');
    expect((await one.rate(RatingAnswer.no, comment: 'Still shut.')).isOk, isTrue);
    expect([one.snapshot.value.conversation?.state, one.snapshot.value.rating?.comment], [ClientState.open, 'Still shut.']);
    expect('${await seen(one)}', allOf(contains('plan: pro'), contains('inlet_flutter')));
    expect(reasons, isEmpty);
    await run(folder);
    await Inlet.support.refresh();
    expect(list.conversations.single.subject, 'Third level');
    if (!Platform.isWindows) {
      final secret = File(files(folder, 'support-participant').single);
      expect(secret.parent.statSync().mode & 0x3F, 0, reason: 'its user alone');
    }
    await Inlet.close();
  }, timeout: const Timeout(Duration(minutes: 4)));

  test('written before signing in, found after on another device; blocked, and somebody else', () async {
    final folder = testFolder();
    user = 'person-${uuidV4()}';
    await run(folder, hasTokens: true);
    final one = Inlet.support.openConversation(text: 'Before');
    await sent(one, 1);
    Inlet.setUserId(user);
    one.send('After');
    await until(() => (one.snapshot.value.entries.lastOrNull?.text, files(folder, 'support-participant').isEmpty) == ('After', true), 'claimed');
    Inlet.reset();
    expect(list.conversations, isEmpty);
    await run(testFolder(), userId: user, hasTokens: true);
    await Inlet.support.refresh();
    expect(list.conversations.single.subject, 'Before');
    final again = Inlet.support.conversation(list.conversations.single.id)..snapshot.addListener(nothing);
    await sent(again, 2);
    await team('POST', '/v1/support-databases/$database/blocks', {'kind': 'user', 'value': user});
    again.send('Hello?');
    await until(() => again.snapshot.value.entries.last is PendingEntry && again.snapshot.value.entries.last.status == EntryStatus.failed, 'blocked');
    expect([(again.snapshot.value.entries.last as PendingEntry).reason, list.canWrite], [SupportErrorReason.blocked, false]);
    user = 'person-${uuidV4()}';
    Inlet.setUserId(user);
    await Inlet.support.refresh();
    expect([list.conversations, list.canWrite], [<Object>[], true]);
    await Inlet.close();
  }, timeout: const Timeout(Duration(minutes: 3)));

  test('pictures, and a first message whose answer was lost, in a run that ended', () async {
    final folder = testFolder();
    final disk = await run(folder);
    final recorder = ui.PictureRecorder();
    ui.Canvas(recorder).drawColor(const ui.Color(0xFF00AA44), ui.BlendMode.src);
    final image = await recorder.endRecording().toImage(640, 360);
    final bytes = Uint8List.sublistView((await image.toByteData(format: ui.ImageByteFormat.png))!);
    final one = Inlet.support.openConversation(text: 'See', images: [image, bytes])..snapshot.addListener(nothing);
    image.dispose();
    await sent(one, 1);
    final attachments = (one.snapshot.value.entries.single as SentEntry).attachments;
    expect(attachments.map((file) => (file.type, file.width, file.height)), [('image/webp', 640, 360), ('image/webp', 640, 360)]);
    final loaded = await one.loadImage(attachments.first.id);
    expect(loaded.isImage, isTrue);
    final decoded = (await (await ui.instantiateImageCodec(loaded.bytes!)).getNextFrame()).image;
    expect([decoded.width, decoded.height], [640, 360]);
    await Inlet.support.forget();
    expect(files(folder, 'support-participant'), isEmpty);

    disk.loses = (ask) => ask.method == 'POST' && ask.url.path.endsWith('/conversations');
    Inlet.support.openConversation(text: 'Lost').send('and after it');
    await Future<void>.delayed(const Duration(seconds: 2));
    await run(folder);
    await until(() => files(folder, 'message-').isEmpty, 'sent again');
    await Inlet.support.refresh();
    expect(list.conversations.map((each) => each.subject), ['Lost']);
    final found = Inlet.support.conversation(list.conversations.single.id)..snapshot.addListener(nothing);
    await sent(found, 2);
    expect(reasons, isEmpty);
    await Inlet.close();
  }, timeout: const Timeout(Duration(minutes: 3)));
}
