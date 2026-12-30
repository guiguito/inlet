import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart' show ValueListenable;

import '../analytics/analytics.dart';
import '../core/client.dart';
import '../core/core.dart';
import '../core/context.dart';
import '../core/late_notifier.dart';
import '../core/module.dart';
import '../core/pacer.dart';
import '../core/text.dart';
import 'answer.dart';

/// When new values apply.
enum ConfigActivation {
  /// At the next launch, so that nothing changes under a person's eyes; a live parameter at once.
  launch,

  /// As soon as they arrive.
  immediate,
}

/// The options of `Inlet.config`.
final class ConfigOptions extends ModuleOptions {
  /// Targets the config database with the ID [databaseId], which begins with `cfg_`.
  const ConfigOptions({
    required super.databaseId,
    this.defaults = const {},
    this.attributes = const {},
    this.installationId = true,
    this.activation = ConfigActivation.launch,
    this.refreshInterval = const Duration(minutes: 5),
    this.timeout = const Duration(seconds: 10),
    this.locale,
  });

  /// The values in the application, of every parameter, used until a remote value applies.
  final Map<String, Object?> defaults;

  /// What the team's rules may look at: at most 20, each a `bool`, a finite `num` or a `String`.
  final Map<String, Object?> attributes;

  /// Whether the installation ID is sent; false until consent, where it needs one.
  final bool installationId;

  /// When new values apply.
  final ConfigActivation activation;

  /// The least time between refreshes, at least 5 minutes; the server's is used when longer.
  final Duration refreshInterval;

  /// How long one request may take.
  final Duration timeout;

  /// The language to fetch for, as `fr-CA`; the person's when null.
  final String? locale;
}

/// Where a value came from.
enum ConfigSource {
  /// The server.
  remote('remote'),

  /// [ConfigOptions.defaults].
  inApp('default'),

  /// What the call gave.
  fallback('fallback');

  const ConfigSource(this.code);

  /// The string of `inlet-sdk`.
  final String code;
}

/// A value, and where it came from.
final class ConfigDetails {
  /// What [InletConfig.getDetails] gives.
  const ConfigDetails(this.value, this.source, {this.version, this.fetchedAt, this.stale = true});

  /// What `get` would give.
  final Object? value;

  /// Where it came from.
  final ConfigSource source;

  /// The version of a remote value.
  final int? version;

  /// When the fetch that brought a remote value was made, in milliseconds since 1970.
  final int? fetchedAt;

  /// No fetch has succeeded since the application launched.
  final bool stale;

  @override
  String toString() => 'ConfigDetails(${source.code}, version $version)';
}

/// The keys that changed.
final class ConfigUpdate {
  /// Those that wait for `activate`, and those whose active value changed.
  const ConfigUpdate({this.staged = const [], this.activated = const []});

  /// The keys of an answer that waits.
  final List<String> staged;

  /// The keys whose active value changed.
  final List<String> activated;

  @override
  String toString() => 'ConfigUpdate(staged: $staged, activated: $activated)';
}

/// Why a fetch failed, or a value was refused.
enum ConfigErrorReason {
  /// No answer.
  network('network'),

  /// No answer in time.
  timeout('timeout'),

  /// The server asked to wait.
  rateLimited('rate-limited'),

  /// The key or the database was refused.
  refused('refused'),

  /// There is no such database.
  notFound('not-found'),

  /// This Inlet does not serve config.
  capabilityMissing('capability-missing'),

  /// A remote value of another kind than the one read.
  typeMismatch('type-mismatch');

  const ConfigErrorReason(this.code);

  /// The string of `inlet-sdk`.
  final String code;
}

/// A failure of Remote Config.
final class ConfigError {
  /// The [reason], with the [key] and [version] of a value, or the [status] of an answer.
  const ConfigError(this.reason, {this.key, this.version, this.status});

  /// Why.
  final ConfigErrorReason reason;

  /// The parameter.
  final String? key;

