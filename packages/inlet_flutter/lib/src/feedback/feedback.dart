import 'dart:async';
import 'dart:convert';
import 'dart:math' show min;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart' show ValueListenable, visibleForTesting;

import '../config/answer.dart' show frozen;
import '../core/client.dart';
import '../core/core.dart';
import '../core/json.dart';
import '../core/late_notifier.dart';
import '../core/module.dart';
import '../core/pacer.dart';
import '../core/store.dart';
import '../core/text.dart';
import 'answer_rules.dart';
import 'pictures.dart';
import 'types.dart';

export 'types.dart';

part 'feedback_session.dart';

/// The options of `Inlet.feedback`.
final class FeedbackOptions extends ModuleOptions {
  /// Targets the feedback database with the ID [databaseId], which begins with `fdb_`.
  const FeedbackOptions({
    required super.databaseId,
    this.clientContext = const {},
    this.beforeSend,
    this.identity = true,
    this.timeout = const Duration(seconds: 20),
  });

  /// Added to every submission.
  final Map<String, Object?> clientContext;

  /// Gets what is about to be kept and sent, as `formVersion`, `answers` and `clientContext`, and gives it back, changed or not,
  /// or null to drop it (FL-015). What it gives is held to the same bounds.
  final Map<String, Object?>? Function(Map<String, Object?> payload)? beforeSend;

  /// Whether a submission carries the session, the user and, while analytics is on, the installation (FR-204).
  final bool identity;

  /// How long one request may take, uploads excepted.
  final Duration timeout;
}

/// What people answer to a form of the team. See `Inlet.feedback`.
abstract final class InletFeedback {
  /// The active published form, asked for once. A refusal, as `form_not_published`, is kept as well; [refreshForm] asks again.
  Future<FeedbackResult<PublishedForm>> getForm();

  /// [getForm] anew, for an application that outlives a publication.
  Future<FeedbackResult<PublishedForm>> refreshForm();

  /// One person's pass through the form. It costs nothing on the server before a picture or `submit`. [clientContext] is added to
  /// the options'. With [retainScreenshotBytes] false, a picture whose upload ran out is counted as lost rather than sent again.
  Future<FeedbackResult<FeedbackSession>> createSession({int? formVersion, Map<String, Object?>? clientContext, bool retainScreenshotBytes = true});

  /// Sends what waits, and ends when all has left or cannot, or [timeout] is over.
  Future<void> flush({Duration timeout});
}

const _submission = 'submission';
/// FR-201, FR-202.
const _mostWaiting = 20;
const _oldest = Duration(days: 7);
/// A picture on a slow line.
const _uploadTimeout = Duration(seconds: 120);

/// A finalization that waits for the server, on the device until it is answered.
final class _Entry {
  _Entry(this.key, this.intentId, this.token, this.payload, this.identity, this.queuedAt, this.databaseId, {required this.isOwn});

  final String key;
  final String intentId;
  final String token;
  final Map<String, Object?> payload;
  final Map<String, Object?> identity;
  int queuedAt;
  final String databaseId;

  /// Written by this run, so that no other sends it.
  final bool isOwn;
  void Function(SubmitResult)? onAnswer;
  final waiters = <Completer<SubmitResult>>[];
}

/// The module behind [InletFeedback].
final class FeedbackModule extends InletModule<FeedbackOptions> implements InletFeedback {
  /// By `Inlet` alone.
  FeedbackModule(super.core) : super(name: 'feedback', prefix: 'fdb_');

  late final Pacer _pacer = Pacer(core.clock);
  final _queue = <_Entry>[];
  final _opened = Completer<bool>();
  /// What ends each thing a session awaits, as `close` is called.
  final _awaited = <void Function()>{};
  _Entry? _inFlight;
  Future<void>? _draining;
  bool _isArmed = false;
  FeedbackResult<PublishedForm>? _form;
  Future<FeedbackResult<PublishedForm>>? _reading;

  static const _closed = FeedbackError('client_closed', 'This module has not started, or was closed.');

  // --- What an application calls ---

  @override
  Future<FeedbackResult<PublishedForm>> getForm() => _public('getForm', () async => _form ?? await _readForm(join: true));

  @override
  Future<FeedbackResult<PublishedForm>> refreshForm() => _public('refreshForm', () {
    _form = null;
    return _readForm(join: false);
  });

  @override
  Future<FeedbackResult<FeedbackSession>> createSession({int? formVersion, Map<String, Object?>? clientContext, bool retainScreenshotBytes = true}) {
    // Copied within the call, so that what the application changes afterwards is not ours.
    final merged = core.safely<Map<String, Object?>?>(null, () => {...?options?.clientContext, ...?clientContext});
    final context = merged == null ? null : readObject(writeJson(merged));
    return _public('createSession', () async {
      final form = _form ?? await _readForm(join: true);
      final value = form.value;
      if (value == null) return FeedbackResult.failed(form.error ?? _closed);
      // The server serves the active version alone: a session on another would show one and submit another.
      if (formVersion != null && formVersion != value.formVersion) {
        return const FeedbackResult.failed(FeedbackError('form_version_unknown', 'The active version alone is served. Leave formVersion out.'));
      }
      return FeedbackResult.of(FeedbackSession._(this, value, context, retainScreenshotBytes));
    });
  }

