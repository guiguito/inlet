import 'dart:async';
import 'dart:convert' show utf8;
import 'dart:math';

import '../core/client.dart';
import '../core/context.dart';
import '../core/identity.dart';
import '../core/json.dart';
import '../core/module.dart';
import '../core/pacer.dart';
import '../core/platform.dart';
import '../core/runs.dart';
import '../core/store.dart';
import '../core/text.dart';
import 'envelope.dart';
import 'fingerprint.dart';
import 'handlers.dart';
import 'redaction.dart';
import 'trace.dart';

/// How often the same crash is reported by one device.
final class DedupeOptions {
  /// The same crash once in [perFingerprint], and [perHour] of any kind.
  const DedupeOptions({this.perFingerprint = const Duration(hours: 24), this.perHour = 5});

  /// Crashes that Inlet would group together are sent once within this time.
  final Duration perFingerprint;

  /// At most this many an hour, whatever they are.
  final int perHour;
}

/// The options of `Inlet.crash`.
final class CrashOptions extends ModuleOptions {
  /// Targets the crash database with the ID [databaseId], which begins with `cdb_`.
  const CrashOptions({
    required super.databaseId,
    this.enabled = true,
    this.channel,
    this.sampleRate = 1,
    this.beforeSend,
    this.redaction = defaultRedaction,
    this.dedupe = const DedupeOptions(),
    this.queueSize = 200,
    this.timeout = const Duration(seconds: 20),
    this.tags = const {},
    this.identity = true,
    this.appPackages,
    this.installHandlers = true,
    this.uncleanExit,
  });

  /// Whether it captures from the start. `Inlet.crash.setEnabled` changes it.
  final bool enabled;

  /// The channel of the release, as `beta`.
  final String? channel;

  /// The part of the reports that is sent, from 0 to 1, by chance.
  final double sampleRate;

  /// Takes every report before it is kept, and gives it back, changed or not, or null to drop it. One that throws drops it.
  final Map<String, Object?>? Function(Map<String, Object?> envelope)? beforeSend;

  /// What a message looks like when it leaves: [defaultRedaction], [redactPatterns], [redactExcept], [keepMessages] or your own.
  final RedactionPolicy redaction;

  /// How often the same crash is reported, or null for each time.
  final DedupeOptions? dedupe;

  /// How many reports wait at most, up to 200. The oldest goes first.
  final int queueSize;

  /// How long a request may take.
  final Duration timeout;

  /// Tags of every report.
  final Map<String, String> tags;

  /// Whether a report carries the session, and the installation while analytics is on.
  final bool identity;

  /// The packages whose code is yours. By default the one that holds `main`.
  final List<String>? appPackages;

  /// Whether errors that nobody caught are captured.
  final bool installHandlers;

  /// Whether a run that ended without leaving is reported at a later start. By default yes, but not in a debug build, nor ever on the
  /// web.
  final bool? uncleanExit;
}

/// Why a report never reached the server.
enum DropReason {
  /// The module was off.
  disabled('disabled'),

  /// By chance, as `sampleRate` says.
  sampled('sampled'),

  /// It was too large, or not what a report should be.
  bounds('bounds'),

  /// The same one, or five others, were reported not long ago.
  dedupe('dedupe'),

  /// `beforeSend` gave null, or threw.
  beforeSend('beforeSend'),

  /// Too many waited, or came at once.
  queueFull('queue-full'),

  /// The server said no.
  refused('refused');

  const DropReason(this.code);

  /// As `inlet-sdk` writes it.
  final String code;
}

/// A report that the server has.
final class SentReport {
  const SentReport._(this.id, this.reportId, this.groupId, this.envelope, {required this.isNewGroup, required this.isRegression});

  /// What `captureException` gave.
  final String id;

  /// The ID of the report on the server.
  final String reportId;

  /// The ID of its group.
  final String groupId;

  /// Whether it is the first of its group.
  final bool isNewGroup;

  /// Whether its group had been resolved in an earlier release.
  final bool isRegression;

  /// The report as it left.
  final Map<String, Object?> envelope;

  @override
  String toString() => 'SentReport($id, group $groupId)';
}

/// A report that will not reach the server.
final class DroppedReport {
  const DroppedReport._(this.id, this.reason, this.detail);

  /// What `captureException` gave, or empty.
  final String id;

  /// Why.
  final DropReason reason;

  /// More of it, for a developer: a sentence, or what the server answered.
  final Object? detail;

  @override
  String toString() => 'DroppedReport($id, ${reason.code})';
}

/// What goes wrong in the application. See `Inlet.crash`.
abstract final class InletCrash {
  /// Reports an [error] that you caught, and gives the ID of its report, or an empty text when the module is off.
  ///
  /// Without a [stackTrace] it takes the one that an [Error] holds, else that of this call. [kind] is `exception` unless you name another,
  /// and [handled] false says that the session ended with it. [tags] and [context] go with this report alone. A [fingerprint] replaces
  /// what Inlet groups by; `{{ default }}` in it stands for that.
  String captureException(
    Object error, {
    StackTrace? stackTrace,
    String kind = 'exception',
    bool handled = true,
    Map<String, String> tags = const {},
    Map<String, Object?>? context,
    List<String>? fingerprint,
  });