  /// The version the value is of.
  final int? version;

  /// The HTTP status.
  final int? status;

  @override
  String toString() => 'ConfigError(${reason.code})';
}

/// Values that the team changes without a release. See `Inlet.config`. A read never waits and never fails: the active remote value,
/// else the default in the application, else what the call gives.
abstract final class InletConfig {
  /// True once the first answer of this launch is in and active; false when [timeout] is over, the fetch fails, or the answer waits
  /// because a value was read before it.
  Future<bool> ready({Duration timeout = const Duration(seconds: 3)});

  /// The value of [key]: a remote value of another kind than the default is left out. Null when there is neither.
  Object? get(String key);

  /// The `bool` of [key].
  bool getBoolean(String key, [bool fallback = false]);

  /// The number of [key].
  num getNumber(String key, [num fallback = 0]);

  /// The number of [key] that has no decimals.
  int getInt(String key, [int fallback = 0]);

  /// The text of [key].
  String getString(String key, [String fallback = '']);

  /// Any JSON value of [key], read-only.
  Object? getJson(String key, [Object? fallback]);

  /// Every remote value with the defaults beneath them.
  Map<String, Object?> getAll();

  /// The value of [key], where it came from, and how old it is.
  ConfigDetails getDetails(String key);

  /// Experiment to variant, of the active answer.
  Map<String, String> getExperiments();

  /// Activates the answer that waits, and gives the keys whose value changed.
  List<String> activate();

  /// Fetches now, or joins the fetch on its way; whether it succeeded. With [activate], what it brought applies.
  Future<bool> refresh({bool activate = false});

  /// Merged into what is sent; a null removes one.
  void setAttributes(Map<String, Object?> attributes);

  /// Off, no installation ID is sent, and the one on the device is deleted unless analytics is on.
  void setInstallationIdEnabled(bool isEnabled);

  /// The installation ID that is sent, or null.
  String? getInstallationId();

  /// What was staged and activated, as it happens.
  Stream<ConfigUpdate> get updates;

  /// What went wrong.
  Stream<ConfigError> get errors;

  /// The active values, the defaults beneath them, told as they change. Listening, or reading it, is no read: it does not keep the
  /// first answer of a launch from applying.
  ValueListenable<Map<String, Object?>> get values;
}

/// The module behind [InletConfig].
final class ConfigModule extends InletModule<ConfigOptions> implements InletConfig {
  /// By `Inlet` alone.
  ConfigModule(super.core) : super(name: 'config', prefix: 'cfg_');

  static const _relaunchAfter = Duration(minutes: 30);
  static const _contextDelay = Duration(seconds: 1);
  static const _healthAgain = Duration(minutes: 10);
  static const _intervalDefault = 3600;
  static const _intervalMost = 86400;
  static const _mostAttributes = 20;
  static final _attributeKey = RegExp(r'^[A-Za-z][A-Za-z0-9_]{0,39}$');

  late final Pacer _pacer = Pacer(core.clock);
  final _dice = Random();
  final _updates = StreamController<ConfigUpdate>.broadcast();
  final _errors = StreamController<ConfigError>.broadcast();
  LateNotifier<Map<String, Object?>>? _notifier;
  final _closed = Completer<bool>();
  Completer<bool> _settled = Completer<bool>();

  Map<String, Object?> _defaults = const {};
  final _attributes = <String, Object>{};
  ConfigAnswer? _active;
  ConfigAnswer? _staged;

  /// The server's, in seconds; null before it said.
  int? _serverInterval;

  /// When a fetch last succeeded: its date, for another tab, and both clocks.
  int _fetchedAt = 0;
  ({Duration ticks, int at})? _lastFetch;

  String? _user;
  String? _userAtStart;
  bool _isOpened = false;