  /// Every public future: no call before the store and the version are there, and none that ends in an error.
  Future<FeedbackResult<T>> _public<T>(String call, Future<FeedbackResult<T>> Function() body) async {
    if (!may(call)) return FeedbackResult.failed(_closed);
    return core.safelyLater(FeedbackResult.failed(_closed), () async {
      // Not for ever: an application that awaits it in `app`, before it makes its binding, would never open.
      final isOpened = await core.within(InletCore.flushTimeout, () => _opened.future);
      if (isOpened == null) return const FeedbackResult.failed(FeedbackError('network_unavailable', 'The SDK is not ready yet: Flutter has no binding, or the version is not known.'));
      if (!isOpened) return FeedbackResult.failed(_closed);
      if (!isStarted) return FeedbackResult.failed(_closed);
      return body();
    });
  }

  // --- The form ---

  /// [join]: whether a read that is under way will do.
  Future<FeedbackResult<PublishedForm>> _readForm({required bool join}) {
    final under = _reading;
    if (join && under != null) return under;
    late final Future<FeedbackResult<PublishedForm>> mine;
    mine = () async {
      final result = await _requestForm();
      if (!isStarted) return const FeedbackResult<PublishedForm>.failed(_closed);
      // One that was asked anew since is the one that counts. A refusal is kept; what did not decide is asked again.
      if (identical(_reading, mine)) {
        _reading = null;
        if (!_isPassing(result.error?.code ?? '')) _form = result;
      }
      return result;
    }();
    return _reading = mine;
  }

  Future<FeedbackResult<PublishedForm>> _requestForm() async {
    // Under a test, a form is empty (FL-010).
    if (core.isMuted) {
      return const FeedbackResult.of(PublishedForm(feedbackDatabaseId: '', formVersionId: '', formVersion: 1, publishedAt: '', pages: [FeedbackPage(id: '', elements: [])]));
    }
    final answer = await _call('GET', 'form');
    if (answer.error case final error?) return FeedbackResult.failed(error);
    final form = readForm(answer.value);
    return form == null
        ? const FeedbackResult.failed(FeedbackError('network_unavailable', 'The answer is not a form.'))
        : FeedbackResult.of(form);
  }

  static bool _isPassing(String code) => const {'network_unavailable', 'internal_error', 'rate_limited', 'http_429'}.contains(code) || code.startsWith('http_5');

  // --- Requests ---

  String _path(String databaseId, String rest) => '/v1/feedback-databases/${Uri.encodeComponent(databaseId)}/$rest';

  /// The object the server answered, or why not. It ends as `client_closed` as soon as the module is closed.
  Future<FeedbackResult<Map<String, Object?>>> _call(String method, String rest, {String? token, Body? body, Duration? timeout, void Function(double)? onProgress}) async {
    final database = options?.databaseId;
    if (database == null || !isStarted) return const FeedbackResult.failed(_closed);
    final answer = await _unlessClosed(
      core.client.send(method, _path(database, rest), headers: {'X-Inlet-Intent-Token': ?token}, body: body, timeout: timeout ?? options?.timeout ?? Client.timeout, onProgress: onProgress),
      null,
    );
    if (answer == null || !isStarted) return const FeedbackResult.failed(_closed);
    if (answer.isOk) {
      // A success that says nothing of ours is of something in front of the server, a network that asks to sign in.
      if (answer.body case final Map<String, Object?> map) return FeedbackResult.of(map);
      if (method == 'DELETE') return const FeedbackResult.of({});
    }
    if (answer.status == 0 || answer.isOk) return const FeedbackResult.failed(FeedbackError('network_unavailable', 'The request did not complete.'));
    return FeedbackResult.failed(_errorOf(answer));
  }

  static String? _text(Object? value) => value is String ? value : null;

  static FeedbackError _errorOf(Answer answer) {
    final error = switch (answer.body) {
      {'error': final Map<String, Object?> error} => error,
      _ => const <String, Object?>{},
    };
    final code = error['code'];
    final message = error['message'];
    final details = error['details'];
    return FeedbackError(
      code is String ? code : 'http_${answer.status}',
      message is String ? message : 'The server answered ${answer.status}.',
      details: [
        if (details is List<Object?>)
          for (final one in details)
            if (one case {'code': final String code})
              FeedbackDetail(questionId: _text(one['questionId']), code: code, message: _text(one['message']) ?? code),
      ],
    );
  }