  /// Reports words alone, without a trace. The redaction holds for them too.
  String captureMessage(
    String message, {
    String kind = 'message',
    bool handled = true,
    Map<String, String> tags = const {},
    Map<String, Object?>? context,
    List<String>? fingerprint,
  });

  /// Reports a whole envelope, for what the SDK cannot see, such as a native crash that another tool told of. What it leaves out is filled
  /// in. With [previousRun] it is of the run before this one, and carries the identity of that run or none.
  String captureReport(Map<String, Object?> report, {bool previousRun = false});

  /// A tag of every report from now on.
  void setTag(String key, String value);

  /// Tags of every report from now on, beside those there are: 20 at most.
  void setTags(Map<String, String> tags);

  /// Off, nothing is captured or sent. What waits stays, unless [dropQueue].
  void setEnabled(bool enabled, {bool dropQueue = false});

  /// Sends what waits, and ends when all has left or cannot, or the [timeout] is over.
  Future<void> flush({Duration timeout});

  /// Each report that the server has.
  Stream<SentReport> get sent;

  /// Each report that will not reach it.
  Stream<DroppedReport> get dropped;
}

/// An error that was heard lately.
final class _Heard {
  _Heard(this.id, this.at);
  final String id;
  final Duration at;
  bool isTold = false;
}

/// A report that waits, and its JSON.
typedef _Waiting = ({Map<String, Object?> envelope, String text});

/// The module behind [InletCrash].
final class CrashModule extends InletModule<CrashOptions> implements InletCrash {
  /// By `Inlet` alone.
  CrashModule(super.core) : super(name: 'crash', prefix: 'cdb_');

  /// CR-098, and no more than what is written and read within a few milliseconds (9.5).
  static const _atOnce = 50;
  static const _bytesAtOnce = 64 * 1024;

  /// The web, as the page is hidden: what browsers let leave (FL-035), less the envelope of the batch.
  static const _bytesOfAPage = 59 * 1024;

  /// FL-045, and how many different ones are looked at in that time: a loop of errors holds no frame. Those by hand are as many as may
  /// wait.
  static const _aWhile = Duration(minutes: 1);
  static const _mostHeard = 30;
  static const _mostByHand = 200;

  /// What tells two errors apart: above the first may stand a function that throws for all, as in a debug build of a browser.
  static const _framesOfAPlace = 3;

  /// A phone that shows nothing by then runs in the background: what was captured leaves without a session (FL-021).
  static const _waitForSession = Duration(seconds: 5);

  /// The sessions of earlier runs that were said to have ended in a crash: two reports may tell of one run.
  static final _flagged = <String>{};
  static final _hex = RegExp(r'^[0-9a-f]{16}$');

  final _sent = StreamController<SentReport>.broadcast();
  final _dropped = StreamController<DroppedReport>.broadcast();
  final _dice = Random();
  late final _pacer = Pacer(core.clock);
  late final Home _home;
  Handlers? _handlers;
  bool _isEnabled = false;
  Map<String, String> _tags = const {};

  /// Not judged yet: without a version or a session, or of an earlier run that is not known.
  final _raw = <String>[];

  /// What waits to leave, the oldest first, each with its fingerprint, or null for one of an earlier run that was not read yet.
  final _queue = <String, String?>{};

  /// Of the web, in a request that outlives the page.
  final _leaving = <String>{};
  int _count = 0;

  /// Of reports that went to make room, whose mark is still to be taken back.
  final _unreported = <String>[];
  Completer<void>? _sending;
  bool _isToldAgain = false;
  bool _isAboutToSend = false;

  /// CR-104: also what earlier runs left and is not known yet.
  bool _isToDrop = false;
  DeadRun? _lastDead;
  bool _hasLooked = false;

  /// A hook of the application runs: what it captures itself would come back to it.
  bool _isAsking = false;

  final _lately = <int, _Heard>{};
  final _objects = Expando<(_Heard, String, bool)>('inlet');
  Duration _windowSince = Duration.zero;
  int _heardInWindow = 0;
  int _byHandInWindow = 0;
  bool _isFloodTold = false;

  @override
  Stream<SentReport> get sent => _sent.stream;

  @override
  Stream<DroppedReport> get dropped => _dropped.stream;

  // --- What an application calls ---

  // Never inlined: what is dropped of its trace is counted with it.
  @override
  @pragma('vm:never-inline')
  @pragma('dart2js:never-inline')
  @pragma('wasm:never-inline')
  String captureException(
    Object error, {
    StackTrace? stackTrace,
    String kind = 'exception',
    bool handled = true,
    Map<String, String> tags = const {},
    Map<String, Object?>? context,
    List<String>? fingerprint,
  }) {
    if (!_mayCapture('captureException')) return '';
    final given = stackTrace ?? (error is Error ? error.stackTrace : null);
    final caller = given == null ? traceHere() : null;
    return core.safely('', () => _capture(
      error, given, caller: caller,
      kind: kind, handled: handled, isByHand: true, tags: tags, context: context, fingerprint: fingerprint,
    ));
  }

