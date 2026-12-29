part of 'feedback.dart';

/// An intent, renewed this long before it expires, so that a slow upload is not caught out.
const _skew = Duration(seconds: 30);
/// Of one intent where the device's clock is not to be trusted: the server's default.
const _lifetime = Duration(minutes: 30);
const _longestContext = 16 * 1024;
const _deepestContext = 64;
const _extensions = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'};

final class _Intent {
  _Intent(this.id, this.token, this.expiresAt, this.until, {required this.isDated});

  final String id;
  final String token;
  final int expiresAt;

  /// Of the engine's clock, which nobody sets back.
  Duration until;

  /// Whether the date of the device may be believed, since a sleeping device stops the other clock.
  final bool isDated;
}

/// A picture that was sent, kept for an intent that runs out. Never written (FR-198).
typedef _Picture = ({Uint8List bytes, String mediaType});

final class _Upload {
  _Upload(this.id);

  final String id;
  double progress = 0;
}

final class _Shot {
  final attachments = <FeedbackAttachment>[];
  final uploads = <_Upload>[];
  int lost = 0;
}

/// One person's pass through one form (FR-193 to FR-200). It draws nothing: it keeps the answers, the pictures and the outcome, and
/// [snapshot] says what to show. A listener is told in a microtask, never inside the call that changed it.
final class FeedbackSession {
  FeedbackSession._(this._module, this._form, this._context, this._isRetaining) {
    for (final (index, page) in _form.pages.indexed) {
      for (final element in page.elements) {
        if (!element.isQuestion) continue;
        _questions[element.id] = element;
        _pageOf[element.id] = index;
        if (element.type == 'screenshot') _shots[element.id] = _Shot();
      }
    }
    _notifier = LateNotifier(_build());
  }

  final FeedbackModule _module;
  final PublishedForm _form;

  /// Null when it holds what JSON has no word for.
  final Map<String, Object?>? _context;
  final bool _isRetaining;
  final _questions = <String, FeedbackElement>{};
  final _pageOf = <String, int>{};
  final _shots = <String, _Shot>{};
  final _answers = <String, Map<String, Object?>>{};
  final _retained = <String, _Picture>{};
  Map<String, FeedbackDetail> _validation = {};
  late final LateNotifier<FeedbackSnapshot> _notifier;

  FeedbackStatus _status = FeedbackStatus.editing;
  int _page = 0;
  _Intent? _intent;
  Future<FeedbackError?>? _making;
  bool _isSubmitting = false;

  /// The submission is kept on the device, and no picture is needed to deliver it.
  bool _isQueued = false;
  int _attempt = 0;

  /// What an upload that `submit` waits for failed with.
  FeedbackError? _uploadError;
  Completer<void>? _uploaded;
  bool _isAbandoned = false;
  bool _isDisposed = false;
  SubmitResult? _result;
  FeedbackError? _error;
  int _sequence = 0;

  /// How many pictures are held in memory.
  @visibleForTesting
  int get retainedForTest => _retained.length;

  /// What to show, told as it changes.
  ValueListenable<FeedbackSnapshot> get snapshot => _notifier;

  static const _closedError = FeedbackModule._closed;
  static const _sessionClosed = FeedbackError('session_closed', 'This session is no longer accepting changes.');
  static const _abandonedError = FeedbackError('session_abandoned', 'This session was abandoned.');

  bool get _isClosed => !_module.isStarted;

  /// Nothing more of it leaves: abandoned, or the screen left with no submit that waits for it.
  bool get _isLeft => _isAbandoned || (_isDisposed && !_isSubmitting);

  bool get _isSettled => _isAbandoned || _isDisposed || _isSubmitting || _status == FeedbackStatus.submitted || _status == FeedbackStatus.submitting;

  bool _may(String call) => _module.core.isCalledRightly('feedback session.$call');

  // --- Answers and pages (FR-197) ---