  /// `setInstallationIdEnabled(false)` before the store was open: the option alone deletes nothing (RC-119).
  bool _isDropDue = false;
  bool _wasRead = false;
  bool _isAnswered = false;
  bool _isFresh = false;
  bool _isSwitched = false;
  bool _isStopped = false;
  bool _isContextDue = false;
  bool _isContextStale = false;
  bool _isInstallationOn = true;
  int _failures = 0;
  Duration? _dueAt;
  Duration? _armedAt;
  Future<bool>? _flight;
  final _reported = <String>{};

  @override
  Stream<ConfigUpdate> get updates => _updates.stream;

  @override
  Stream<ConfigError> get errors => _errors.stream;

  @override
  ValueListenable<Map<String, Object?>> get values => _values;

  /// Made when first asked for, so that who listens is not told of what was there before.
  LateNotifier<Map<String, Object?>> get _values => _notifier ??= LateNotifier(_all());

  // --- Reads ---

  /// After `close`, reads go on answering with what is held, as in `inlet-sdk`.
  bool _mayRead(String call) => options == null ? may(call) : core.isCalledRightly('config.$call');

  Object? _read(String key, String want, Object? fallback) {
    _wasRead = true;
    return _pick(key, want, fallback).value;
  }

  @override
  Object? get(String key) => _mayRead('get') ? _read(key, _wanted(key), null) : null;

  @override
  bool getBoolean(String key, [bool fallback = false]) {
    if (!_mayRead('getBoolean')) return fallback;
    final value = _read(key, 'boolean', fallback);
    return value is bool ? value : fallback;
  }

  @override
  num getNumber(String key, [num fallback = 0]) {
    if (!_mayRead('getNumber')) return fallback;
    final value = _read(key, 'number', fallback);
    return value is num ? value : fallback;
  }

  @override
  int getInt(String key, [int fallback = 0]) {
    if (!_mayRead('getInt')) return fallback;
    final value = _read(key, 'integer', fallback);
    return value is num ? value.toInt() : fallback;
  }

  @override
  String getString(String key, [String fallback = '']) {
    if (!_mayRead('getString')) return fallback;
    final value = _read(key, 'string', fallback);
    return value is String ? value : fallback;
  }

  @override
  Object? getJson(String key, [Object? fallback]) => _mayRead('getJson') ? _read(key, '', fallback) : fallback;

  @override
  Map<String, Object?> getAll() {
    if (!_mayRead('getAll')) return const {};
    _wasRead = true;
    return _all(isReported: true);
  }

  @override
  ConfigDetails getDetails(String key) {
    if (!_mayRead('getDetails')) return const ConfigDetails(null, ConfigSource.fallback);
    _wasRead = true;
    return _pick(key, _wanted(key), null);
  }

  @override
  Map<String, String> getExperiments() {
    if (!_mayRead('getExperiments')) return const {};
    _wasRead = true;
    return Map.unmodifiable(_active?.experiments ?? const <String, String>{});
  }

  @override
  Future<bool> ready({Duration timeout = const Duration(seconds: 3)}) async {
    if (!may('ready')) return false;
    final settled = _settled;
    if (settled.isCompleted) return settled.future;
    return await core.within<bool>(timeout, () => settled.future) ?? false;
  }

  @override
  List<String> activate() {
    if (!may('activate')) return const [];
    return core.safely(const [], () {
      _dropWhatIsNotTheirs();
      final next = _staged;
      if (next == null) return const [];
      _staged = null;
      final changed = _swap(next);
      _persist();
      return changed;
    });
  }

  @override
  Future<bool> refresh({bool activate = false}) async {
    if (!may('refresh')) return false;
    return core.safelyLater(false, () async {
      core.health.hurry();
      // The launch's fetch is this one until it has begun.
      final isOk = await Future.any([if (_isOpened) _fetch() else _untilSettled(), _closed.future]);
      if (activate && isStarted) this.activate();
      return isOk;
    });
  }

  /// Not for ever: an application that awaits it in `app`, before it makes its binding, would never open.
  Future<bool> _untilSettled() async {
    await core.within(InletCore.flushTimeout, () => _settled.future);
    return _isFresh;
  }

