import 'dart:async';
import 'dart:convert';

import 'package:inlet_flutter/src/core/platform.dart';

import 'app.dart';

/// The routes of a feedback database, with the rules of an intent: one submission each, the same answer to the same again.
final class FeedbackServer {
  FeedbackServer(this.app, {this.form}) {
    app.platform.answer = serve;
  }

  final App app;
  Map<String, Object?>? form;

  /// Stored, by intent, with the database of the address.
  final stored = <String, Map<String, Object?>>{};
  final storedIn = <String, String>{};
  final expired = <String>{};

  /// The answer of a submission is lost, though it is stored.
  bool isAnswerLost = false;
  bool isOnline = true;

  /// In place of the answer to a request whose path ends so.
  final answers = <String, FutureOr<HttpAnswer> Function(HttpAsk ask)>{};
  int intents = 0;
  int attachments = 0;

  /// How long the intents live.
  Duration lifetime = const Duration(minutes: 30);

  static Map<String, Object?> wholeForm({int maxFileBytes = 10 * 1024 * 1024, int maxCount = 2}) => {
    'feedbackDatabaseId': 'fdb_one', 'formVersionId': 'fv_1', 'formVersion': 1, 'publishedAt': '2026-12-01T00:00:00Z',
    'pages': [
      {'id': 'pg_1', 'elements': [{'id': 'door', 'type': 'choice', 'label': 'Door', 'required': true, 'selection': 'single', 'options': [{'id': 'op_a', 'label': 'a'}]}]},
      {'id': 'pg_2', 'elements': [
        {'id': 'words', 'type': 'text', 'label': 'Words', 'maxLength': 200, 'multiline': true},
        {'id': 'shot', 'type': 'screenshot', 'label': 'Shot', 'maxCount': maxCount, 'maxFileBytes': maxFileBytes, 'acceptedMediaTypes': ['image/png', 'image/jpeg']},
      ]},
    ],
  };

  Future<HttpAnswer> serve(HttpAsk ask) async {
    if (!isOnline) return HttpAnswer.none(HttpFailure.network);
    final parts = ask.url.pathSegments;
    final path = ask.url.path;
    for (final MapEntry(:key, :value) in answers.entries) {
      if (path.endsWith(key)) return await value(ask);
    }
    if (path.endsWith('/form')) return jsonAnswer(200, form ?? wholeForm());
    if (path.endsWith('/submission-intents')) {
      intents += 1;
      return jsonAnswer(201, {'intentId': 'int_$intents', 'token': 'tok_$intents', 'formVersion': 1, 'expiresAt': DateTime.fromMillisecondsSinceEpoch(app.clock.now()).add(lifetime).toUtc().toIso8601String()});
    }
    final intent = parts[parts.indexOf('submission-intents') + 1];
    if (path.endsWith('/attachments')) {
      if (expired.contains(intent)) return jsonAnswer(410, {'error': {'code': 'intent_expired', 'message': 'gone'}});
      attachments += 1;
      return jsonAnswer(201, {'attachmentId': 'att_${intent}_$attachments', 'mediaType': 'image/webp', 'width': 1, 'height': 1, 'bytes': 9});
    }
    if (ask.method == 'DELETE') return HttpAnswer(204);
    final again = stored.containsKey(intent);
    if (!again) {
      if (expired.contains(intent)) return jsonAnswer(410, {'error': {'code': 'intent_expired', 'message': 'gone'}});
      stored[intent] = jsonDecode(utf8.decode(ask.body.expand((part) => part).toList())) as Map<String, Object?>;
      storedIn[intent] = parts[2];
    }
    if (isAnswerLost) return HttpAnswer.none(HttpFailure.network);
    return jsonAnswer(again ? 200 : 201, {'submissionId': 'sub_$intent', 'status': again ? 'duplicate' : 'accepted', 'formVersion': 1, 'createdAt': '2026-12-29T10:00:00Z'});
  }

  /// The paths asked for.
  List<String> get asked => [for (final ask in app.platform.asked) '${ask.method} ${ask.url.path}'];
}