  /// Records `{'optionId': …}`, `{'optionIds': […]}` or `{'value': …}` for a question, or clears it with null. A screenshot question
  /// is answered by [addScreenshot].
  void setAnswer(String questionId, Map<String, Object?>? answer) {
    if (!_may('setAnswer') || _isSettled) return;
    _module.core.safely(null, () {
      if (!_questions.containsKey(questionId)) {
        _module.core.warn('setAnswer: the form has no question of that ID, and what was given is left out.');
        return;
      }
      if (answer == null) {
        _answers.remove(questionId);
      } else {
        // A copy of what JSON holds, of the one shape the server takes.
        final names = [for (final name in const ['optionId', 'optionIds', 'value', 'attachmentIds']) if (answer.containsKey(name)) name];
        final copy = names.length == 1 ? readObject(writeJson({names.single: answer[names.single]})) : null;
        if (copy == null) {
          _module.core.warn('setAnswer takes {optionId}, {optionIds}, {value} or null: what was given is left out.');
          return;
        }
        _answers[questionId] = frozen(copy)! as Map<String, Object?>;
      }
      // A question that is being corrected is no longer marked wrong.
      _validation.remove(questionId);
      _emit();
    });
  }

  /// Checks the page, and goes on if it passes and there is one.
  bool next() {
    if (!_may('next') || _isSettled) return false;
    return _module.core.safely(false, () {
      final passed = _checkPage();
      if (!passed || _page >= _form.pages.length - 1) {
        _emit();
        return false;
      }
      _page += 1;
      _validation = {};
      _emit();
      return true;
    });
  }

  /// Goes back a page.
  bool back() {
    if (!_may('back') || _isSettled || _page == 0) return false;
    _page -= 1;
    _validation = {};
    _module.core.safely(null, _emit);
    return true;
  }

  /// Checks this page and says what is wrong in the snapshot.
  bool validatePage() {
    if (!_may('validatePage')) return false;
    return _module.core.safely(false, () {
      final passed = _checkPage();
      _emit();
      return passed;
    });
  }

  /// Forgets the answers and pictures. Nothing more is sent, but what `submit` already queued.
  void abandon() {
    if (!_may('abandon')) return;
    _isAbandoned = true;
    _answers.clear();
    _validation = {};
    _retained.clear();
    for (final shot in _shots.values) {
      shot.attachments.clear();
      shot.uploads.clear();
    }
    _module.core.safely(null, _emit);
  }

  /// For a screen that is left: nobody is told anything more. A submission that is under way still leaves.
  void dispose() {
    if (!_may('dispose')) return;
    _isDisposed = true;
    _notifier.close();
    // A submit that has not queued yet may still need them.
    if (_isQueued || !_isSubmitting) _retained.clear();
    if (!_isSubmitting && !_isQueued) _answers.clear();
  }

  // --- Pictures (FR-198, FL-081) ---