  @override
  void setAttributes(Map<String, Object?> attributes) {
    if (!may('setAttributes')) return;
    core.safely(null, () {
      _merge(attributes);
      _contextChanged();
    });
  }

  @override
  void setInstallationIdEnabled(bool isEnabled) {
    if (!may('setInstallationIdEnabled')) return;
    core.safely(null, () {
      _isInstallationOn = isEnabled;
      _isDropDue = !isEnabled && !_isOpened;
      if (!isEnabled) {
        // Before the store is open, whether analytics is on is not known: [opened] deletes it then.
        if (_isOpened) core.identity.dropInstallation();
        _contextChanged();
      } else if (_isOpened) {
        core.identity.agree();
        _installation();
        unawaited(_fetchAfter());
      }
    });
  }

  @override
  String? getInstallationId() => may('getInstallationId') ? _installation() : null;

  String? _installation() => _isInstallationOn ? core.identity.installationFor(isConfig: true) : null;

  // --- The module's life ---

  @override
  void start() {
    final options = this.options;
    if (options == null) return;
    _defaults = {for (final MapEntry(:key, :value) in options.defaults.entries) key: frozen(value)};
    _merge(options.attributes);
    _isInstallationOn = options.installationId;
    _user = _userAtStart = core.identity.userId;
    _notifier?.value = _all();
  }

  @override
  void opened() {
    _isOpened = true;
    if (_isDropDue) core.identity.dropInstallation();
    _user = core.identity.userId;
    final record = core.store.read(_key);
    final timing = core.store.read(_timingKey);
    if (record != null && record['v'] == 1) {
      final interval = timing?['interval'];
      final fetchedAt = timing?['fetchedAt'];
      _serverInterval = interval is int && interval > 0 ? min(interval, _intervalMost) : null;
      _fetchedAt = fetchedAt is int ? fetchedAt : 0;
      _active = ConfigAnswer.of(record['active']);
      _staged = ConfigAnswer.of(record['staged']);
    }
    _launchOnWhatIsKept();
    // A user who signed in since `init`, unless what is kept is theirs.
    _isSwitched = _user != _userAtStart && _active?.user != userHash(_user);
    if (core.isClosing) return _settle(false);
    // While hidden nothing is fetched (FL-072): [shown] does.
    if (!_adoptFromAnotherTab(isLaunch: true) && !core.isHidden) unawaited(_fetch());
  }

  @override
  void userChanged() {
    if (core.identity.userId == _user) return;
    _user = core.identity.userId;
    _dropWhatIsNotTheirs();
    if (!_isOpened) return;
    // The values before stay until the new user's answer, and nothing waits for later (RC-117).
    _isSwitched = true;
    _contextChanged();
  }

  @override
  void returning(Duration away) {
    // Before the session of a launch begins, so that it says the variants that apply in it (RC-129).
    if (_isOpened && core.isPhone && away >= _relaunchAfter) activate();
  }

  @override
  void shown(Duration away) {
    if (!_isOpened) return;
    if (core.isPhone && away >= _relaunchAfter) {
      // A launch again (FL-072).
      _isStopped = false;
      _wasRead = false;
      _isAnswered = false;
      _isFresh = false;
      if (_settled.isCompleted) _settled = Completer<bool>();
      unawaited(_fetch());
      return;
    }
    if (_isStopped) return;
    // RC-123: what another tab fetched since, unless something changed here that it was not asked with.
    if (_isAnswered && !_isContextStale && _adoptFromAnotherTab()) return;
    // Nothing yet in this launch: the retry that waits may be far away.
    if (!_isAnswered || _isContextStale) {
      unawaited(_fetch());
      return;
    }
    final last = _lastFetch;
    final due = last == null ? Duration.zero : _interval - core.clock.since(last);
    if (due <= Duration.zero) {
      _refreshNow();
    } else {
      _schedule(due);
    }
  }

  @override
  void refused() => _settle(false);