  /// [work], or [closed] as soon as the module is closed. Nothing of it is held once either came: not `Future.any`, which would
  /// keep a picture for as long as the module lives.
  Future<T> _unlessClosed<T>(Future<T> work, T closed) {
    final done = Completer<T>();
    void close() {
      if (!done.isCompleted) done.complete(closed);
    }

    if (isStarted) {
      _awaited.add(close);
    } else {
      close();
    }
    unawaited(work.then((value) {
      _awaited.remove(close);
      if (!done.isCompleted) done.complete(value);
    }));
    return done.future;
  }

  // --- The queue (FR-201 to FR-203) ---

  /// FR-204: who pressed `submit`. Null with `identity` off.
  Map<String, Object?>? _identityNow() => options?.identity != true
      ? null
      : {'sessionId': ?core.identity.sessionId(isActivity: true), 'userId': ?core.identity.userId};

  Future<SubmitResult> _finalize(String intentId, String token, Map<String, Object?> payload, Map<String, Object?>? identity, void Function(SubmitResult) onAnswer) {
    var entry = _queue.where((one) => one.intentId == intentId).firstOrNull;
    // FR-203: never two finalizations for one intent.
    if (entry != null && writeJson(entry.payload) != writeJson(payload)) {
      return Future.value(const SubmitResult(SubmitStatus.failed,
          error: FeedbackError('submission_already_pending', 'Another version of this submission is waiting to be delivered.')));
    }
    if (entry == null) {
      final now = core.clock.now();
      // The installation is asked for here, for a `forget` since the press.
      final sent = {...?identity, if (identity != null) 'installationId': ?core.identity.installationFor(isConfig: false)};
      final database = options?.databaseId ?? '';
      final key = Store.keyOf(_submission, core.runs.id, uuidV7(now).replaceAll('-', ''), ending);
      entry = _Entry(key, intentId, token, payload, sent, now, database, isOwn: true);
      while (_queue.length >= _mostWaiting) {
        _drop(_queue.firstWhere((one) => one != _inFlight), 'At most $_mostWaiting submissions wait for the network: the oldest was dropped.', const SubmitResult(SubmitStatus.pending));
      }
      _queue.add(entry);
      core.store.write(key, {'intentId': intentId, 'token': token, 'payload': payload, 'identity': sent, 'queuedAt': now});
    }
    entry.onAnswer = onAnswer;
    final done = Completer<SubmitResult>();
    entry.waiters.add(done);
    unawaited(_drain().then((_) => _end(done, const SubmitResult(SubmitStatus.pending))));
    return done.future;
  }

  static void _end(Completer<SubmitResult> done, SubmitResult result) {
    if (!done.isCompleted) done.complete(result);
  }

  void _remove(_Entry entry) {
    _queue.remove(entry);
    core.store.remove(entry.key);
  }

  /// Its session is told that it failed, or it would wait for ever; who awaits `submit` is told [told].
  void _drop(_Entry entry, String message, [SubmitResult? told]) {
    core.say(message);
    _remove(entry);
    _settle(entry, SubmitResult(SubmitStatus.failed, error: FeedbackError('network_unavailable', message)), told);
  }

  void _settle(_Entry entry, SubmitResult outcome, [SubmitResult? told]) {
    final onAnswer = entry.onAnswer;
    if (onAnswer != null) core.safely(null, () => onAnswer(outcome));
    final waiting = entry.waiters.toList();
    entry.waiters.clear();
    for (final one in waiting) {
      _end(one, told ?? outcome);
    }
  }

  /// What earlier runs left, and this one before a `close`.
  void _load() {
    final mine = '-$ending';
    final held = {for (final entry in _queue) entry.key};
    final now = core.clock.now();
    for (final key in core.store.keys('$_submission-')) {
      if (held.contains(key) || !core.runs.mayTake(key)) continue;
      final kept = core.store.read(key);
      if (kept == null) continue;
      if (kept case {'intentId': final String intentId, 'token': final String token, 'payload': final Map<String, Object?> payload, 'queuedAt': final int at}) {
        if (!key.endsWith(mine)) {
          // A week is the longest it is kept, for whatever database it was (FR-202).
          if (now - at > _oldest.inMilliseconds) {
            core.say('A submission for another database was not delivered within seven days, and was dropped.');
            core.store.remove(key);
          }
          continue;
        }
        final identity = kept['identity'];
        _queue.add(_Entry(key, intentId, token, payload, identity is Map<String, Object?> ? {...identity} : {}, at, options?.databaseId ?? '', isOwn: Store.runOf(key) == core.runs.id));
      } else {
        core.store.remove(key);
      }
    }
    _queue.sort((a, b) => a.queuedAt.compareTo(b.queuedAt));
    while (_queue.length > _mostWaiting) {
      _drop(_queue.first, 'At most $_mostWaiting submissions wait for the network: the oldest was dropped.');
    }
  }