  /// Uploads a picture for a screenshot question: the bytes of a PNG, JPEG or WebP, as `Uint8List`, sent as they are, or a
  /// `ui.Image`, which is encoded as PNG and made smaller until it fits; you keep it, and may dispose it at once. It is never
  /// written to the device.
  Future<FeedbackResult<FeedbackAttachment>> addScreenshot(String questionId, Object picture) {
    if (!_may('addScreenshot')) return Future.value(const FeedbackResult.failed(_closedError));
    return _module.core.safelyLater(const FeedbackResult.failed(_closedError), () {
      // All that is decided is decided within the call, before anything is awaited, so that two at once never pass the count.
      if (_isClosed) return Future.value(_fail(_closedError));
      if (_isSettled) return Future.value(_fail(_sessionClosed));
      final question = _questions[questionId];
      final shot = _shots[questionId];
      if (question == null || shot == null) return Future.value(_fail(const FeedbackError('unknown_question', 'This form has no such screenshot question.')));
      FeedbackResult<FeedbackAttachment> refuse(String code, String message) =>
          _fail(FeedbackError(code, message, details: [FeedbackDetail(questionId: questionId, code: code, message: message)]));
      if (shot.attachments.length + shot.uploads.length >= question.maxCount) {
        return Future.value(refuse('too_many_attachments', '"${question.label}" takes no more screenshots.'));
      }
      final Future<_Picture?> ready;
      switch (picture) {
        case ui.Image():
          if (!question.acceptedMediaTypes.contains('image/png')) return Future.value(refuse('unsupported_image_format', 'This question takes no PNG.'));
          // Cloned within this call: the owner may dispose it at once.
          final ui.Image mine;
          try {
            mine = picture.clone();
          } on Object {
            return Future.value(refuse('unreadable_image', 'This image was disposed, and cannot be read.'));
          }
          ready = fitPicture(mine, mostBytes: question.maxFileBytes, mostPixels: 25000000)
              .then((png) => png == null ? null : (bytes: png, mediaType: 'image/png'));
          mine.dispose();
        case Uint8List():
          final type = sniffMediaType(picture);
          if (!question.acceptedMediaTypes.contains(type)) {
            return Future.value(refuse('unsupported_image_format', 'A screenshot must be one of ${question.acceptedMediaTypes.join(', ')}.'));
          }
          if (picture.length > question.maxFileBytes) {
            return Future.value(refuse('file_too_large', 'A screenshot may be at most ${question.maxFileBytes ~/ (1024 * 1024)} MB.'));
          }
          ready = Future.value((bytes: Uint8List.fromList(picture), mediaType: type));
        default:
          return Future.value(refuse('unsupported_image_format', 'A screenshot is the bytes of a picture or a ui.Image.'));
      }
      _sequence += 1;
      final upload = _Upload('up_$_sequence');
      shot.uploads.add(upload);
      _status = FeedbackStatus.uploading;
      _emit();
      return _addPicture(questionId, shot, upload, ready);
    });
  }

  Future<FeedbackResult<FeedbackAttachment>> _addPicture(String questionId, _Shot shot, _Upload upload, Future<_Picture?> ready) async {
    var result = const FeedbackResult<FeedbackAttachment>.failed(_closedError);
    _Picture? sent;
    try {
      sent = await _module._unlessClosed(ready, null);
      result = sent == null
          ? FeedbackResult.failed(_isClosed ? _closedError : const FeedbackError('file_too_large', 'This picture cannot be made to fit.'))
          : await _sendPicture(questionId, upload, sent);
    } finally {
      shot.uploads.remove(upload);
      if (!result.isOk && _isSubmitting) _uploadError = result.error;
      if (_status == FeedbackStatus.uploading && !_isUploading) _status = FeedbackStatus.editing;
      final attachment = result.value;
      if (attachment != null && sent != null && !_isAbandoned) {
        shot.attachments.add(attachment);
        if (_isRetaining) _retained[attachment.attachmentId] = sent;
        _writeAnswer(questionId);
      }
      if (!_isUploading) {
        _uploaded?.complete();
        _uploaded = null;
      }
      _emit();
    }
    if (_isAbandoned) return _fail(_abandonedError);
    return result.isOk ? result : _fail(result.error ?? _closedError);
  }

  /// Under an intent that is still the one of the session as the answer comes.
  Future<FeedbackResult<FeedbackAttachment>> _sendPicture(String questionId, _Upload upload, _Picture picture) async {
    var result = const FeedbackResult<FeedbackAttachment>.failed(_closedError);
    for (var attempt = 0; attempt < 2; attempt += 1) {
      if (_isLeft) return const FeedbackResult.failed(_abandonedError);
      final failed = await _ensureIntent();
      if (_isLeft) return const FeedbackResult.failed(_abandonedError);
      final intent = _intent;
      if (failed != null || intent == null) return FeedbackResult.failed(failed ?? _closedError);
      result = await _upload(intent, questionId, picture, (fraction) {
        if (fraction - upload.progress < 0.01 && fraction < 1) return;
        upload.progress = fraction.clamp(0, 1).toDouble();
        _emit();
      });
      if (_isClosed) return const FeedbackResult.failed(_closedError);
      if (result.isOk) {
        upload.progress = 1;
        // Renewed meanwhile: what was sent belongs to the one that expired.
        if (identical(intent, _intent)) break;
      } else if (result.error?.code == 'intent_expired') {
        _expire(intent);
      } else {
        break;
      }
    }
    return result;
  }