  @override
  void closed() {
    _settle(false);
    if (!_closed.isCompleted) _closed.complete(false);
    unawaited(_updates.close());
    unawaited(_errors.close());
    _notifier?.close();
  }

  // --- Launch and activation (RC-114, RC-117, RC-120) ---

  String get _key => 'config-$ending';

  /// When the last fetch was and how long to wait, apart from the answers, which a fetch that changed nothing does not write.
  String get _timingKey => 'configat-$ending';

  bool _isBound(ConfigAnswer answer, {bool isAnyUser = false}) =>
      answer.appVersion == core.release?.version && answer.appBuild == core.release?.build && (isAnyUser || answer.user == userHash(core.identity.userId));

  /// The answer the launch before staged, else the one it had, when it was fetched for this version, build and user.
  void _launchOnWhatIsKept() {
    final isAnyUser = core.identity.userId == null;
    final staged = _staged;
    for (final answer in [staged, _active]) {
      if (answer != null && _isBound(answer, isAnyUser: isAnyUser)) {
        _swap(answer);
        if (identical(answer, staged)) {
          _staged = null;
          _persist();
        }
        return;
      }
    }
    _staged = null;
    _swap(null);
  }

  void _dropWhatIsNotTheirs() {
    final staged = _staged;
    if (staged != null && !_isBound(staged)) {
      _staged = null;
      _persist();
    }
  }

  List<String> _changed(ConfigAnswer? from, ConfigAnswer? to) {
    final a = from?.values ?? const <String, Object?>{};
    final b = to?.values ?? const <String, Object?>{};
    return [
      for (final key in {...a.keys, ...b.keys})
        if (a.containsKey(key) != b.containsKey(key) || !sameJson(a[key], b[key])) key,
    ];
  }

  List<String> _swap(ConfigAnswer? next) {
    final changed = _changed(_active, next);
    _active = next;
    // RC-129: also with none, as a launch on the defaults is in no experiment.
    core.modules.whereType<AnalyticsModule>().firstOrNull?.recordExperiments(next?.experiments ?? const {});
    if (changed.isNotEmpty) {
      _notifier?.value = _all();
      if (!_updates.isClosed) _updates.add(ConfigUpdate(activated: List.unmodifiable(changed)));
    }
    return changed;
  }

  void _receive(ConfigAnswer answer, {bool isUserChange = false}) {
    final isFirst = !_isAnswered;
    _isAnswered = true;
    _isFresh = true;
    final isImmediate = options?.activation == ConfigActivation.immediate;
    if (isImmediate || isUserChange || answer.version == null || (isFirst && !_wasRead)) {
      _staged = null;
      _swap(answer);
    } else {
      // RC-018: a parameter that is live in the active answer or in the new one changes now, its removal included.
      final active = _active;
      final live = {...?active?.live, ...answer.live};
      final values = {...?active?.values};
      final from = {...?active?.from};
      for (final key in live) {
        if (answer.values.containsKey(key)) {
          values[key] = answer.values[key];
        } else {
          values.remove(key);
        }
        from[key] = (answer.version, answer.fetchedAt);
      }
      final patched = ConfigAnswer(
        version: active?.version ?? answer.version,
        values: values,
        experiments: active?.experiments ?? const <String, String>{},
        live: [...live],
        etag: (active ?? answer).etag,
        fetchedAt: active?.fetchedAt ?? answer.fetchedAt,
        appVersion: answer.appVersion,
        appBuild: answer.appBuild,
        user: answer.user,
        from: from,
      );
      if (sameJson(patched.values, answer.values) && sameJson(patched.experiments, answer.experiments)) {
        _staged = null;
        _swap(answer);
      } else {
        _swap(patched);
        _staged = answer;
        if (!_updates.isClosed) _updates.add(ConfigUpdate(staged: List.unmodifiable(_changed(_active, answer))));
      }
    }
    if (isFirst) _settle(_staged == null);
    _persist();
  }

