// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show compute;

import 'json.dart';
import 'platform.dart';
import 'text.dart';

/// What a server said, or why nobody did.
final class Answer {
  const Answer(this.status, {this.reason = '', this.body, required this.bytes, this.mediaType = '', this.retryAfter = Duration.zero});

  /// 0 when there is none, with a [reason]. Look at it first.
  final int status;

  /// `network` or `timeout`, else empty.
  final String reason;

  /// What the JSON says; null when it says nothing.
  final Object? body;
  final Uint8List bytes;

  /// What the bytes are said to be, in lower case and without its parameters.
  final String mediaType;
  final Duration retryAfter;

  bool get isOk => status >= 200 && status < 300;
}

/// The one transport (FL-030, FL-031): the key, the sender and the words that a wrong address or a missing permission need.
final class Client {
  Client(this._platform, {required void Function(String) sayPlainly}) : _sayPlainly = sayPlainly;

  static const health = '/v1/health';

  /// As in the other SDKs.
  static const timeout = Duration(seconds: 20);

  /// Reading more than this is another isolate's work, where there is one (9.5).
  static const _much = 64 * 1024;

  final InletPlatform _platform;
  final void Function(String) _sayPlainly;
  String _baseUrl = '';
  String _key = '';
  bool _isOpen = false;

  /// It has answered, or why it does not was said.
  bool _isExplained = false;
  bool _isHealthAsked = false;
  Future<void>? _askingHealth;
  bool _isPermissionAsked = false;
  int _failures = 0;
  final _open = <HttpAsk>{};

  /// Without this it answers `network` at once, as under a test.
  void open(String baseUrl, String key) {
    _baseUrl = baseUrl;
    _key = key;
    _isOpen = true;
  }

  /// What is on its way ends as `network`. That of a client begun since goes on.
  void close() {
    _isOpen = false;
    for (final ask in _open.toList()) {
      ask.cancel?.call();
    }
  }

  /// AN-225: ends what is on its way with an installation in it, such as a body that a connection has not taken yet. What it held waits
  /// here without it, and goes again: the server knows its ID, should it have come after all.
  void endWhatCarriesAnInstallation() {
    for (final ask in _open.toList()) {
      final isJson = ask.headers['Content-Type'] == Body.jsonType;
      if (isJson && ask.body.any((part) => utf8.decode(part, allowMalformed: true).contains('"installationId"'))) ask.cancel?.call();
    }
  }

  /// Always ends, within [timeout], and never in an error. [headers] are the three proofs alone, `X-Inlet-Intent-Token`,
  /// `Inlet-Participant` and `Inlet-User-Token`: a page may send no others (FD-015).
  Future<Answer> send(
    String method,
    String path, {
    Map<String, String> headers = const {},
    Body? body,
    Duration timeout = Client.timeout,
    void Function(double)? onProgress,
  }) async {
    if (!_isOpen) return _nothing('network');
    final ask = _ask(method, path, headers, body, timeout, onProgress);
    _open.add(ask);
    final answer = await _platform.send(ask);
    _open.remove(ask);
    if (!_isOpen) return _nothing('network');
    return _read(answer, path);
  }

  /// The web, as the page is hidden: a request that outlives it. Null when it was not sent, and what it held waits.
  Future<Answer>? sendAndLeave(String path, Body body, {Map<String, String> headers = const {}}) =>
      _isOpen ? _platform.sendAndLeave(_ask('POST', path, headers, body, timeout, null))?.then((answer) => _read(answer, path)) : null;

  HttpAsk _ask(String method, String path, Map<String, String> headers, Body? body, Duration timeout, void Function(double)? onProgress) => HttpAsk(
    method,
    Uri.parse('$_baseUrl$path'),
    headers: {
      if (path != health) 'Authorization': 'Bearer $_key',
      'Content-Type': ?body?.type,
      for (final MapEntry(:key, :value) in headers.entries) key: value.replaceAll(RegExp('[\u0000-\u001F\u007F]'), ''),
    },
    body: body?.parts ?? const [],
    timeout: timeout,
    onProgress: onProgress,
  );

  Future<Answer> _read(HttpAnswer answer, String path) async {
    switch (answer.failure) {
      case null:
        final type = (answer.headers['content-type'] ?? '').toLowerCase();
        final isJson = type.contains('json');
        final seconds = int.tryParse(answer.headers['retry-after'] ?? '') ?? 0;
        final body = !isJson ? null : answer.bytes.length > _much ? await compute(readJsonBytes, answer.bytes) : readJsonBytes(answer.bytes);
        if (path == health) _hearHealth(answer.status, body);
        if (_isAnothers(answer.status, body)) {
          await _askWhetherItIsInlet();
          _neverAnswered();
          return _nothing('network');
        }
        _isExplained = true;
        _sayWhatWasRefused(answer.status, body, path);
        return Answer(
          answer.status,
          body: body,
          bytes: answer.bytes,
          mediaType: type.split(';').first.trim(),
          // Past a day it is a mistake.
          retryAfter: Duration(seconds: seconds.clamp(0, 86400)),
        );
      case HttpFailure.timeout:
        _neverAnswered();
        return _nothing('timeout');
      case HttpFailure.redirect:
        _redirected();
      case HttpFailure.unclear:
        await _askWhetherItIsInlet();
        _neverAnswered();
      case HttpFailure.network:
        await _askForPermission();
        _neverAnswered();
    }
    return _nothing('network');
  }