  Future<FeedbackResult<FeedbackAttachment>> _upload(_Intent intent, String questionId, _Picture picture, [void Function(double)? onProgress]) async {
    final answer = await _module._call(
      'POST',
      'submission-intents/${Uri.encodeComponent(intent.id)}/attachments',
      token: intent.token,
      timeout: _uploadTimeout,
      onProgress: onProgress,
      body: Body.form({'questionId': questionId}, name: 'file', filename: 'screenshot.${_extensions[picture.mediaType]}', mediaType: picture.mediaType, bytes: picture.bytes),
    );
    final body = answer.value;
    if (body == null) return FeedbackResult.failed(answer.error ?? _closedError);
    int whole(Object? value) => value is num && value.isFinite ? value.toInt() : 0;
    return switch (body) {
      {'attachmentId': final String id} => FeedbackResult.of(FeedbackAttachment(
          attachmentId: id,
          mediaType: FeedbackModule._text(body['mediaType']) ?? picture.mediaType,
          width: whole(body['width']),
          height: whole(body['height']),
          bytes: whole(body['bytes']),
        )),
      _ => const FeedbackResult.failed(FeedbackError('network_unavailable', 'The answer is not an attachment.')),
    };
  }

  /// Drops a picture, and releases the upload on a best-effort basis (FR-198).
  Future<void> removeScreenshot(String questionId, String attachmentId) async {
    final shot = _shots[questionId];
    if (!_may('removeScreenshot') || _isSettled || shot == null) return;
    await _module.core.safelyLater(null, () async {
      shot.attachments.removeWhere((one) => one.attachmentId == attachmentId);
      _retained.remove(attachmentId);
      _writeAnswer(questionId);
      _emit();
      final intent = _intent;
      if (intent == null || _isClosed) return;
      await _module._call('DELETE', 'submission-intents/${Uri.encodeComponent(intent.id)}/attachments/${Uri.encodeComponent(attachmentId)}', token: intent.token);
    });
  }

  void _writeAnswer(String questionId) {
    final ids = [for (final one in _shots[questionId]?.attachments ?? const <FeedbackAttachment>[]) one.attachmentId];
    if (ids.isEmpty) {
      _answers.remove(questionId);
    } else {
      _answers[questionId] = frozen({'attachmentIds': ids})! as Map<String, Object?>;
    }
  }

  int get _lost => _shots.values.fold(0, (sum, shot) => sum + shot.lost);

  bool get _isUploading => _shots.values.any((shot) => shot.uploads.isNotEmpty);

  // --- The intent (FR-193, FR-200) ---

  /// Obtained as it is about to be used. One that expired is replaced, and what was uploaded under it is uploaded again, or counted
  /// as lost when its bytes are not held. Null when [_intent] is good.
  Future<FeedbackError?> _ensureIntent() => _making ??= _newIntent().whenComplete(() => _making = null);

  Future<FeedbackError?> _newIntent() async {
    // Also after what `submit` waited for: the next database must get nothing of this session.
    if (_isClosed) return _closedError;
    final was = _intent;
    if (was != null && !_isExpired(was)) return null;
    final answer = await _module._call('POST', 'submission-intents', body: Body.json({'formVersion': _form.formVersion}));
    final body = answer.value;
    if (body == null) return answer.error;
    if (body case {'intentId': final String id, 'token': final String token}) {
      final expires = body['expiresAt'];
      final at = expires is String ? DateTime.tryParse(expires)?.millisecondsSinceEpoch : null;
      final clock = _module.core.clock;
      final left = Duration(milliseconds: (at ?? 0) - clock.now());
      // The server has just made it: a time that is over, or a day away, is that of a device whose clock is wrong.
      final isDated = left > const Duration(minutes: 1) && left <= const Duration(days: 1);
      _intent = _Intent(id, token, at ?? 0, clock.ticks() + (isDated ? left : _lifetime) - _skew, isDated: isDated);
      if (was == null) return null;
      final failed = await _attachAgain();
      // The expired one stays, so that the next call renews again, with every picture.
      if (failed != null) _intent = was;
      return failed;
    }
    return const FeedbackError('network_unavailable', 'The answer is not an intent.');
  }