  void _settle(bool isReady) {
    if (!_settled.isCompleted) _settled.complete(isReady);
  }

  void _persist() {
    core.store.writeText(_key, '{"v":1,"active":${_active?.text ?? 'null'},"staged":${_staged?.text ?? 'null'}}');
    _persistTiming();
  }

  void _persistTiming() => core.store.write(_timingKey, {'interval': _serverInterval, 'fetchedAt': _fetchedAt});

  // --- Values ---

  static String _kind(Object? value) => switch (value) {
    bool() => 'boolean',
    num() => 'number',
    String() => 'string',
    // An object, a list and null are one kind.
    _ => 'json',
  };

  String _wanted(String key) => _defaults.containsKey(key) ? _kind(_defaults[key]) : '';

  static bool _fits(Object? value, String want) => switch (want) {
    '' => true,
    'integer' => value is num && value.isFinite && value == value.truncateToDouble(),
    _ => _kind(value) == want,
  };

  ConfigDetails _pick(String key, String want, Object? fallback, {bool isReported = true}) {
    final active = _active;
    final stale = !_isFresh;
    if (active != null && active.values.containsKey(key)) {
      final value = active.values[key];
      if (_fits(value, want)) {
        // Of a live parameter, the answer it was taken from.
        final (version, at) = active.from[key] ?? (active.version, active.fetchedAt);
        return ConfigDetails(value, ConfigSource.remote, version: version, fetchedAt: at, stale: stale);
      }
      if (isReported && _reported.add('$key@${active.version}')) {
        _fail(ConfigErrorReason.typeMismatch, key: key, version: active.version);
      }
    }
    final inApp = _defaults[key];
    if (_defaults.containsKey(key) && _fits(inApp, want)) return ConfigDetails(inApp, ConfigSource.inApp, stale: stale);
    return ConfigDetails(fallback, ConfigSource.fallback, stale: stale);
  }

  Map<String, Object?> _all({bool isReported = false}) => Map.unmodifiable({
    for (final key in {..._defaults.keys, ...?_active?.values.keys}) key: _pick(key, _wanted(key), null, isReported: isReported).value,
  });

  // --- Fetching (RC-116, RC-121, RC-122) ---

  /// The larger of the application's floor and the server's, or an hour before the server said.
  Duration get _interval {
    final floor = (options?.refreshInterval ?? Duration.zero).inSeconds.clamp(300, _intervalMost);
    return Duration(seconds: max(floor, _serverInterval ?? _intervalDefault));
  }

  /// A fleet does not come back at once (RC-116).
  Duration get _jittered => _interval * (0.9 + _dice.nextDouble() * 0.2);

  /// One timer for what is due, whatever how often it is put off (9.5).
  void _schedule(Duration after) {
    _dueAt = core.clock.ticks() + after;
    _arm();
  }

  void _arm() {
    final due = _dueAt;
    final armed = _armedAt;
    if (due == null || (armed != null && armed <= due)) return;
    _armedAt = due;
    core.after(due - core.clock.ticks(), () {
      if (_armedAt != due) return;
      _armedAt = null;
      final now = _dueAt;
      if (now == null) return;
      if (core.clock.ticks() < now) return _arm();
      _dueAt = null;
      _refreshNow();
    });
  }

  /// The timer's fetch. While hidden nothing is fetched (FL-072): [shown] does.
  void _refreshNow() {
    if (!isStarted || core.isHidden || _isStopped) return;
    if (!_adoptFromAnotherTab()) unawaited(_fetch());
  }