  @override
  String captureMessage(
    String message, {
    String kind = 'message',
    bool handled = true,
    Map<String, String> tags = const {},
    Map<String, Object?>? context,
    List<String>? fingerprint,
  }) {
    if (!_mayCapture('captureMessage')) return '';
    return core.safely('', () {
      final id = uuidV4();
      if (!_isInTime(id, isByHand: true)) return id;
      _take(id, {
        ..._base(kind, id, isByHand: true, tags: tags, context: context, fingerprint: fingerprint),
        'exception': {'type': 'Message', 'message': _redact(cutWords(message)), 'handled': handled, 'frames': const <Object?>[]},
      });
      return id;
    });
  }

  @override
  String captureReport(Map<String, Object?> report, {bool previousRun = false}) {
    if (!_mayCapture('captureReport')) return '';
    return core.safely('', () {
      final id = normalizeUuid(report['eventId']) ?? uuidV4();
      if (!_isInTime(id, isByHand: true)) return id;
      final tags = report['tags'];
      final envelope = {
        ..._base('', id, isByHand: !previousRun, isOfThisRun: !previousRun, tags: tags is Map ? tags : const {}),
        for (final name in const ['timestamp', 'platform', 'kind', 'release', 'os', 'runtime', 'user', 'native', 'exit', 'context', 'fingerprint'])
          name: ?report[name],
        if (report['exception'] case final Map<Object?, Object?> exception)
          'exception': {...exception, 'message': _redact(cutWords(switch (exception['message']) { final String text => text, _ => '' }))},
      };
      _take(id, envelope, isOfAnEarlierRun: previousRun);
      return id;
    });
  }

  @override
  void setTag(String key, String value) => setTags({key: value});

  @override
  void setTags(Map<String, String> tags) {
    if (!may('setTags')) return;
    core.safely(null, () {
      final all = {..._tags};
      for (final MapEntry(:key, :value) in tags.entries) {
        if (all.length >= mostTags && !all.containsKey(key)) {
          core.say('At most $mostTags tags are kept: one was left out.');
        } else {
          all[key] = value;
        }
      }
      _tags = fitTags(all);
    });
  }

  @override
  void setEnabled(bool enabled, {bool dropQueue = false}) {
    if (!may('setEnabled')) return;
    core.safely(null, () {
      if (enabled != _isEnabled) {
        _switch(enabled);
        core.runs.touch();
      }
      _isToDrop = !enabled && (dropQueue || _isToDrop);
      if (enabled) {
        _judgeWhatWaited();
        _begin();
      } else if (dropQueue) {
        _dropAll();
        core.store.remove(_dedupeKey);
      }
    });
  }

  /// CR-108: also what is not captured since the module is off is said.
  bool _mayCapture(String call) {
    if (!may(call)) return false;
    if (_isAsking) {
      core.say('crash.$call was called in beforeSend or redaction, and does nothing there.');
      return false;
    }
    // As many as of any other: whoever hears of a drop and captures it would never end.
    if (!_isEnabled && _isInTime('', isByHand: true)) _drop('', DropReason.disabled);
    return _isEnabled;
  }

  // --- The module's life ---

  @override
  void start() {
    final options = this.options;
    if (options == null) return;
    final isWeb = core.platform.os.platform == 'web';
    _home = Home.of('${StackTrace.current}', appPackages: options.appPackages);
    if (core.platform.mode == BuildMode.debug && !isWeb) {
      core.say('crash takes the frames of ${_home.packages.isEmpty ? 'no package' : _home.packages.map((one) => 'package:$one').join(', ')} for the application\'s own.');
    }
    _tags = fitTags(options.tags);
    core.runs.watchedFor = ending;
    if (options.channel case final channel?) core.runs.release['channel'] = channel;
    _switch(options.enabled);
    if (options.installHandlers && !core.isMuted) _handlers = Handlers(core, hear: _hear, hearPage: _hearPage);
  }

  /// FL-047: analytics reads `isWatched`, whether a session that ends in a crash would be known to have.
  void _switch(bool isEnabled) {
    _isEnabled = isEnabled;
    final watches = options?.uncleanExit ?? core.platform.mode != BuildMode.debug;
    core.runs.isWatched = isEnabled && watches && core.platform.os.platform != 'web';
  }

  @override
  void opened() {
    core.runs.touch();
    if (core.isClosing) _judgeWhatWaited();
    if (core.isPhone) core.after(_waitForSession, _judgeWhatWaited);
  }

  @override
  void inFront() => _judgeWhatWaited();