  bool _isExpired(_Intent intent) =>
      _module.core.clock.ticks() >= intent.until || (intent.isDated && _module.core.clock.now() >= intent.expiresAt - _skew.inMilliseconds);

  void _expire(_Intent intent) => intent.until = Duration.zero;

  /// Null, or why a picture could not be uploaded now: it is not lost for that, its bytes being held.
  Future<FeedbackError?> _attachAgain() async {
    _module.core.say('The submission intent expired; a new one was obtained.');
    final intent = _intent;
    if (intent == null) return null;
    for (final MapEntry(key: questionId, value: shot) in _shots.entries.toList()) {
      for (final attachment in shot.attachments.toList()) {
        // Not lost for that: nothing of this session is sent any more.
        if (_isClosed) return _closedError;
        final picture = _retained[attachment.attachmentId];
        final result = picture == null ? null : await _upload(intent, questionId, picture);
        if (result?.error case final error? when FeedbackModule._isPassing(error.code) || error.code == 'client_closed') return error;
        final at = shot.attachments.indexOf(attachment);
        // Removed meanwhile.
        if (at < 0) continue;
        _retained.remove(attachment.attachmentId);
        final again = result?.value;
        if (again != null && picture != null) {
          shot.attachments[at] = again;
          _retained[again.attachmentId] = picture;
        } else {
          shot.attachments.removeAt(at);
          shot.lost += 1;
        }
      }
      _writeAnswer(questionId);
    }
    _emit();
    return null;
  }

  // --- Submitting (FR-199, FR-196, FR-205) ---

  /// Sends every answer once. `pending` means it is kept on the device and leaves when it can; [snapshot] tells the end. A second
  /// press does nothing more, and a screen that is left stops nothing.
  Future<SubmitResult> submit() {
    if (!_may('submit')) return Future.value(const SubmitResult(SubmitStatus.failed, error: _closedError));
    return _module.core.safelyLater(const SubmitResult(SubmitStatus.failed, error: _closedError), _submit);
  }

  Future<SubmitResult> _submit() async {
    if (_isAbandoned) return const SubmitResult(SubmitStatus.failed, error: _abandonedError);
    // A second press, and none but the first leaves (FR-203).
    if (_isSubmitting || _status == FeedbackStatus.submitting) return const SubmitResult(SubmitStatus.pending);
    // From memory, without a request (FR-199).
    final done = _result;
    if (_status == FeedbackStatus.submitted && done != null) {
      return SubmitResult(SubmitStatus.duplicate, submissionId: done.submissionId, formVersion: done.formVersion, createdAt: done.createdAt);
    }
    if (_isClosed) return _failSubmit(_closedError);
    if (_isDisposed) return const SubmitResult(SubmitStatus.failed, error: _sessionClosed);
    // What a picture under way will answer is not missing: all is checked again once it has arrived.
    final details = _check(_form.pages)
      ..removeWhere((one) => one.code == 'missing_required_answer' && (_shots[one.questionId]?.uploads.isNotEmpty ?? false));
    if (details.isNotEmpty) {
      _goToFirstFailure(details);
      return SubmitResult(SubmitStatus.invalid, details: details);
    }
    // Before the intent: nothing below can make an oversized context smaller.
    final oversized = _tooLarge(_context);
    if (oversized != null) return _failSubmit(oversized);
    _isSubmitting = true;
    final attempt = ++_attempt;
    _uploadError = null;
    // Who pressed, before anything is awaited (FR-204).
    final identity = _module._identityNow();
    _status = FeedbackStatus.submitting;
    _error = null;
    _emit();
    var outcome = const SubmitResult(SubmitStatus.failed, error: _closedError);
    try {
      outcome = await _finalize(identity);
    } finally {
      // Unless the answer was taken in already, and a listener pressed again.
      if (attempt == _attempt && _isSubmitting) {
        _isSubmitting = false;
        if (outcome.status != SubmitStatus.pending) _settle(outcome);
      }
    }
    return outcome;
  }

