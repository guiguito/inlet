import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/app.dart';
import '../support/feedback_server.dart';

final png = Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 1, 2, 3]);
const options = FeedbackOptions(databaseId: 'fdb_one');

Future<(App, FeedbackServer)> started({FeedbackOptions feedback = options, FakeDevice? device, FakeClock? clock, AnalyticsOptions? analytics, String? userId}) async {
  final app = App(device: device, clock: clock);
  final server = FeedbackServer(app);
  app.init(feedback: feedback, analytics: analytics, userId: userId);
  await settle();
  return (app, server);
}

Future<FeedbackSession> session({bool answered = true, bool retain = true}) async {
  final made = await Inlet.feedback.createSession(retainScreenshotBytes: retain);
  final one = made.value!;
  if (answered) one.setAnswer('door', {'optionId': 'op_a'});
  return one;
}

void main() {
  App.binding();

  test('an intent is asked for at the first upload or submit, and one that ran out is replaced with its pictures', () async {
    final (app, server) = await started();
    final one = await session();
    expect(one.next(), isTrue);
    expect(server.intents, 0);
    expect((await one.addScreenshot('shot', png)).isOk, isTrue);
    expect(server.intents, 1);
    expect(one.snapshot.value.screenshots['shot']!.remaining, 1);
    await app.clock.pass(const Duration(minutes: 31));
    server.expired.add('int_1');
    final result = await one.submit();
    expect(result.status, SubmitStatus.accepted);
    expect([server.intents, server.attachments], [2, 2]);
    expect(server.stored['int_2']!['answers'], {'door': {'optionId': 'op_a'}, 'shot': {'attachmentIds': ['att_int_2_2']}});
    expect(one.snapshot.value.status, FeedbackStatus.submitted);
    expect((await one.submit()).status, SubmitStatus.duplicate);
    expect(server.asked.where((one) => one.endsWith('/submit')), hasLength(1));
  });

  test('a picture whose bytes are not kept is counted as lost, and a server that says expired renews', () async {
    final (_, server) = await started();
    final one = await session(retain: false);
    await one.addScreenshot('shot', png);
    server.expired.add('int_1');
    expect((await one.addScreenshot('shot', png)).isOk, isTrue);
    final shot = one.snapshot.value.screenshots['shot']!;
    expect([shot.attachments.length, shot.lost, server.intents], [1, 1, 2]);
  });

  test('a submission whose answer was lost is stored once, also after a kill', () async {
    final device = FakeDevice();
    final clock = FakeClock();
    final (app, server) = await started(device: device, clock: clock);
    server.isAnswerLost = true;
    final one = await session();
    expect((await one.submit()).status, SubmitStatus.pending);
    expect(one.snapshot.value.status, FeedbackStatus.submitting);
    expect((await one.submit()).status, SubmitStatus.pending);
    app.kill();
    expect(device.values.keys.where((key) => key.startsWith('submission-')), hasLength(1));
    final (later, _) = await started(device: device, clock: clock..wall += 5 * 60 * 1000);
    final next = FeedbackServer(later)..stored.addAll(server.stored);
    await later.clock.pass(const Duration(minutes: 10));
    await Inlet.flush();
    expect(next.asked.where((one) => one.endsWith('/submit')), hasLength(1));
    expect(next.stored, hasLength(1));
    expect(device.values.keys.where((key) => key.startsWith('submission-')), isEmpty);
  });

  test('it is retried by itself, and the snapshot tells the end', () async {
    final (app, server) = await started();
    server.isAnswerLost = true;
    final one = await session();
    expect((await one.submit()).status, SubmitStatus.pending);
    server.isAnswerLost = false;
    await app.clock.pass(const Duration(minutes: 1));
    expect(one.snapshot.value.status, FeedbackStatus.submitted);
    expect(one.snapshot.value.result!.status, SubmitStatus.duplicate);
    expect(app.device.values.keys.where((key) => key.startsWith('submission-')), isEmpty);
  });

  test('the submission carries who pressed Send, not who signed in since', () async {
    final (_, server) = await started(userId: 'ann', analytics: const AnalyticsOptions(databaseId: 'adb_one'));
    final gate = Completer<void>();
    server.answers['/submission-intents'] = (ask) async {
      await gate.future;
      server.answers.clear();
      return server.serve(ask);
    };
    final one = await session();
    final sending = one.submit();
    Inlet.setUserId('bob');
    gate.complete();
    expect((await sending).status, SubmitStatus.accepted);
    final sent = server.stored.values.single;
    expect(sent['userId'], 'ann');
    expect(sent['sessionId'], isNotNull);
    expect(sent['installationId'], isNotNull);
  });

  test('without identity nothing of who sent leaves, and without analytics no installation', () async {
    final (_, server) = await started(userId: 'ann', feedback: const FeedbackOptions(databaseId: 'fdb_one', identity: false));
    await (await session()).submit();
    expect(server.stored.values.single.keys, unorderedEquals(['formVersion', 'answers']));
    final (_, other) = await started(userId: 'ann');
    await (await session()).submit();
    expect(other.stored.values.single.keys, unorderedEquals(['formVersion', 'answers', 'sessionId', 'userId']));
  });

  test('a picture that failed while submit waited is said, and nothing is sent without it', () async {
    final (_, server) = await started();
    final gate = Completer<void>();
    server.answers['/attachments'] = (ask) async {
      await gate.future;
      return jsonAnswer(413, {'error': {'code': 'file_too_large', 'message': 'no'}});
    };
    final one = await session();
    final adding = one.addScreenshot('shot', png);
    expect(one.snapshot.value.status, FeedbackStatus.uploading);
    final sending = one.submit();
    gate.complete();
    expect((await adding).error!.code, 'file_too_large');
    expect((await sending).error!.code, 'file_too_large');
    expect(server.stored, isEmpty);
    expect(one.snapshot.value.status, FeedbackStatus.failed);
    // Another press sends without it.
    expect((await one.submit()).status, SubmitStatus.accepted);
  });

  test('a required picture that is on its way is not missing, and a question that does not exist takes nothing', () async {
    final (_, server) = await started();
    final form = FeedbackServer.wholeForm();
    final pages = form['pages']! as List<Map<String, Object?>>;
    ((pages.last['elements']! as List<Map<String, Object?>>).last)['required'] = true;
    server.form = form;
    final said = <String>[];
    final listening = Inlet.debugMessages.listen((message) => said.add(message.text));
    addTearDown(listening.cancel);
    final gate = Completer<void>();
    server.answers['/attachments'] = (ask) async {
      await gate.future;
      server.answers.clear();
      return server.serve(ask);
    };
    final one = await session();
    one.setAnswer('nothing', {'value': 'x'});
    final adding = one.addScreenshot('shot', png);
    final sending = one.submit();
    gate.complete();
    await adding;
    expect((await sending).status, SubmitStatus.accepted);
    expect((server.stored.values.single['answers']! as Map<String, Object?>).keys, unorderedEquals(['door', 'shot']));
    await settle();
    expect(said.where((text) => text.contains('no question')), hasLength(1));
  });

  test('submit from a listener of the snapshot does what it says, and twice is once', () async {
    final (_, server) = await started();
    final one = await session(answered: false);
    final results = <Future<SubmitResult>>[];
    one.snapshot.addListener(() {
      if (one.snapshot.value.status == FeedbackStatus.editing && results.isEmpty) results.addAll([one.submit(), one.submit()]);
    });
    one.setAnswer('door', {'optionId': 'op_a'});
    expect(results, isEmpty, reason: 'a listener is never called inside the call');
    await settle();
    expect([for (final each in await Future.wait(results)) each.status], [SubmitStatus.accepted, SubmitStatus.pending]);
    expect(server.stored, hasLength(1));
  });

  testWidgets('a screen that is left during submit throws nothing, and the submission leaves', (tester) async {
    final (_, server) = await tester.runAsync(started) ?? (throw StateError(''));
    final gate = Completer<void>();
    server.answers['/submit'] = (ask) async {
      await gate.future;
      server.answers.clear();
      return server.serve(ask);
    };
    final one = await tester.runAsync(session) ?? (throw StateError(''));
    await tester.pumpWidget(ValueListenableBuilder(valueListenable: one.snapshot, builder: (_, _, _) => const SizedBox()));
    final sending = one.submit();
    await tester.pumpWidget(const SizedBox());
    one.dispose();
    gate.complete();
    await tester.pump();
    expect((await tester.runAsync(() => sending))?.status, SubmitStatus.accepted);
    expect(server.stored, hasLength(1));
    expect(tester.takeException(), isNull);
    one.setAnswer('door', null);
    one.abandon();
  });

  test('a call during a build tells nobody before it returns', () async {
    await started();
    final one = await session(answered: false);
    var told = 0;
    one.snapshot.addListener(() => told += 1);
    one.setAnswer('door', {'optionId': 'op_a'});
    one.next();
    expect(told, 0);
    await settle();
    expect(told, 1);
  });

  test('close and init during a submit send nothing to the other database, and nothing hangs', () async {
    final (app, server) = await started();
    server.answers['/submission-intents'] = (_) => Completer<HttpAnswer>().future;
    final one = await session();
    final sending = one.submit();
    final picture = one.addScreenshot('shot', png);
    unawaited(Inlet.close());
    app.init(feedback: const FeedbackOptions(databaseId: 'fdb_two'));
    expect((await sending).error!.code, 'client_closed');
    expect((await picture).isOk, isFalse);
    await settle();
    await app.clock.pass(const Duration(minutes: 1));
    expect((await one.submit()).error!.code, 'client_closed');
    expect(server.asked.where((one) => one.contains('fdb_two')), isEmpty);
    expect(server.stored, isEmpty);
  });

  test('what waits for one database is not sent to another, and leaves when it is back', () async {
    final (app, server) = await started();
    server.isAnswerLost = true;
    final one = await session();
    await one.submit();
    server.isAnswerLost = false;
    server.stored.clear();
    await Inlet.close();
    app.platform.asked.clear();
    app.init(feedback: const FeedbackOptions(databaseId: 'fdb_two'));
    await settle();
    await app.clock.pass(const Duration(minutes: 10));
    await Inlet.flush();
    expect(server.asked.where((one) => one.endsWith('/submit')), isEmpty);
    await Inlet.close();
    app.init(feedback: options);
    await settle();
    await app.clock.pass(const Duration(minutes: 10));
    expect(server.storedIn.values, ['fdb_one']);
  });

  test('12 MB of bytes are refused before a request, as what is no picture and a question that does not exist', () async {
    final (_, server) = await started();
    final one = await session();
    final big = Uint8List(12 * 1024 * 1024)..setAll(0, png);
    expect((await one.addScreenshot('shot', big)).error!.code, 'file_too_large');
    expect((await one.addScreenshot('shot', Uint8List.fromList([1, 2, 3]))).error!.code, 'unsupported_image_format');
    expect((await one.addScreenshot('shot', 'a path')).error!.code, 'unsupported_image_format');
    expect((await one.addScreenshot('door', png)).error!.code, 'unknown_question');
    expect((await one.addScreenshot('nothing', png)).error!.code, 'unknown_question');
    expect(server.asked.where((one) => one.startsWith('POST')), isEmpty);
  });

  test('the count holds for two at once, and one that is removed is released', () async {
    final (_, server) = await started();
    final one = await session();
    final all = await Future.wait([for (var i = 0; i < 3; i += 1) one.addScreenshot('shot', png)]);
    expect([for (final each in all) each.error?.code], [null, null, 'too_many_attachments']);
    expect(server.intents, 1);
    await one.removeScreenshot('shot', all.first.value!.attachmentId);
    expect(server.asked.last, startsWith('DELETE '));
    expect(one.snapshot.value.answers['shot']!['attachmentIds'], hasLength(1));
  });

  test('a queue holds twenty, the oldest goes, and its session is told', () async {
    final (app, server) = await started();
    server.answers['/submit'] = (_) => HttpAnswer.none(HttpFailure.network);
    final sessions = <FeedbackSession>[];
    for (var i = 0; i < 21; i += 1) {
      final one = await session();
      sessions.add(one);
      expect((await one.submit()).status, SubmitStatus.pending);
    }
    await settle();
    expect(app.device.values.keys.where((key) => key.startsWith('submission-')), hasLength(20));
    expect(sessions.first.snapshot.value.status, FeedbackStatus.failed);
    expect(sessions[1].snapshot.value.status, FeedbackStatus.submitting);
    await app.clock.pass(const Duration(days: 8));
    await Inlet.flush();
    expect(app.device.values.keys.where((key) => key.startsWith('submission-')), isEmpty);
  });

  test('a refusal ends it, a 429 waits, and the server’s details lead to the question', () async {
    final (app, server) = await started();
    server.answers['/submit'] = (_) => jsonAnswer(429, {'error': {'code': 'rate_limited', 'message': 'slow'}}, retryAfter: '60');
    final one = await session();
    expect((await one.submit()).status, SubmitStatus.pending);
    server.answers['/submit'] = (_) => jsonAnswer(400, {'error': {'code': 'validation_failed', 'message': 'no', 'details': [{'questionId': 'words', 'code': 'answer_too_long', 'message': 'long'}, 5]}});
    await app.clock.pass(const Duration(seconds: 30));
    expect(server.asked.where((each) => each.endsWith('/submit')), hasLength(1));
    await app.clock.pass(const Duration(seconds: 40));
    final snapshot = one.snapshot.value;
    expect([snapshot.status, snapshot.pageIndex, snapshot.validation['words']!.code], [FeedbackStatus.editing, 1, 'answer_too_long']);
    expect(app.device.values.keys.where((key) => key.startsWith('submission-')), isEmpty);
    server.answers['/submit'] = (_) => jsonAnswer(410, {'error': {'code': 'intent_expired', 'message': 'gone'}});
    expect((await one.submit()).status, SubmitStatus.failed);
    expect(one.snapshot.value.status, FeedbackStatus.expired);
    server.answers.clear();
    expect((await one.submit()).status, SubmitStatus.accepted);
    expect(server.intents, 2);
  });

  test('answers of the wrong kind break nothing', () async {
    final (_, server) = await started();
    for (final body in [null, 'x', 3, <Object?>[], {'formVersion': 'x'}]) {
      server.answers['/form'] = (_) => jsonAnswer(200, body);
      expect((await Inlet.feedback.refreshForm()).error!.code, 'network_unavailable', reason: '$body');
    }
    // Of something in front of the server, and asked again.
    server.answers['/form'] = (_) => jsonAnswer(404, 'x');
    expect((await Inlet.feedback.refreshForm()).error!.code, 'network_unavailable');
    server.answers.clear();
    final one = (await Inlet.feedback.refreshForm()).value;
    expect(one, isNotNull);
    final made = await session();
    server.answers['/submission-intents'] = (_) => jsonAnswer(201, {'intentId': 1});
    expect((await made.submit()).error!.code, 'network_unavailable');
    server.answers['/submission-intents'] = (_) => jsonAnswer(201, 'x');
    expect((await made.addScreenshot('shot', png)).error!.code, 'network_unavailable');
    server.answers.clear();
    server.answers['/attachments'] = (_) => jsonAnswer(201, {'attachmentId': 4});
    expect((await made.addScreenshot('shot', png)).error!.code, 'network_unavailable');
    server.answers['/submit'] = (_) => jsonAnswer(200, {'ok': true});
    expect((await made.submit()).status, SubmitStatus.pending);
  });

  test('a form that is not published is kept, a lost connection asked again', () async {
    final (_, server) = await started();
    server.isOnline = false;
    expect((await Inlet.feedback.getForm()).error!.code, 'network_unavailable');
    server.isOnline = true;
    server.answers['/form'] = (_) => jsonAnswer(409, {'error': {'code': 'form_not_published', 'message': 'no'}});
    expect((await Inlet.feedback.createSession()).error!.code, 'form_not_published');
    server.answers.clear();
    expect((await Inlet.feedback.getForm()).error!.code, 'form_not_published');
    expect((await Inlet.feedback.refreshForm()).isOk, isTrue);
    expect((await Inlet.feedback.createSession(formVersion: 2)).error!.code, 'form_version_unknown');
    expect(server.asked.where((each) => each.endsWith('/form')), hasLength(3), reason: 'the refusal was kept');
  });

  test('beforeSend changes, drops or breaks, and what it returns is held to the bounds', () async {
    Map<String, Object?>? Function(Map<String, Object?>) hook = (payload) => {...payload, 'clientContext': {...payload['clientContext']! as Map<String, Object?>, 'more': 1}, 'extra': 'x'};
    final (_, server) = await started(feedback: FeedbackOptions(databaseId: 'fdb_one', clientContext: const {'level': 3}, identity: false, beforeSend: (payload) => hook(payload)));
    expect((await (await session()).submit()).status, SubmitStatus.accepted);
    expect(server.stored.values.single, {'formVersion': 1, 'answers': {'door': {'optionId': 'op_a'}}, 'clientContext': {'level': 3, 'more': 1}});
    hook = (_) => null;
    expect((await (await session()).submit()).error!.code, 'dropped_by_before_send');
    hook = (_) => throw StateError('Alice');
    expect((await (await session()).submit()).error!.code, 'before_send_failed');
    for (final broken in <Map<String, Object?>>[
      {'formVersion': 1, 'answers': {'door': DateTime(2000)}},
      {'formVersion': '1', 'answers': <String, Object?>{}},
      {'formVersion': 1, 'answers': 'none'},
      {'formVersion': 1, 'answers': <String, Object?>{}, 'clientContext': 'x'},
    ]) {
      hook = (_) => broken;
      expect((await (await session()).submit()).error!.code, 'before_send_failed', reason: '$broken');
    }
    hook = (payload) => {...payload, 'clientContext': {'x': 'é' * 8200}};
    expect((await (await session()).submit()).error!.code, 'client_context_too_large');
    expect(server.stored, hasLength(1));
  });

  test('a context too large, too deep or that is no JSON never leaves, and says which', () async {
    final (_, server) = await started();
    Object? nested(int levels) => levels == 1 ? <String, Object?>{} : {'x': nested(levels - 1)};
    for (final (context, code) in [
      ({'x': 'é' * 8200}, 'client_context_too_large'),
      ({'x': DateTime(2000)}, 'validation_failed'),
      (nested(65)! as Map<String, Object?>, 'validation_failed'),
    ]) {
      final one = (await Inlet.feedback.createSession(clientContext: context)).value!..setAnswer('door', {'optionId': 'op_a'});
      expect((await one.submit()).error!.code, code);
    }
    expect(server.stored, isEmpty);
    final one = (await Inlet.feedback.createSession(clientContext: nested(64)! as Map<String, Object?>)).value!..setAnswer('door', {'optionId': 'op_a'});
    expect((await one.submit()).status, SubmitStatus.accepted);
  });

  test('a picture does not leave after abandon, or after a screen is left with no submit under way', () async {
    for (final leave in [(FeedbackSession one) => one.abandon(), (FeedbackSession one) => one.dispose()]) {
      for (final isHeld in [false, true]) {
        final (_, server) = await started();
        final gate = Completer<void>();
        server.answers['/submission-intents'] = (ask) async {
          if (isHeld) await gate.future;
          server.answers.clear();
          return server.serve(ask);
        };
        final one = await session();
        final adding = one.addScreenshot('shot', png);
        leave(one);
        gate.complete();
        expect((await adding).error!.code, 'session_abandoned');
        expect(server.asked.where((each) => each.endsWith('/attachments')), isEmpty);
      }
    }
  });

  test('a refusal that names no question of the form is said', () async {
    final (_, server) = await started();
    server.answers['/submit'] = (_) => jsonAnswer(400, {'error': {'code': 'validation_failed', 'message': 'no', 'details': [{'path': 'clientContext', 'code': 'too_deep', 'message': 'deep'}]}});
    final one = await session();
    expect((await one.submit()).status, SubmitStatus.invalid);
    final snapshot = one.snapshot.value;
    expect([snapshot.status, snapshot.error?.code, snapshot.error?.details.single.code], [FeedbackStatus.editing, 'validation_failed', 'too_deep']);
    server.answers.clear();
    expect((await one.submit()).status, SubmitStatus.accepted);
    expect(one.snapshot.value.error, isNull);
  });

  test('more than five pictures over two questions is said, at next and at submit', () async {
    final (_, server) = await started();
    server.form = {
      'formVersion': 1,
      'pages': [{'elements': [for (final id in ['one', 'two']) {'id': id, 'type': 'screenshot', 'label': id, 'maxCount': 5}]}, {'elements': <Object?>[]}],
    };
    final one = await session(answered: false);
    for (var i = 0; i < 6; i += 1) {
      await one.addScreenshot(i < 3 ? 'one' : 'two', png);
    }
    expect(one.next(), isFalse);
    expect(one.snapshot.value.error?.details.single.code, 'too_many_attachments');
    expect((await one.submit()).status, SubmitStatus.invalid);
    expect(one.snapshot.value.error?.code, 'validation_failed');
  });

  test('setAnswer refuses at once what has not exactly one of the four shapes', () async {
    await started();
    final said = <String>[];
    final listening = Inlet.debugMessages.listen((message) => said.add(message.text));
    addTearDown(listening.cancel);
    final one = await session(answered: false);
    one.setAnswer('words', {'text': 'x'});
    one.setAnswer('words', {});
    one.setAnswer('words', {'value': 'x', 'optionId': 'y'});
    await settle();
    expect(one.snapshot.value.answers, isEmpty);
    expect(said.where((text) => text.startsWith('setAnswer')), hasLength(1));
  });

  test('a renewal inside submit that loses a picture fails the call, and the next sends without it', () async {
    final (app, server) = await started();
    final one = await session(retain: false);
    await one.addScreenshot('shot', png);
    await app.clock.pass(const Duration(minutes: 31));
    final result = await one.submit();
    expect([result.status, result.error?.code], [SubmitStatus.failed, 'screenshot_lost']);
    expect([one.snapshot.value.status, one.snapshot.value.screenshots['shot']!.lost, server.stored.length], [FeedbackStatus.failed, 1, 0]);
    expect((await one.submit()).status, SubmitStatus.accepted);
    expect((server.stored.values.single['answers']! as Map<String, Object?>).keys, ['door']);
  });

  test('what is dropped as older than seven days is said', () async {
    final device = FakeDevice();
    device.values['submission-gone-a-0000000000000000'] = jsonEncode({'intentId': 'i', 'token': 't', 'payload': {'formVersion': 1}, 'queuedAt': 0});
    final app = App(device: device);
    FeedbackServer(app);
    final said = <String>[];
    final listening = Inlet.debugMessages.listen((message) => said.add(message.text));
    addTearDown(listening.cancel);
    app.init(feedback: options);
    await settle();
    expect(device.values.keys.where((key) => key.startsWith('submission-')), isEmpty);
    expect(said.where((text) => text.contains('seven days')), hasLength(1));
  });

  test('a clock that jumped forward loses nothing that can be delivered, also after a restart', () async {
    final device = FakeDevice();
    final (app, server) = await started(device: device);
    server.answers['/submit'] = (_) => HttpAnswer.none(HttpFailure.network);
    expect((await (await session()).submit()).status, SubmitStatus.pending);
    app.kill();
    final (later, next) = await started(device: device, clock: app.clock..wall += 9 * 24 * 3600 * 1000);
    await Inlet.flush();
    await later.clock.pass(const Duration(minutes: 10));
    expect(next.stored, hasLength(1));
  });

  test('statuses have the codes of inlet-sdk', () {
    expect([for (final each in FeedbackStatus.values) each.code], ['editing', 'uploading', 'submitting', 'submitted', 'failed', 'expired']);
    expect([for (final each in SubmitStatus.values) each.code], ['accepted', 'duplicate', 'pending', 'invalid', 'failed']);
  });

  test('a disposed image is not one that is too large', () async {
    await started();
    final recorder = ui.PictureRecorder();
    ui.Canvas(recorder);
    final image = await recorder.endRecording().toImage(2, 2);
    image.dispose();
    final one = await session();
    expect((await one.addScreenshot('shot', image)).error!.code, 'unreadable_image');
    expect(one.snapshot.value.screenshots['shot']!.uploads, isEmpty);
  });

  test('a screen that is left keeps no picture once the submission is queued', () async {
    for (final leaveFirst in [true, false]) {
      final (_, server) = await started();
      server.answers['/submit'] = (_) => HttpAnswer.none(HttpFailure.network);
      final one = await session();
      await one.addScreenshot('shot', png);
      expect(one.retainedForTest, 1);
      final sending = one.submit();
      if (leaveFirst) one.dispose();
      await sending;
      if (!leaveFirst) one.dispose();
      expect(one.retainedForTest, 0, reason: '$leaveFirst');
    }
  });

  test('a forget takes the installation out of what waits, and no toString or message holds a word', () async {
    final (app, server) = await started(analytics: const AnalyticsOptions(databaseId: 'adb_one'));
    final said = <String>[];
    final listening = Inlet.debugMessages.listen((message) => said.add('$message ${message.error}'));
    addTearDown(listening.cancel);
    server.answers['/submit'] = (_) => jsonAnswer(400, {'error': {'code': 'invalid', 'message': 'no'}});
    final one = await session();
    one.setAnswer('words', {'value': 'Alice'});
    server.isOnline = false;
    final first = await one.submit();
    expect(first.status, SubmitStatus.failed);
    server.isOnline = true;
    server.answers['/submit'] = (_) => HttpAnswer.none(HttpFailure.network);
    final two = await session();
    two.setAnswer('words', {'value': 'Alice'});
    final result = await two.submit();
    Inlet.analytics.setEnabled(false, forget: true);
    await settle();
    final kept = app.device.values.entries.where((entry) => entry.key.startsWith('submission-')).map((entry) => entry.value).join();
    expect(kept, contains('Alice'));
    expect(kept, isNot(contains('installationId')));
    final snapshot = two.snapshot.value;
    expect('$snapshot ${snapshot.page} ${snapshot.answers.keys} ${two.snapshot} $two $result $said ${jsonEncode(said)}', isNot(contains('Alice')));
  });

  test('before init, and under a test, every future ends', () async {
    Inlet.restartForTest(null);
    expect((await Inlet.feedback.getForm()).error!.code, 'client_closed');
    Inlet.init(baseUrl: 'https://inlet.example', publishableKey: 'ipk_x', release: const InletRelease('1'), feedback: options);
    final one = (await Inlet.feedback.createSession()).value!;
    expect(one.snapshot.value.page.elements, isEmpty);
    expect((await one.submit()).status, SubmitStatus.failed);
    await Inlet.flush();
    await Inlet.close();
  });
}
