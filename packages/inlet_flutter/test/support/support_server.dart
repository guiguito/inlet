import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import 'app.dart';

/// One conversation as the server keeps it.
final class Kept {
  Kept(this.id, this.number, this.owner, this.subject, this.continues);

  final String id;
  final int number;
  String owner;
  final String subject;
  final String? continues;
  String state = 'open';
  bool isClosed = false;
  bool isHeld = false;
  int epoch = 1;
  int read = 0;
  String? mergedInto;
  Map<String, Object?>? rating;
  final entries = <Map<String, Object?>>[];
}

final class _Device {
  _Device(this.id, this.secret);

  final String id;
  String secret;
  bool wasUsed = false;
  String? claimedBy;
}

final class _Refusal implements Exception {
  _Refusal(this.status, this.code, [this.retryAfter]);

  final int status;
  final String code;
  final int? retryAfter;
}

typedef Asked = ({String method, String path, Map<String, String> headers, Object? body});

/// An Inlet in memory for the support tests, as packages/godot/tests/fake_support.gd: the client routes of Customer Support 7.1, with
/// what a client can meet there. A first message repeated without a proof, claims, an ended secret, merges, closed conversations,
/// blocks, limits, and fields that are refused.
final class SupportServer {
  SupportServer(this.app) {
    app.platform.answer = serve;
  }

  static const _opening = {'messageId', 'text', 'subject', 'email', 'name', 'context', 'attributes', 'userId', 'sessionId', 'installationId', 'attachmentIds'};
  static const _onlyAnOpening = {'subject', 'email', 'name'};

  final App app;
  List<String> capabilities = ['support'];
  bool isOff = false;

  /// Stores what arrives and loses the answer, for this many requests that write.
  int losesAnswers = 0;
  bool requiresTokens = false;

  /// SU-041.
  bool isHolding = false;
  bool refusesImages = false;
  final blocked = <String>{};
  final asked = <Asked>[];
  final conversations = <Kept>[];
  final uploads = <({String id, String owner, int at})>[];
  final usedUploads = <String>{};
  final files = <String, List<int>>{};
  final stored = <({String owner, String messageId, String content, String conversation, Map<String, Object?> entry, String? continues, Map<String, Object?> body})>[];
  final _devices = <_Device>[];

  /// Used once each, for a request whose path ends so.
  final next = <String, HttpAnswer>{};

  /// In place of every answer.
  HttpAnswer? always;

  /// Holds back what the server says, once it has dealt with it.
  Future<void> Function(Asked asked)? travel;
  int signature = 1;
  Map<String, int> polls = {'shownSeconds': 5, 'foregroundSeconds': 60};
  int _count = 0;

  String token(String user, {int lasts = 3600}) {
    final claims = jsonEncode(['prj_1', user, null, null, app.clock.now() ~/ 1000 + lasts]);
    return 'iut_${base64Url.encode(utf8.encode(claims)).replaceAll('=', '')}.sig$signature';
  }

  List<Asked> to(String method, String end) => [for (final one in asked) if (one.method == method && one.path.split('?').first.endsWith(end)) one];
  int get reads => asked.where((one) => one.method == 'GET').length;
  List<String> get texts => [for (final one in conversations) for (final entry in one.entries) '${entry['text']}'];
  List<String> get secrets => [for (final one in _devices) one.secret];

  void endSecrets() {
    for (final one in _devices) {
      one.secret = 'isp_ended';
    }
  }

  void reply(String id, String text, {String state = 'answered', List<Map<String, Object?>> attachments = const []}) {
    final one = _end(id)!;
    one.entries.add({
      'id': _id('ent'), 'position': one.entries.length + 1, 'kind': 'reply', 'at': app.clock.iso(), 'text': text, 'markdown': text,
      'author': 'Sam', 'messageId': null, 'attachments': attachments,
    });
    one.state = state;
  }

  void solve(String id) {
    final one = _end(id)!..state = 'solved';
    one.rating = {'solution': app.clock.iso(), 'canRate': true, 'answer': null, 'comment': null};
  }