  /// RC-123: on the web, the answer that another tab fetched within the interval is this one's.
  bool _adoptFromAnotherTab({bool isLaunch = false}) {
    if (core.platform.os.platform != 'web') return false;
    final fetchedAt = core.store.read(_timingKey)?['fetchedAt'];
    // The answers are read only once the time says that there is something to take.
    if (fetchedAt is! int) return false;
    final age = Duration(milliseconds: core.clock.now() - fetchedAt);
    // A timer allows for its jitter, or it would find this tab's own fetch and skip.
    if (age < Duration.zero || age >= _interval * (isLaunch ? 1.0 : 0.9)) return false;
    final record = core.store.read(_key);
    final newest = ConfigAnswer.of(record?['staged']) ?? ConfigAnswer.of(record?['active']);
    if (newest == null || !_isBound(newest)) return false;
    _fetchedAt = fetchedAt;
    _lastFetch = (ticks: core.clock.ticks() - age, at: fetchedAt);
    if (newest.etag != (_staged ?? _active)?.etag) {
      _receive(newest, isUserChange: _isSwitched);
      _isSwitched = false;
    } else {
      _isAnswered = true;
      _isFresh = true;
      _settle(_staged == null);
    }
    _schedule(_jittered - age);
    return true;
  }

  void _contextChanged() {
    if (!_isOpened || !isStarted || _isStopped || _isContextDue) return;
    _isContextDue = true;
    core.after(_contextDelay, () {
      _isContextDue = false;
      if (core.isHidden) {
        _isContextStale = true;
      } else {
        unawaited(_fetchAfter());
      }
    });
  }

  /// With the context as it is now: after the fetch on its way, which has the old one.
  Future<void> _fetchAfter() async {
    await _flight;
    if (isStarted) await _fetch();
  }

  /// Joins the fetch on its way.
  Future<bool> _fetch() => !isStarted
      ? Future.value(false)
      : _flight ??= core.safelyLater(false, _fetchOnce).whenComplete(() => _flight = null);

  Future<bool> _fetchOnce() async {
    final isSwitched = _isSwitched;
    final user = core.identity.userId;
    _isContextStale = false;
    final got = await _exchange(user);
    if (!isStarted) return false;
    if (got == null) {
      _settle(false);
      return false;
    }
    _failures = 0;
    _pacer.answered();
    _fetchedAt = core.clock.now();
    _lastFetch = core.clock.moment();
    _serverInterval = got.interval;
    // RC-117: an answer for a user who has since changed is dropped, and the new one's asked at once.
    if (user != core.identity.userId) return _fetchOnce();
    if (isSwitched) _isSwitched = false;
    final answer = got.answer;
    if (answer != null) {
      _receive(answer, isUserChange: isSwitched);
    } else {
      // RC-042: nothing changed: what is held is this context's answer.
      final held = _staged ?? _active;
      final isAnothers = held != null && held.user != userHash(user);
      held?.user = userHash(user);
      if (isSwitched && _staged != null) activate();
      _isFresh = true;
      if (!_isAnswered) {
        _isAnswered = true;
        _settle(_staged == null);
      }
      if (isAnothers) {
        _persist();
      } else {
        _persistTiming();
      }
    }
    _schedule(_jittered);
    return true;
  }