  Future<SubmitResult> _finalize(Map<String, Object?>? identity) async {
    SubmitResult failed(FeedbackError error) => SubmitResult(SubmitStatus.failed, error: error);
    final lost = _lost;
    while (_isUploading && !_isAbandoned) {
      await (_uploaded ??= Completer<void>()).future;
    }
    // The person is not told that all of it left when a picture did not.
    final upload = _uploadError;
    if (upload != null && !_isClosed) return failed(upload);
    final intentFailed = await _ensureIntent();
    final intent = _intent;
    if (intentFailed != null || intent == null) return failed(intentFailed ?? _closedError);
    if (_isAbandoned) return failed(_abandonedError);
    // The person is not told that all of it left when a renewal lost a picture.
    if (_lost > lost) return failed(const FeedbackError('screenshot_lost', 'A picture could not be uploaded again. Submit again to send without it.'));
    final details = _check(_form.pages);
    if (details.isNotEmpty) return SubmitResult(SubmitStatus.invalid, details: details);
    var payload = _wire(_form.formVersion, _answers, _context);
    final hook = _module.options?.beforeSend;
    if (payload != null && hook != null) {
      // Its own copy, to change as it likes.
      final given = readObject(writeJson(payload));
      final answered = _module.core.ask('beforeSend', () => hook(given ?? {}));
      // The hook may have closed the module.
      if (_isClosed) return failed(_closedError);
      if (answered == null) return failed(const FeedbackError('before_send_failed', 'beforeSend threw.'));
      final changed = answered.given;
      if (changed == null) {
        _module.core.say('beforeSend dropped a submission.');
        return failed(const FeedbackError('dropped_by_before_send', 'beforeSend dropped this submission.'));
      }
      payload = null;
      if (changed case {'formVersion': final int version, 'answers': final Map<Object?, Object?> answers}) {
        final context = changed['clientContext'];
        if (context is Map<String, Object?>?) {
          final wrong = _tooLarge(context ?? const {});
          if (wrong != null && writeJson(context) != null) return failed(wrong);
          if (wrong == null) payload = _wire(version, answers, context);
        }
      }
    }
    // Frozen here: what is queued stays what it is, or a retry would differ and be refused.
    if (payload == null) return failed(const FeedbackError('before_send_failed', 'What beforeSend gave is no JSON.'));
    if (_isAbandoned) return failed(_abandonedError);
    final sent = _module._finalize(intent.id, intent.token, payload, identity, _answeredLater);
    _isQueued = true;
    if (_isDisposed) _retained.clear();
    return sent;
  }

  /// The body of a submission, as a copy of its own; null when it holds what JSON has no word for.
  static Map<String, Object?>? _wire(int formVersion, Map<Object?, Object?> answers, Map<String, Object?>? context) =>
      readObject(writeJson({'formVersion': formVersion, 'answers': answers, if (context != null && context.isNotEmpty) 'clientContext': context}));

  /// FR-062A, in bytes of UTF-8.
  static FeedbackError? _tooLarge(Map<String, Object?>? context) {
    const no = FeedbackError('validation_failed', 'clientContext holds what JSON has no word for, or nests past $_deepestContext levels.');
    if (context == null) return no;
    if (context.isEmpty) return null;
    final text = writeJson(context);
    if (text == null || _isDeeper(context, _deepestContext)) return no;
    return utf8.encode(text).length <= _longestContext
        ? null
        : const FeedbackError('client_context_too_large', 'clientContext may be at most $_longestContext bytes of JSON.');
  }

  /// As the server counts: objects and lists inside one another. For what [writeJson] took, which ends.
  static bool _isDeeper(Object? value, int most) {
    final inner = switch (value) {
      Map<Object?, Object?>() => value.values,
      Iterable<Object?>() => value,
      _ => null,
    };
    return inner != null && (most == 0 || inner.any((one) => _isDeeper(one, most - 1)));
  }