  @override
  void looked() {
    for (final run in core.runs.takeDead()) {
      _lastDead = run;
      if (run.isWatched) core.safely(null, () => _endedWithoutLeaving(run));
    }
    _hasLooked = true;
    for (final key in core.store.keys('${Store.report}-')) {
      if (!key.endsWith('-$ending') || _raw.contains(key) || _queue.containsKey(key) || !core.runs.mayTake(key)) continue;
      // By its name: a hundred are read as they are sent, not here (9.5).
      if (_isRaw(key)) {
        _raw.add(key);
      } else {
        _queue[key] = null;
      }
    }
    if (_isToDrop) return _dropAll();
    _judgeWhatWaited();
    // Read in a turn of its own (9.5), but as the application is hidden.
    core.isHidden ? _begin() : core.after(Duration.zero, _begin);
  }

  @override
  void hidden() {
    _judgeWhatWaited();
    _begin();
  }

  @override
  void shown(Duration away) => _begin();

  @override
  void leave() {
    _judgeWhatWaited();
    _forgetEvicted();
  }

  @override
  void stop() => _handlers?.giveBack();

  @override
  void refused() {
    _handlers?.giveBack();
    _dropAll();
    _switch(false);
  }

  @override
  void closed() {
    unawaited(_sent.close());
    unawaited(_dropped.close());
  }

  @override
  void forgetInstallation() => _lastDead?.identity.remove('installationId');

  @override
  void evicted(String key) {
    if (!_queue.containsKey(key) && !_raw.contains(key)) return;
    if (_queue.remove(key) case final fingerprint?) _unreported.add(fingerprint);
    _raw.remove(key);
    // Not within the write that made room for itself.
    core.after(Duration.zero, _forgetEvicted);
    _drop(_idOf(key), DropReason.queueFull);
  }

  void _dropAll() {
    final all = [..._raw, ..._queue.keys];
    _raw.clear();
    _queue.clear();
    for (final key in all) {
      core.store.remove(key);
      _drop(_idOf(key), DropReason.disabled);
    }
  }

  // --- What was heard ---

  void _hear(Object error, StackTrace? stack, {required bool isOfDrawing}) {
    // Not said through `dropped`: whoever hears of it and throws would be heard for ever.
    if (!_isEnabled || _isAsking) return;
    // Past the most of this minute, not even its trace is read.
    if (_heardInWindow > _mostHeard && core.clock.ticks() - _windowSince < _aWhile) return;
    _capture(error, stack, kind: isOfDrawing ? 'render-error' : 'exception', handled: true, isByHand: false);
  }

  /// FL-005: without `app`, and for what is outside of its zone. Of other scripts nothing is taken.
  void _hearPage(PageError error) {
    if (!_isEnabled || _isAsking) return;
    var frames = readTrace(error.stack, _home).frames;
    if (frames.isEmpty) {
      final file = error.file.split(RegExp('[?#]')).first.split('/').last;
      frames = [{'file': file, 'line': error.line, 'col': error.column, 'inApp': _home.holdsScript(file)}];
    }
    if (!frames.any((frame) => frame['inApp'] == true)) return;
    final words = error.message.replaceFirst(RegExp(r'^(?:Uncaught )?(?:Error)?(?:: )?'), '');
    final said = words == '[object WebAssembly.Exception]' ? '' : words;
    final heard = _isNew(Object.hash(said, '${frames.take(_framesOfAPlace).toList()}'), isByHand: false);
    if (!heard.isNew) return;
    _take(heard.id, {
      ..._base('exception', heard.id, isByHand: false),
      'exception': {'type': 'Error', 'message': _redact(cutWords(said)), 'handled': true, 'frames': frames},
    });
  }

  String _capture(
    Object error,
    StackTrace? given, {
    StackTrace? caller,
    required String kind,
    required bool handled,
    required bool isByHand,
    Map<Object?, Object?> tags = const {},
    Map<String, Object?>? context,
    List<String>? fingerprint,
  }) {
    final trace = '${given ?? caller}';
    final skip = given == null ? _home.ownFrames : 0;
    final place = '${readTrace(trace, _home, most: _framesOfAPlace, skip: skip).frames}';
    // Where it was caught is not where it was thrown: a handler that hears of it has another trace.
    bool isSame((_Heard, String, bool) before) => before.$2 == place || before.$3 != (given != null);
    // Texts and numbers are nobody's: the same one may be another.
    final holder = error is String || error is num || error is bool || error is Record ? null : error;
    final before = holder == null ? null : _objects[holder];
    if (before != null && core.clock.ticks() - before.$1.at < _aWhile && isSame(before)) return before.$1.id;
    // What an error says of itself is the application's code, and may capture or throw.
    final told = _asking('toString', () => tellOf(error, areNamesReplaced: areNamesReplaced))?.given ?? (type: 'Error', words: '');
    final heard = _isNew(Object.hash(kind, told.type, told.words, place, Object.hashAll(fingerprint ?? const [])), isByHand: isByHand);
    final now = _Heard(heard.id, core.clock.ticks());
    if (holder != null) _objects[holder] = (now, place, given != null);
    if (!heard.isNew) return heard.id;
    final (:frames, :coded) = readTrace(trace, _home, skip: skip);
    _take(heard.id, {
      ..._base(kind, heard.id, isByHand: isByHand, tags: tags, fingerprint: fingerprint, context: context, coded: coded),
      'exception': {'type': told.type, 'message': _redact(told.words), 'handled': handled, 'frames': frames},
    });
    return heard.id;
  }