  bool get _canGo => core.isReady && !core.isOver && _queue.isNotEmpty && _pacer.isOpen;

  /// One request after the other, a rest between two, and one caller at a time.
  Future<void> _drain() => _draining ??= _send();

  Future<void> _send() async {
    // Lets [_drain] hold this before anything of it ends.
    await null;
    try {
      await core.safelyLater(null, _sendQueued);
    } finally {
      _draining = null;
    }
    _arm();
  }

  Future<void> _sendQueued() async {
    while (_canGo) {
      final entry = _queue.first;
      // A clock that was set back counts from now.
      entry.queuedAt = min(entry.queuedAt, core.clock.now());
      // Of another run, and gone: a third one sent it.
      if (!entry.isOwn && !core.store.has(entry.key)) {
        _queue.remove(entry);
        continue;
      }
      _inFlight = entry;
      final answer = await core.client.send('POST', _path(entry.databaseId, 'submission-intents/${Uri.encodeComponent(entry.intentId)}/submit'),
          headers: {'X-Inlet-Intent-Token': entry.token}, body: Body.json({...entry.payload, ...entry.identity}), timeout: options?.timeout ?? Client.timeout);
      _inFlight = null;
      if (core.isOver) break;
      core.safely(null, () => _hear(answer, entry));
      if (_canGo) await core.wait(Pacer.between);
    }
  }

  /// Again when the server may be asked again, while the module lives.
  void _arm() {
    if (_isArmed || !isStarted || _queue.isEmpty || _pacer.isOpen) return;
    _isArmed = true;
    core.say('A submission could not be delivered. It is tried again.');
    core.after(_pacer.left, () {
      _isArmed = false;
      unawaited(_drain());
    });
  }

  /// FR-201: once the server has answered, whatever it answered, it is not sent again. A `429`, a `5xx` and no answer are none.
  void _hear(Answer answer, _Entry entry) {
    final status = answer.status;
    final body = answer.body;
    final accepted = answer.isOk && body is Map<String, Object?> && body['submissionId'] is String ? body : null;
    final isPaused = status == 429 || (status == 503 && answer.retryAfter > Duration.zero);
    if (isPaused || status == 0 || status >= 500 || (answer.isOk && accepted == null)) {
      isPaused ? _pacer.paused(answer.retryAfter) : _pacer.failed();
      // FR-202: dropped after a week, and only after a try: a clock that was put right loses nothing.
      if (core.clock.now() - entry.queuedAt > _oldest.inMilliseconds) _drop(entry, 'A submission could not be delivered within seven days, and was dropped.');
    } else {
      _pacer.answered();
      _remove(entry);
      if (accepted case {'submissionId': final String id}) {
        final version = accepted['formVersion'];
        final created = accepted['createdAt'];
        _settle(entry, SubmitResult(accepted['status'] == 'duplicate' ? SubmitStatus.duplicate : SubmitStatus.accepted,
            submissionId: id, formVersion: version is int ? version : null, createdAt: created is String ? created : null));
      } else {
        final error = _errorOf(answer);
        if (error.code == 'validation_failed') {
          _settle(entry, SubmitResult(SubmitStatus.invalid, details: error.details));
        } else {
          core.say('A submission was refused: ${error.code}.');
          _settle(entry, SubmitResult(SubmitStatus.failed, error: error));
        }
      }
    }
  }

  // --- The module's life ---

  @override
  void opened() {
    if (!_opened.isCompleted) _opened.complete(true);
  }

  @override
  void refused() {
    if (!_opened.isCompleted) _opened.complete(false);
  }

  @override
  void looked() {
    _load();
    unawaited(_drain());
  }

  @override
  void hidden() => unawaited(_drain());

  @override
  void shown(Duration away) => unawaited(_drain());

  @override
  Future<void> sendAll() => _drain();

  /// AN-225: also from what another window or an earlier run has waiting.
  @override
  void forgetInstallation() {
    for (final entry in _queue) {
      entry.identity.remove('installationId');
    }
    for (final key in core.store.keys('$_submission-')) {
      final kept = core.store.read(key);
      if (kept?['identity'] case final Map<String, Object?> identity when identity.remove('installationId') != null) {
        core.store.write(key, {...?kept, 'identity': identity});
      }
    }
  }

  /// What is queued still leaves, while the server answers; what a session awaits ends now.
  @override
  void stop() {
    for (final end in _awaited.toList()) {
      end();
    }
    _awaited.clear();
    refused();
  }

  @override
  void closed() {
    for (final entry in _queue) {
      for (final one in entry.waiters) {
        _end(one, const SubmitResult(SubmitStatus.pending));
      }
      entry.waiters.clear();
    }
  }
}
