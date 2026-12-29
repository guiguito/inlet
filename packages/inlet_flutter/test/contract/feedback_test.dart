import 'dart:async';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/real_inlet.dart';

Future<ui.Image> drawn(int width, int height) {
  final recorder = ui.PictureRecorder();
  ui.Canvas(recorder).drawColor(const ui.Color(0xFF00AA44), ui.BlendMode.src);
  final picture = recorder.endRecording();
  return picture.toImage(width, height).whenComplete(picture.dispose);
}

Future<List<Map<String, Object?>>> submissions() async {
  final list = await team('GET', '/v1/feedback-databases/${env('FEEDBACK')}/submissions?limit=100');
  return [
    for (final value in list.values)
      if (value is List<Object?>)
        for (final each in value) each! as Map<String, Object?>,
  ];
}

Future<Map<String, Object?>> stored(String id) => team('GET', '/v1/feedback-databases/${env('FEEDBACK')}/submissions/$id');

Future<FeedbackSession> session() async {
  final made = await Inlet.feedback.createSession(clientContext: {'level': 3});
  expect(made.error, isNull);
  return made.value!;
}

void main() {
  final options = FeedbackOptions(databaseId: env('FEEDBACK'));

  test('every type of question and two pictures are stored as given', () async {
    start(testFolder(), feedback: options);
    Inlet.setUserId('person-9');
    final form = (await Inlet.feedback.getForm()).value!;
    expect([form.pages.length, form.pages.last.elements.last.maxCount], [2, 2]);
    final one = await session();
    one.setAnswer('el_000000000002', {'optionId': 'op_bbbbbbbbbbbb'});
    one.setAnswer('el_000000000003', {'optionIds': ['op_dddddddddddd', 'op_ffffffffffff']});
    expect(one.next(), isTrue);
    one.setAnswer('el_000000000004', {'value': '  The key is lost 😀\nbehind the door  '});
    one.setAnswer('el_000000000005', {'value': 'a@b.co'});
    final image = await drawn(640, 360);
    final adding = one.addScreenshot('el_000000000006', image);
    image.dispose();
    final first = await adding;
    expect(first.error, isNull);
    final png = await (await drawn(16, 16)).toByteData(format: ui.ImageByteFormat.png);
    expect((await one.addScreenshot('el_000000000006', Uint8List.view(png!.buffer))).error, isNull);
    final result = await one.submit();
    expect(result.status, SubmitStatus.accepted, reason: '${result.error?.code}');
    final submission = await stored(result.submissionId!);
    final answers = submission['answers']! as Map<String, Object?>;
    expect((answers['el_000000000004']! as Map<String, Object?>)['value'], 'The key is lost 😀\nbehind the door');
    expect((answers['el_000000000006']! as Map<String, Object?>)['attachmentIds'], hasLength(2));
    expect([submission['clientContext'], submission['userId']], [{'level': 3}, 'person-9']);
    expect(submission['sessionId'], isNotNull);
    await Inlet.close();
  });

  test('an answer that was lost, then a new process: one submission', () async {
    final folder = testFolder();
    final before = (await submissions()).length;
    final platform = start(folder, feedback: options);
    platform.loses = (ask) => ask.url.path.endsWith('/submit');
    final one = await session();
    one.setAnswer('el_000000000002', {'optionId': 'op_aaaaaaaaaaaa'});
    expect((await one.submit()).status, SubmitStatus.pending);
    // It ends with the answer still lost. What it kept is on the disk, and the next run sends it again.
    await Inlet.close();
    expect(folder.listSync(recursive: true).where((file) => file.path.contains('submission-')), hasLength(1));
    start(folder, feedback: options);
    await Inlet.feedback.getForm();
    await Inlet.flush(timeout: const Duration(seconds: 20));
    await Future<void>.delayed(const Duration(seconds: 1));
    expect((await submissions()).length, before + 1);
    expect(folder.listSync(recursive: true).where((file) => file.path.contains('submission-')), isEmpty);
    await Inlet.close();
  });
}