  /// FL-045: the same one within a minute is dropped, told once.
  ({String id, bool isNew}) _isNew(int key, {required bool isByHand}) {
    final id = uuidV4();
    final now = core.clock.ticks();
    final before = _lately[key];
    if (before != null && now - before.at < _aWhile) {
      if (!before.isTold) {
        before.isTold = true;
        _drop(id, DropReason.dedupe);
      }
      return (id: id, isNew: false);
    }
    if (_lately.length >= _mostByHand) _lately.removeWhere((_, one) => now - one.at >= _aWhile);
    if (!_isInTime(id, isByHand: isByHand)) return (id: id, isNew: false);
    _lately[key] = _Heard(id, now);
    return (id: id, isNew: true);
  }

  /// A flood of different ones: what is past the most of a minute is told once.
  bool _isInTime(String id, {required bool isByHand}) {
    final now = core.clock.ticks();
    if (now - _windowSince >= _aWhile) {
      _windowSince = now;
      _heardInWindow = _byHandInWindow = 0;
      _isFloodTold = false;
    }
    if (isByHand ? ++_byHandInWindow <= _mostByHand : ++_heardInWindow <= _mostHeard) return true;
    if (!_isFloodTold) {
      _isFloodTold = true;
      _drop(id, DropReason.queueFull, 'too many came within a minute');
    }
    return false;
  }

  /// FL-046. Its ID is that of the run, so that two that find it store one.
  void _endedWithoutLeaving(DeadRun run) {
    final id = normalizeUuid(run.id) ?? uuidV4();
    final uptime = run.uptimeMs;
    _take(id, {
      ..._base('unclean-exit', id, isByHand: false, isOfThisRun: false),
      'exit': {'reason': uptime == null ? 'unclean-exit-corrupt-sentinel' : 'unclean-exit', 'lastUptimeMs': ?uptime},
    }, run: run, isOfAnEarlierRun: true);
  }

  // --- From what was captured to what is kept ---

  /// What every envelope has (FL-054), of the moment of the error: who is signed in may be another by the time it is judged.
  Map<String, Object?> _base(
    String kind,
    String id, {
    required bool isByHand,
    bool isOfThisRun = true,
    Map<Object?, Object?> tags = const {},
    Map<String, Object?>? context,
    Map<String, Object?>? coded,
    List<String>? fingerprint,
  }) {
    // Its own copy, since the application may change what it gave.
    final kept = context == null ? null : readObject(writeJson(context));
    if (context != null && kept == null) {
      final key = context.keys.where((key) => writeJson(context[key]) == null).firstOrNull;
      core.warn('the context of a crash report was left out: ${key == null ? 'it' : '"$key"'} is no JSON, or nests too deep.');
    }
    final user = core.identity.userId;
    // Also with `identity` off: a capture is activity (FL-022).
    if (isByHand) core.identity.sessionId(isActivity: true);
    return {
      'eventId': id,
      'timestamp': core.clock.iso(),
      'sdk': {...sdkFacts},
      'platform': 'other',
      'kind': kind,
      'os': {...osFacts(core.platform.os), if (core.platform.architecture.isNotEmpty) 'arch': core.platform.architecture},
      'runtime': {...flutterFacts},
      if (isOfThisRun) 'user': ?(user == null ? null : {'id': user}),
      'tags': isOfThisRun ? {..._tags, ...tags} : {...tags},
      // FL-052. An application that has a `flutter` of its own there keeps it.
      if (kept != null || coded != null) 'context': {'flutter': ?coded, ...?kept},
      'fingerprint': ?(fingerprint == null ? null : [...fingerprint]),
    };
  }

  String _redact(String words) {
    final policy = options?.redaction;
    return policy == null ? '' : _asking('redaction', () => policy(words))?.given ?? '<redacted>';
  }

  ({T given})? _asking<T>(String hook, T Function() call) {
    _isAsking = true;
    try {
      return core.ask(hook, call);
    } finally {
      _isAsking = false;
    }
  }

  bool get _isAllKnown => core.isReady && core.isInFront;

  /// Judges it now, or keeps it on the device until the version and the session are known (FL-006, FL-021).
  void _take(String id, Map<String, Object?> envelope, {DeadRun? run, bool isOfAnEarlierRun = false}) {
    if (run != null || (isOfAnEarlierRun ? _hasLooked && core.release != null : _isAllKnown)) {
      _judge(id, envelope, run: run ?? (isOfAnEarlierRun ? _lastDead : null), isOfAnEarlierRun: isOfAnEarlierRun);
    } else {
      final key = _keyOf(id, ending, isRaw: true);
      core.store.write(key, {'envelope': fitEnvelope(envelope).envelope, 'raw': {'previousRun': isOfAnEarlierRun}});
      _raw.add(key);
      // A phone in the background, whose first look at a person did not come.
      if (core.isReady && core.isPhone && !core.isClosing) core.after(_waitForSession, _judgeWhatWaited);
    }
    if (core.isHidden) _begin();
  }