  /// One request: the interval, and the answer or null when nothing changed; null when it failed, which is told, with the next try
  /// scheduled.
  Future<({int? interval, ConfigAnswer? answer})?> _exchange(String? user) async {
    if (_isStopped) return null;
    if (!_pacer.isOpen) {
      _schedule(_pacer.left);
      return null;
    }
    final isListed = await core.health.lists('config');
    if (!isStarted) return null;
    if (!isListed) {
      if (core.health.isKnown) {
        _schedule(_healthAgain);
        _fail(ConfigErrorReason.capabilityMissing);
      } else {
        _retry();
        _fail(ConfigErrorReason.network);
      }
      return null;
    }
    final answer = await core.client.send(
      'POST',
      '/v1/config-databases/${Uri.encodeComponent(options?.databaseId ?? '')}/fetch',
      body: Body.json(_context(user)),
      timeout: options?.timeout ?? Client.timeout,
    );
    if (!isStarted) return null;
    final status = answer.status;
    if (status == 429) {
      _pacer.paused(answer.retryAfter);
      _schedule(_pacer.left);
      _fail(ConfigErrorReason.rateLimited, status: status);
      return null;
    }
    if (status == 401 || status == 403 || status == 404) {
      _isStopped = true;
      _dueAt = null;
      _fail(status == 404 ? ConfigErrorReason.notFound : ConfigErrorReason.refused, status: status);
      core.say('The server refused the config fetch: the values kept stay, and nothing is fetched until the next launch.');
      return null;
    }
    if (status == 0) {
      _retry();
      _fail(answer.reason == 'timeout' ? ConfigErrorReason.timeout : ConfigErrorReason.network);
      return null;
    }
    final body = answer.body;
    if (status == 200 && body is Map<String, Object?>) {
      final said = body['refreshIntervalSeconds'];
      final interval = said is int && said > 0 ? min(said, _intervalMost) : _serverInterval;
      if (body['notModified'] == true) return (interval: interval, answer: null);
      final release = core.release;
      if (body case {'etag': final String etag, 'values': final Map<String, Object?> values} when release != null) {
        final version = body['version'];
        final experiments = body['experiments'];
        final live = body['live'];
        if (body['warnings'] case final List<Object?> warnings when warnings.isNotEmpty) {
          core.say('The server treated ${warnings.length} parts of the context as absent.');
        }
        return (
          interval: interval,
          answer: ConfigAnswer(
            version: version is int ? version : null,
            values: values,
            experiments: experiments is Map<String, Object?> ? experiments : const {},
            live: live is List<Object?> ? live : const [],
            etag: etag,
            fetchedAt: core.clock.now(),
            appVersion: release.version,
            appBuild: release.build,
            user: userHash(user),
          ),
        );
      }
    }
    _retry();
    _fail(status >= 300 && status < 500 ? ConfigErrorReason.refused : ConfigErrorReason.network, status: status);
    return null;
  }

  void _retry() {
    _failures += 1;
    final ceiling = min(_interval.inMilliseconds, 10000 << min(_failures - 1, 20)) * (0.5 + _dice.nextDouble() / 2);
    _schedule(Duration(milliseconds: min(_jittered.inMilliseconds, ceiling.round())));
  }

  /// Section 9.2's context: what 9.3 says of the application and what it passed, nothing else (RC-118).
  Map<String, Object?> _context(String? user) {
    final release = core.release;
    final locale = options?.locale;
    return {
      'installationId': ?_installation(),
      'userId': ?user,
      'platform': core.platform.os.platform,
      'os': osFacts(core.platform.os),
      'app': {'version': release?.version, 'build': ?release?.build, 'id': ?release?.id},
      'locale': ?((locale == null ? null : languageTag(locale)) ?? localeTag),
      if (_attributes.isNotEmpty) 'attributes': _attributes,
      'sdk': sdkFacts,
      'etag': ?(_staged ?? _active)?.etag,
    };
  }

  /// At most 20, keys by the pattern, strings of at most 256 characters (section 9.2 of Remote Config).
  void _merge(Map<String, Object?> given) {
    for (final MapEntry(:key, :value) in given.entries) {
      if (value == null) {
        _attributes.remove(key);
      } else if (!_attributeKey.hasMatch(key)) {
        core.say('setAttributes: "$key" is not an attribute key (a letter, then up to 39 letters, digits or underscores); left out.');
      } else if (!(value is bool || (value is num && value.isFinite) || (value is String && value.length <= 256))) {
        core.say('setAttributes: the value of "$key" is not a bool, a finite number or a String of at most 256 characters; left out.');
      } else if (!_attributes.containsKey(key) && _attributes.length >= _mostAttributes) {
        core.say('setAttributes: at most $_mostAttributes attributes; "$key" was left out.');
      } else {
        _attributes[key] = value;
      }
    }
  }

  void _fail(ConfigErrorReason reason, {String? key, int? version, int? status}) {
    core.say('Remote config: ${reason.code}.');
    if (!_errors.isClosed) _errors.add(ConfigError(reason, key: key, version: version, status: status));
  }
}