  void _answeredLater(SubmitResult outcome) {
    if (_status != FeedbackStatus.submitting || outcome.status == SubmitStatus.pending) return;
    // Before what a listener hears, which may press again.
    _isSubmitting = false;
    _settle(outcome);
  }

  void _settle(SubmitResult outcome) {
    if (outcome.status != SubmitStatus.pending) _isQueued = false;
    switch (outcome.status) {
      case SubmitStatus.accepted || SubmitStatus.duplicate:
        _status = FeedbackStatus.submitted;
        _result = outcome;
        _error = null;
        // A submitted session uploads nothing again.
        _retained.clear();
      case SubmitStatus.invalid:
        return _goToFirstFailure(outcome.details);
      case SubmitStatus.failed:
        final error = outcome.error;
        _status = error?.code == 'intent_expired' ? FeedbackStatus.expired : FeedbackStatus.failed;
        _error = error;
        final intent = _intent;
        if (error?.code == 'intent_expired' && intent != null) _expire(intent);
      case SubmitStatus.pending:
        return;
    }
    _emit();
  }

  void _goToFirstFailure(List<FeedbackDetail> details) {
    for (final detail in details) {
      final at = _pageOf[detail.questionId];
      if (at != null) {
        _page = at;
        break;
      }
    }
    _show(details);
    _status = FeedbackStatus.editing;
    _emit();
  }

  /// What is wrong, by question; a refusal that names no question of the form is said as the error, or nothing would.
  void _show(List<FeedbackDetail> details) {
    _validation = _validationOf(details);
    _error = details.isEmpty || details.any((one) => _pageOf.containsKey(one.questionId))
        ? null
        : FeedbackError('validation_failed', 'The submission was refused.', details: List.unmodifiable(details));
  }

  SubmitResult _failSubmit(FeedbackError error) {
    _status = FeedbackStatus.failed;
    _error = error;
    _emit();
    return SubmitResult(SubmitStatus.failed, error: error);
  }

  FeedbackResult<FeedbackAttachment> _fail(FeedbackError error) {
    _error = error;
    _emit();
    return FeedbackResult.failed(error);
  }

  // --- The rules and the snapshot ---

  /// The server's rules over some pages: the answers of those pages alone, so that a page not reached says nothing.
  List<FeedbackDetail> _check(List<FeedbackPage> pages) {
    final ids = {
      for (final page in pages)
        for (final element in page.elements) element.id,
    };
    return validateAnswers(pages, {
      for (final MapEntry(:key, :value) in _answers.entries)
        if (ids.contains(key)) key: value,
    }).details;
  }

  bool _checkPage() {
    final details = _check([_form.pages[_page]]);
    _show(details);
    return details.isEmpty;
  }

  /// The first detail of each question of the current page.
  Map<String, FeedbackDetail> _validationOf(List<FeedbackDetail> details) {
    final found = <String, FeedbackDetail>{};
    for (final detail in details) {
      final id = detail.questionId;
      if (id != null && _pageOf[id] == _page) found.putIfAbsent(id, () => detail);
    }
    return found;
  }

  void _emit() => _notifier.value = _build();

  FeedbackSnapshot _build() => FeedbackSnapshot(
    status: _status,
    formVersion: _form.formVersion,
    pageIndex: _page,
    pageCount: _form.pages.length,
    page: _form.pages[_page],
    answers: Map.unmodifiable(_answers),
    validation: Map.unmodifiable(_validation),
    screenshots: Map.unmodifiable({
      for (final MapEntry(:key, value: shot) in _shots.entries)
        key: ScreenshotState(
          attachments: List.unmodifiable(shot.attachments),
          uploads: List.unmodifiable([for (final upload in shot.uploads) ScreenshotUpload(upload.id, upload.progress)]),
          remaining: ((_questions[key]?.maxCount ?? 0) - shot.attachments.length - shot.uploads.length).clamp(0, 1000),
          lost: shot.lost,
        ),
    }),
    result: _result,
    error: _error,
  );
}