  static bool _isRaw(String key) => key.contains('_raw_');

  void _judgeWhatWaited() {
    if (!core.isReady || !_isEnabled) return;
    for (final key in _raw.toList()) {
      final kept = core.store.read(key);
      if (kept case {'envelope': final Map<String, Object?> envelope, 'raw': {'previousRun': final bool isOfAnEarlierRun}}) {
        if (isOfAnEarlierRun && !_hasLooked && !core.isClosing) continue;
        _letGo(key);
        // One that another run left has no session: that run ended before it had one.
        final isOurs = Store.runOf(key) == core.runs.id;
        core.safely(null, () => _judge(_idOf(key), envelope, run: isOfAnEarlierRun && isOurs ? _lastDead : null, isOfAnEarlierRun: isOfAnEarlierRun || !isOurs));
      } else {
        _letGo(key);
      }
    }
  }

  /// Everything that decides whether it leaves, in the order of `inlet-sdk`.
  void _judge(String id, Map<String, Object?> whole, {required DeadRun? run, required bool isOfAnEarlierRun}) {
    final options = this.options;
    if (options == null || !_isEnabled) return _drop(id, DropReason.disabled);
    final identity = core.identity;
    final ended = run?.identity ?? const {};
    final session = isOfAnEarlierRun ? ended['sessionId'] : identity.currentSessionId;
    final release = run?.release ?? const {};
    whole.addAll({
      'release': ?(whole['release'] ?? (release['version'] == null ? _release() : {...release})),
      if (options.identity) ...{
        'sessionId': ?session,
        'installationId': ?(isOfAnEarlierRun ? ended['installationId'] : identity.installationFor(isConfig: false)),
      },
    });
    // AN-150: a crash ends its session whether or not its report is one of those that leave.
    final mayFlag = session != null && (identity.isAnalyticsOn || isOfAnEarlierRun);
    final isSampled = options.sampleRate >= 1 || _dice.nextDouble() < options.sampleRate;
    if (!mayFlag && !isSampled) return _drop(id, DropReason.sampled);
    var (:envelope, :problem) = fitEnvelope(whole);
    if (problem != null) {
      _drop(id, DropReason.bounds, problem);
      if (!mayFlag || !isCrash(envelope)) return;
    }
    final wasRefused = problem != null;
    if (options.beforeSend case final beforeSend?) {
      final given = _asking('beforeSend', () => beforeSend(envelope))?.given;
      if (given == null) return wasRefused ? null : _drop(id, DropReason.beforeSend);
      // The hook may have heard a no.
      if (!_isEnabled) return wasRefused ? null : _drop(id, DropReason.disabled);
      // CR-096: again, on what will be sent.
      (:envelope, :problem) = fitEnvelope({...given, 'eventId': id});
      if (problem != null && !wasRefused) _drop(id, DropReason.bounds, problem);
    }
    if (mayFlag && isCrash(envelope)) _flag(session, envelope, run: run, isOfAnEarlierRun: isOfAnEarlierRun);
    if (wasRefused || problem != null) return;
    if (!isSampled) return _drop(id, DropReason.sampled);
    // What another build in the same folder watched is for its own database, and waits for that build.
    final watchedFor = run?.watchedFor ?? '';
    final isForAnother = _hex.hasMatch(watchedFor) && watchedFor != ending;
    final fingerprint = fingerprintOf(envelope);
    if (!isForAnother && !_isAdmitted(fingerprint, envelope)) return _drop(id, DropReason.dedupe);
    _keep(id, envelope, fingerprint, isForAnother ? watchedFor : ending);
  }

  Map<String, Object?>? _release() {
    final release = core.release;
    return release == null ? null : {'version': release.version, 'build': ?release.build, 'channel': ?options?.channel};
  }

  /// CR-119, once for each session of an earlier run.
  void _flag(String session, Map<String, Object?> envelope, {required DeadRun? run, required bool isOfAnEarlierRun}) {
    if (isOfAnEarlierRun && !_flagged.add(session)) return;
    final release = core.release;
    core.identity.flagCrash(
      CrashFlag(
        sessionId: session,
        kind: '${envelope['kind']}',
        at: (isOfAnEarlierRun ? run?.lastSeenAt : null) ?? core.clock.now(),
        installationId: isOfAnEarlierRun ? run?.identity['installationId'] : core.identity.installationFor(isConfig: false),
        appVersion: isOfAnEarlierRun ? run?.identity['appVersion'] ?? run?.release['version'] : release?.version,
        appBuild: isOfAnEarlierRun ? run?.release['build'] : release?.build,
      ),
      isOfAnEarlierRun: isOfAnEarlierRun,
    );
  }

  void _drop(String id, DropReason reason, [Object? detail]) {
    core.say('A crash report was dropped: ${reason.code}${detail is String ? ', $detail' : ''}.');
    if (!_dropped.isClosed) _dropped.add(DroppedReport._(id, reason, detail));
  }

  // --- The same one once a day, and five an hour (CR-099) ---