  /// Inlet refuses with a code of its own. A 4xx without one is of something in front of it — a proxy while it starts, a network that
  /// asks to sign in — and no answer: whoever took it for one would drop what waits. But a `413`, since the same would be too large each
  /// time, and a `429`, which only asks to wait.
  static bool _isAnothers(int status, Object? body) =>
      status >= 400 && status < 500 && status != 413 && status != 429 &&
      switch (body) {
        {'error': {'code': String()}} => false,
        _ => true,
      };

  /// FL-016: a key or a database, without which nothing ever arrives. What else is refused is the module's to tell.
  void _sayWhatWasRefused(int status, Object? body, String path) {
    if (body case {'error': {'code': final String code}}) {
      if (status == 401 && const {'unauthenticated', 'invalid_api_key', 'revoked_api_key'}.contains(code)) {
        _sayPlainly('the server refused publishableKey. Is it a key of this Inlet that nobody revoked?');
      } else if (code.endsWith('_database_inaccessible') || code.endsWith('_database_not_found')) {
        _sayPlainly('the server has no database ${path.split('/').elementAtOrNull(3)} for this publishableKey.');
      }
    }
  }

  static Answer _nothing(String reason) => Answer(0, reason: reason, bytes: Uint8List(0));

  void _redirected() {
    _isExplained = true;
    _sayPlainly('$_baseUrl answers with a redirect, which is not followed. Give the final address as baseUrl.');
  }

  void _neverAnswered() {
    _failures += 1;
    if (!_isExplained && _failures >= 3) _sayPlainly('$_baseUrl has not answered yet. Is it the address of your Inlet?');
  }

  /// FL-007: an address that answers, and is not Inlet's. One that starts, or asks to wait, says nothing of what it is.
  void _hearHealth(int status, Object? body) {
    if (_isExplained || status == 429 || status >= 500) return;
    _isExplained = true;
    if (body case {'capabilities': List<Object?>()} when status == 200) return;
    _sayPlainly('$_baseUrl answered $status, but not as an Inlet does. Give the address without /v1 or a path.');
  }

  /// `/v1/health` tells what a refusal that is none of Inlet's, or a browser that says nothing, does not. FL-031: a browser tells a
  /// redirect for a request without headers of its own.
  Future<void> _askWhetherItIsInlet() async {
    if (_isHealthAsked || _isExplained) return;
    await (_askingHealth ??= _askHealth().whenComplete(() => _askingHealth = null));
  }

  Future<void> _askHealth() async {
    final answer = await _platform.send(HttpAsk('GET', Uri.parse('$_baseUrl$health')));
    // Without a network it says nothing: the next failure asks again.
    _isHealthAsked = answer.failure == null || answer.failure == HttpFailure.redirect;
    if (answer.failure == HttpFailure.redirect) _redirected();
    if (answer.failure == null) _hearHealth(answer.status, readJsonBytes(answer.bytes));
  }

  /// FL-003.
  Future<void> _askForPermission() async {
    if (_isPermissionAsked || _isExplained) return;
    _isPermissionAsked = true;
    if (await _platform.mayUseNetwork()) return;
    _isExplained = true;
    _sayPlainly(_platform.os.platform == 'macos'
        ? 'the application may not use the network. Add com.apple.security.network.client to macos/Runner/Release.entitlements and DebugProfile.entitlements.'
        : 'the application may not use the network. Add <uses-permission android:name="android.permission.INTERNET"/> to android/app/src/main/AndroidManifest.xml.');
  }
}

/// What a request carries, with its type.
final class Body {
  Body._(this.type, this.parts);

  static const jsonType = 'application/json';

  /// Of a value that JSON has words for: check it with `writeJson` before, where an application gave it.
  factory Body.json(Object? value) => Body.text(writeJson(value) ?? 'null');

  /// Of JSON that is written already.
  factory Body.text(String json) => Body._(jsonType, [utf8.encode(json)]);

  /// A form of fields and one file.
  factory Body.form(Map<String, String> fields, {required String name, required String filename, required String mediaType, required Uint8List bytes}) {
    final boundary = 'inlet-${uuidV4()}';
    String quoted(String text) => text.replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll('"', '%22');
    final head = StringBuffer();
    for (final MapEntry(:key, :value) in fields.entries) {
      head.write('--$boundary\r\nContent-Disposition: form-data; name="${quoted(key)}"\r\n\r\n$value\r\n');
    }
    head.write('--$boundary\r\nContent-Disposition: form-data; name="${quoted(name)}"; filename="${quoted(filename)}"\r\n');
    head.write('Content-Type: $mediaType\r\n\r\n');
    return Body._('multipart/form-data; boundary=$boundary', [utf8.encode('$head'), bytes, utf8.encode('\r\n--$boundary--\r\n')]);
  }

  final String type;
  final List<Uint8List> parts;

  int get length => parts.fold(0, (sum, part) => sum + part.length);
}