  void merge(String from, String into) {
    final (source, target) = (_end(from)!, _end(into)!);
    final all = [...source.entries, ...target.entries];
    target.entries
      ..clear()
      ..addAll([for (final (at, entry) in all.indexed) {...entry, 'position': at + 1}]);
    target.epoch += 1;
    source.mergedInto = target.id;
  }

  Future<HttpAnswer> serve(HttpAsk ask) async {
    final path = ask.url.path;
    if (path == '/v1/health') return isOff ? HttpAnswer.none(HttpFailure.network) : jsonAnswer(200, {'capabilities': capabilities});
    final isForm = ask.headers['Content-Type']?.startsWith('multipart') ?? false;
    final bytes = [for (final part in ask.body) ...part];
    final one = (
      method: ask.method,
      path: '${path.split('/client').last}${ask.url.hasQuery ? '?${ask.url.query}' : ''}',
      headers: ask.headers,
      body: isForm ? latin1.decode(bytes) : bytes.isEmpty ? null : jsonDecode(utf8.decode(bytes)),
    );
    asked.add(one);
    if (isOff) return HttpAnswer.none(HttpFailure.network);
    HttpAnswer answer;
    final given = next.keys.where(path.endsWith).firstOrNull;
    if (always case final odd?) {
      answer = odd;
    } else if (given != null) {
      answer = next.remove(given)!;
    } else {
      try {
        final said = _route(one);
        answer = said is List<int>
            ? HttpAnswer(200, headers: const {'content-type': 'image/webp'}, bytes: Uint8List.fromList(said))
            : said == null
            ? HttpAnswer(204)
            : jsonAnswer(one.method == 'GET' ? 200 : 201, said);
        if (one.method == 'POST' && losesAnswers > 0) {
          losesAnswers -= 1;
          answer = HttpAnswer.none(HttpFailure.network);
        }
      } on _Refusal catch (no) {
        answer = jsonAnswer(no.status, {'error': {'code': no.code, 'message': no.code}}, retryAfter: no.retryAfter == null ? null : '${no.retryAfter}');
      }
    }
    await travel?.call(one);
    return answer;
  }

  Object? _route(Asked one) {
    final owner = _proof(one.headers);
    final parts = Uri.parse(one.path).pathSegments;
    final cursor = Uri.parse(one.path).queryParameters['cursor'] ?? '';
    final isGet = one.method == 'GET';
    if (parts.first == 'uploads') return _upload(one, owner);
    if (parts.first == 'attachments') {
      final isTheirs = conversations.any((each) => each.owner == owner && each.entries.any((entry) => (entry['attachments']! as List<Object?>).any((file) => (file! as Map<String, Object?>)['id'] == parts[1])));
      return isTheirs && files[parts[1]] != null ? files[parts[1]] : throw _Refusal(404, 'attachment_not_found');
    }
    final body = one.body is Map<String, Object?> ? one.body! as Map<String, Object?> : <String, Object?>{};
    if (parts.length == 1) return isGet ? _list(owner, cursor) : _open(owner, body);
    if (isGet) return _read(owner, parts[1], cursor);
    if (parts[2] == 'messages') return _send(owner, parts[1], body);
    final there = _own(owner, parts[1]) ?? (throw _Refusal(404, 'conversation_not_found'));
    if (parts[2] == 'rating') {
      final rating = there.rating;
      if (rating == null || rating['solution'] != body['solution']) throw _Refusal(409, 'rating_closed');
      there.rating = {...rating, 'answer': body['answer'], 'comment': body['comment']};
      if (body['answer'] == 'no') there.state = 'open';
      return {'conversation': _view(there)};
    }
    final position = body['position']! as int;
    if (position > there.read) there.read = position;
    return null;
  }