  String get _dedupeKey => 'dedupe-$ending';

  /// Read each time: another window writes it too.
  ({Map<String, int> seen, List<int> recent}) _lastReported(DedupeOptions options) {
    final kept = core.store.read(_dedupeKey) ?? const {};
    final now = core.clock.now();
    // A time still to come is of a clock that was wrong, and would hold for as long as it was.
    bool isWithin(Object? at, Duration time) => at is int && at <= now && now - at < time.inMilliseconds;
    return (
      seen: {
        if (kept['byFingerprint'] case final Map<String, Object?> before)
          for (final MapEntry(:key, :value) in before.entries)
            if (value is int && isWithin(value, options.perFingerprint)) key: value,
      },
      recent: [if (kept['recent'] case final List<Object?> before) for (final at in before.whereType<int>()) if (isWithin(at, const Duration(hours: 1))) at],
    );
  }

  bool _isAdmitted(String fingerprint, Map<String, Object?> envelope) {
    _forgetEvicted();
    final limits = options?.dedupe;
    if (limits == null) return true;
    final (:seen, :recent) = _lastReported(limits);
    if (seen.containsKey(fingerprint)) {
      // Whoever tries the same error twice would look for it in vain.
      if (core.platform.mode == BuildMode.debug) {
        final type = switch (envelope['exception']) { {'type': final String type} => type, _ => 'a report' };
        final hours = limits.perFingerprint.inHours;
        core.warn('$type was not sent: this device reported the same one in the last ${hours > 0 ? '$hours hours' : '${limits.perFingerprint.inMinutes} minutes'} (dedupe).');
      }
      return false;
    }
    if (recent.length >= limits.perHour) return false;
    final now = core.clock.now();
    core.store.write(_dedupeKey, {'byFingerprint': {...seen, fingerprint: now}, 'recent': [...recent, now]});
    return true;
  }

  /// One that never reached the server was not reported: the next of its kind may be.
  void _forgetReported(String? fingerprint) {
    final limits = options?.dedupe;
    if (limits == null || fingerprint == null) return;
    final (:seen, :recent) = _lastReported(limits);
    final at = seen.remove(fingerprint);
    if (at == null) return;
    recent.remove(at);
    core.store.write(_dedupeKey, {'byFingerprint': seen, 'recent': recent});
  }

  void _forgetEvicted() {
    final all = [..._unreported];
    _unreported.clear();
    all.forEach(_forgetReported);
  }

  // --- What waits, and leaves (CR-097, CR-098) ---

  /// The count keeps the order of one run, and the ID tells what a file should hold.
  String _keyOf(String id, String ending, {bool isRaw = false}) =>
      Store.keyOf(Store.report, core.runs.id, '${'${_count++}'.padLeft(6, '0')}_${isRaw ? 'raw_' : ''}${id.replaceAll('-', '')}', ending);

  static String _idOf(String key) => normalizeUuid(key.split('-').elementAtOrNull(2)?.split('_').last) ?? '';

  void _keep(String id, Map<String, Object?> envelope, String fingerprint, String ending) {
    final key = _keyOf(id, ending);
    core.store.write(key, {'envelope': envelope});
    if (ending != this.ending) return;
    _queue[key] = fingerprint;
    while (_queue.length > (options?.queueSize ?? 1).clamp(1, 200)) {
      final oldest = _queue.keys.first;
      final reported = _queue[oldest] ?? _fingerprintAt(oldest);
      _letGo(oldest);
      _forgetReported(reported);
      _drop(_idOf(oldest), DropReason.queueFull);
    }
    if (core.isHidden) return _begin();
    // Those of one moment go together, and the handler does not wait for it.
    if (_isAboutToSend) return;
    _isAboutToSend = true;
    core.after(Duration.zero, () {
      _isAboutToSend = false;
      _begin();
    });
  }

  void _letGo(String key) {
    _raw.remove(key);
    _queue.remove(key);
    core.store.remove(key);
  }

  /// Anybody may have written the file: null when it does not hold what its name says.
  _Waiting? _envelopeAt(String key) {
    final kept = core.store.readText(key);
    final read = readObject(kept);
    if (kept == null || read == null) return null;
    if (read case {'envelope': final Map<String, Object?> envelope} when envelope['eventId'] == _idOf(key)) {
      // Its text is in what was read: to write it again takes as long as all the rest (9.5).
      const head = '{"envelope":';
      final isWhole = read.length == 1 && kept.startsWith(head);
      return (envelope: envelope, text: isWhole ? kept.substring(head.length, kept.length - 1) : writeJson(envelope) ?? '');
    }
    return null;
  }

  String? _fingerprintAt(String key) => switch (_envelopeAt(key)) {
    (:final envelope, text: _) => fingerprintOf(envelope),
    null => null,
  };

  /// Of a page that is hidden, what fits leaves now; else one request after the other.
  void _begin() {
    if (core.platform.os.platform == 'web' && core.isHidden) {
      _leavePage();
    } else {
      unawaited(core.safelyLater(null, sendAll));
    }
  }

  bool get _maySend => _isEnabled && core.isReady && !core.isMuted && !core.isOver && _pacer.isOpen;

  @override
  Future<void> sendAll() async {
    _judgeWhatWaited();
    if (_sending case final sending?) return sending.future;
    final sending = _sending = Completer<void>();
    try {
      while (_maySend) {
        final batch = _batch(_bytesAtOnce);
        if (batch.isEmpty) break;
        final answer = await core.client.send('POST', _path(batch), body: _body(batch), timeout: options?.timeout ?? Client.timeout);
        if (core.isOver) return;
        _hearAnswer(answer, batch);
        await core.wait(Pacer.between);
      }
    } finally {
      _sending = null;
      sending.complete();
    }
    if (_queue.isNotEmpty && !_pacer.isOpen && !_isToldAgain && !core.isClosing) {
      _isToldAgain = true;
      core.after(_pacer.left, () {
        _isToldAgain = false;
        _begin();
      });
    }
  }

  void _leavePage() {
    if (!_maySend) return;
    final batch = _batch(_bytesOfAPage);
    if (batch.isEmpty) return;
    final answer = core.client.sendAndLeave(_path(batch), _body(batch));
    if (answer == null) return;
    _leaving.addAll(batch.keys);
    unawaited(core.safelyLater(null, () async {
      final told = await answer;
      _leaving.removeAll(batch.keys);
      if (!core.isOver) _hearAnswer(told, batch);
    }));
  }

  /// The next to leave. One that another run sent meanwhile is not there any more.
  Map<String, _Waiting> _batch(int mostBytes) {
    final batch = <String, _Waiting>{};
    var bytes = 0;
    for (final key in _queue.keys.toList()) {
      if (_leaving.contains(key)) continue;
      // Of this run before it slept, and another run's since.
      if (!core.runs.mayTake(key)) {
        _queue.remove(key);
        continue;
      }
      final waiting = _envelopeAt(key);
      if (waiting == null) {
        _letGo(key);
        continue;
      }
      _queue[key] ??= fingerprintOf(waiting.envelope);
      bytes += utf8.encode(waiting.text).length + 1;
      if (bytes > mostBytes && (batch.isNotEmpty || mostBytes == _bytesOfAPage)) break;
      batch[key] = waiting;
      if (batch.length == _atOnce) break;
    }
    return batch;
  }

  String _path(Map<String, Object?> batch) => '/v1/crash-databases/${options?.databaseId}/reports${batch.length == 1 ? '' : '/batch'}';

  Body _body(Map<String, _Waiting> batch) {
    final all = [for (final one in batch.values) one.text].join(',');
    return Body.text(batch.length == 1 ? all : '{"reports":[$all]}');
  }

  /// An event that the server answered, with a yes or a no, is not sent again.
  void _hearAnswer(Answer answer, Map<String, _Waiting> batch) {
    final status = answer.status;
    if (status == 429 || (status == 503 && answer.retryAfter > Duration.zero)) {
      _pacer.paused(answer.retryAfter);
      core.say('The server asks to wait ${_pacer.left.inSeconds} s before the next crash report.');
      return;
    }
    final keys = batch.keys.toList();
    final results = <int, Map<String, Object?>>{};
    if (status >= 400 && status < 500) {
      final error = switch (answer.body) { {'error': final Map<String, Object?> error} => error, _ => {'code': 'http_$status'} };
      results.addAll({for (final (index, _) in keys.indexed) index: {'ok': false, 'error': error}});
    } else if (answer.isOk) {
      switch (answer.body) {
        case final Map<String, Object?> one when keys.length == 1 && one['reportId'] is String:
          results[0] = {...one, 'ok': true};
        case {'results': final List<Object?> all}:
          for (final one in all) {
            if (one case {'index': final int index} when index >= 0 && index < keys.length) results[index] = one as Map<String, Object?>;
          }
      }
    }
    if (results.isEmpty) {
      // None, or one that is not Inlet's: a page that asks to sign in to a network answers everything with 200.
      _pacer.failed();
      core.say('Crash reports could not be sent (${status == 0 ? answer.reason : 'http $status'}). Again in ${_pacer.left.inSeconds} s.');
      return;
    }
    _pacer.answered();
    for (final MapEntry(key: index, value: result) in results.entries) {
      final key = keys[index];
      // Told of by another answer, or dropped by the application since.
      if (!_queue.containsKey(key)) continue;
      final fingerprint = _queue[key];
      _letGo(key);
      final envelope = batch[key]?.envelope ?? const {};
      if (result['ok'] != true) {
        _forgetReported(fingerprint);
        _drop(_idOf(key), DropReason.refused, result['error']);
      } else if (!_sent.isClosed) {
        _sent.add(SentReport._(
          _idOf(key), _textIn(result, 'reportId'), _textIn(result, 'groupId'), envelope,
          isNewGroup: result['isNewGroup'] == true, isRegression: result['isRegression'] == true,
        ));
      }
    }
  }

  static String _textIn(Map<String, Object?> from, String name) => switch (from[name]) { final String text => text, _ => '' };
}