  /// Whose request it is; empty for nobody known.
  String _proof(Map<String, String> headers) {
    final given = headers['Inlet-User-Token'];
    if (given == null && requiresTokens) throw _Refusal(401, 'user_token_required');
    String? user;
    if (given != null) {
      final claims = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(given.split('.').first.substring(4))))) as List<Object?>;
      if (!given.endsWith('sig$signature') || app.clock.now() >= (claims[4]! as int) * 1000) throw _Refusal(401, 'user_token_invalid');
      user = 'u:${claims[1]}';
    }
    final secret = headers['Inlet-Participant'];
    if (secret == null) return user ?? '';
    for (final device in _devices) {
      if (device.secret != secret || (device.claimedBy != null && device.claimedBy != user)) continue;
      device.wasUsed = true;
      if (user == null) return device.id;
      _claim(device, user);
      return user;
    }
    throw _Refusal(401, 'participant_invalid');
  }

  void _claim(_Device device, String owner) {
    for (final one in conversations) {
      if (one.owner == device.id) one.owner = owner;
    }
    for (var at = 0; at < stored.length; at += 1) {
      final one = stored[at];
      if (one.owner == device.id) stored[at] = (owner: owner, messageId: one.messageId, content: one.content, conversation: one.conversation, entry: one.entry, continues: one.continues, body: one.body);
    }
    for (var at = 0; at < uploads.length; at += 1) {
      if (uploads[at].owner == device.id) uploads[at] = (id: uploads[at].id, owner: owner, at: uploads[at].at);
    }
    device.claimedBy = owner;
  }

  _Device _newDevice() {
    final device = _Device(_id('dev'), 'isp_secret${_id('x')}');
    _devices.add(device);
    return device;
  }

  static void _check(Map<String, Object?> body, {required bool isOpening}) {
    if (body.keys.any((field) => !_opening.contains(field) || (!isOpening && _onlyAnOpening.contains(field)))) throw _Refusal(400, 'unknown_field');
    if (body['text'] is! String || body['messageId'] is! String) throw _Refusal(400, 'validation_failed');
  }

  static String _contentOf(Map<String, Object?> body) =>
      jsonEncode([body['text'], body['subject'], body['email'], body['name'], [...?(body['attachmentIds'] as List<Object?>?)]]);

  Map<String, Object?> _open(String proven, Map<String, Object?> body) {
    _check(body, isOpening: true);
    var owner = proven;
    String? secret;
    final content = 'opening${_contentOf(body)}';
    for (final one in stored.toList()) {
      if (one.messageId != body['messageId']) continue;
      if (one.owner != owner) {
        final lost = _devices.where((device) => device.id == one.owner && !device.wasUsed && device.claimedBy == null).firstOrNull;
        if (lost == null || one.content != content) continue;
        if (owner.isNotEmpty) {
          _claim(lost, owner);
        } else {
          owner = lost.id;
          secret = lost.secret = 'isp_again${_id('x')}';
        }
      }
      if (one.content != content) throw _Refusal(409, 'message_id_reused');
      return {'conversation': _view(_end(one.conversation)!), 'entry': one.entry, 'participantSecret': secret};
    }
    if (blocked.contains(owner)) throw _Refusal(403, 'support_blocked');
    if (owner.isEmpty) {
      final device = _newDevice();
      owner = device.id;
      secret = device.secret;
    }
    final begun = _begin(owner, body, null);
    final entry = _writeTo(owner, begun, body, content);
    conversations.add(begun);
    return {'conversation': _view(begun), 'entry': entry, 'participantSecret': secret};
  }

  Kept _begin(String owner, Map<String, Object?> body, String? continues) =>
      Kept(_id('cnv'), conversations.length + 1, owner, '${body['subject'] ?? '${body['text']}'.split('\n').first}', continues)
        ..isHeld = isHolding && owner.startsWith('dev');

  Map<String, Object?> _writeTo(String owner, Kept to, Map<String, Object?> body, String content) {
    final ids = [...?(body['attachmentIds'] as List<Object?>?)].cast<String>();
    for (final id in ids) {
      if (!uploads.any((one) => one.id == id && one.owner == owner && app.clock.now() - one.at < 3600000) || usedUploads.contains(id)) throw _Refusal(404, 'attachment_not_found');
    }
    final shown = <Map<String, Object?>>[];
    if (!to.isHeld) {
      usedUploads.addAll(ids);
      shown.addAll([for (final id in ids) {'id': id, 'name': 'x', 'type': 'image/webp', 'bytes': 3, 'width': 1, 'height': 1}]);
    }
    final entry = {
      'id': _id('ent'), 'position': to.entries.length + 1, 'kind': 'message', 'at': app.clock.iso(), 'text': body['text'], 'markdown': null,
      'author': null, 'messageId': body['messageId'], 'attachments': shown,
    };
    to.entries.add(entry);
    to.state = 'open';
    stored.add((owner: owner, messageId: '${body['messageId']}', content: content, conversation: to.id, entry: entry, continues: to.continues, body: body));
    return entry;
  }

  Map<String, Object?> _send(String owner, String id, Map<String, Object?> body) {
    _check(body, isOpening: false);
    if (owner.isEmpty) throw _Refusal(404, 'conversation_not_found');
    for (final one in stored) {
      if (one.messageId != body['messageId'] || one.owner != owner) continue;
      return {'conversation': _view(_end(one.conversation)!), 'entry': one.entry, 'continues': one.continues};
    }
    if (blocked.contains(owner)) throw _Refusal(403, 'support_blocked');
    var there = _own(owner, id) ?? (throw _Refusal(404, 'conversation_not_found'));
    String? continues;
    if (there.isClosed) {
      continues = there.id;
      there = _begin(owner, body, continues);
      conversations.add(there);
    }
    final entry = _writeTo(owner, there, body, _contentOf(body));
    return {'conversation': _view(there), 'entry': entry, 'continues': continues};
  }

  Map<String, Object?>? _upload(Asked one, String proven) {
    if (one.method == 'DELETE') return null;
    if (refusesImages && !proven.startsWith('u:')) throw _Refusal(429, 'rate_limit_exceeded', 600);
    final device = proven.isEmpty ? _newDevice() : null;
    final upload = (id: _id('sat'), owner: device?.id ?? proven, at: app.clock.now());
    uploads.add(upload);
    return {'attachment': {'id': upload.id, 'name': 'x', 'width': 1, 'height': 1}, 'participantSecret': device?.secret};
  }

  Kept? _end(String id) {
    final one = conversations.where((one) => one.id == id).firstOrNull;
    final into = one?.mergedInto;
    return into == null ? one : _end(into);
  }

  Kept? _own(String owner, String id) {
    final one = _end(id);
    return owner.isNotEmpty && one?.owner == owner ? one : null;
  }

  Map<String, Object?> _view(Kept one) => {
    'id': one.id, 'number': one.number, 'subject': one.subject, 'state': one.state, 'writable': !one.isClosed && !blocked.contains(one.owner),
    'createdAt': '2026-12-29T10:00:00.000Z', 'unread': one.entries.where((entry) => entry['kind'] == 'reply' && (entry['position']! as int) > one.read).length,
    'continues': one.continues, 'lastEntry': one.entries.lastOrNull, 'rating': one.rating,
  };

  Map<String, Object?> _list(String owner, String cursor) {
    final list = {
      'canWrite': !blocked.contains(owner),
      'conversations': [for (final one in conversations.reversed) if (owner.isNotEmpty && one.owner == owner && one.mergedInto == null) _view(one)],
    };
    final now = 'c${jsonEncode(list).hashCode}';
    return cursor == now ? {'notModified': true, 'polls': polls} : {...list, 'cursor': now, 'polls': polls};
  }

  Map<String, Object?> _read(String owner, String id, String cursor) {
    final one = _own(owner, id) ?? (throw _Refusal(404, 'conversation_not_found'));
    final now = '${one.epoch}.${one.entries.length}.${jsonEncode(_view(one)).hashCode}';
    if (cursor == now) return {'notModified': true, 'polls': polls};
    final before = cursor.split('.');
    final isWhole = before.first != '${one.epoch}';
    return {
      'cursor': now, 'restart': isWhole, 'polls': polls, 'conversation': _view(one),
      'entries': one.entries.skip(isWhole ? 0 : int.parse(before[1])).toList(), 'more': false,
    };
  }

  String _id(String prefix) => '${prefix}_${_count += 1}';
}

/// A run of the application with the support module, beside [server].
extension SupportRun on App {
  void support(SupportOptions options, {String? userId, InletRelease? release = const InletRelease('1.0.0'), Future<InletRelease> Function()? readRelease}) =>
      init(support: options, userId: userId, release: readRelease == null ? release : null, readRelease: readRelease);
}
