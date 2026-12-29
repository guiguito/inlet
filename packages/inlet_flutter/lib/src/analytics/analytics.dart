import 'dart:async';

import '../core/context.dart';
import '../core/identity.dart';
import '../core/module.dart';
import '../core/pacer.dart';
import '../core/client.dart';
import '../core/store.dart';
import '../core/text.dart';
import 'event_queue.dart';
import 'event_rules.dart';

/// Which of the standard events are sent. Each is on unless turned off; without `appStarted`, sessions, retention and crash-free
/// sessions have no data.
final class StandardEvents {
  /// Every one of them, unless turned off.
  const StandardEvents({this.appInstalled = true, this.appUpdated = true, this.appStarted = true, this.sessionCrashed = true});

  /// `app_installed`, the first time analytics runs for an installation.
  final bool appInstalled;

  /// `app_updated`, when the version or build of the application changes.
  final bool appUpdated;

  /// `app_started`, at the start of every session.
  final bool appStarted;

  /// `session_crashed`, for a session that ended in a crash.
  final bool sessionCrashed;
}

/// The options of `Inlet.analytics`.
final class AnalyticsOptions extends ModuleOptions {
  /// Targets the analytics database with the ID [databaseId], which begins with `adb_`.
  const AnalyticsOptions({
    required super.databaseId,
    this.enabled,
    this.attribution,
    this.experiments = const {},
    this.sessionTimeout = const Duration(minutes: 30),
    this.flushInterval,
    this.batchSize = 50,
    this.queueSize = 1000,
    this.timeout = const Duration(seconds: 20),
    this.standardEvents = const StandardEvents(),
    this.beforeSend,
  });

  /// Null follows what the person last chose, and is on for one who never did. `false` starts off without it being their choice;
  /// `true` overrides a stored no.
  final bool? enabled;

  /// Where the person came from, on every event.
  final String? attribution;

  /// The variants the application puts the person in, at most five.
  final Map<String, String> experiments;

  /// How long without activity ends a session: 1 to 240 minutes.
  final Duration sessionTimeout;

  /// How long an event waits for others before it is sent; 10 seconds, 5 on the web, when null.
  final Duration? flushInterval;

  /// How many events one request holds, at most 100.
  final int batchSize;

  /// How many events wait at most; past it the oldest go.
  final int queueSize;

  /// How long one request may take.
  final Duration timeout;

  /// Which standard events are sent.
  final StandardEvents standardEvents;

  /// Given each event before it is queued; returns it, a changed one, or null to drop it. A hook that throws lets nothing leave.
  final Map<String, Object?>? Function(Map<String, Object?> event)? beforeSend;
}

/// Why an event will not reach the server.
enum AnalyticsDropReason {
  /// Analytics is off.
  disabled('disabled'),

  /// A bound of the event was exceeded.
  bounds('bounds'),

  /// `beforeSend` dropped it, or threw.
  beforeSend('beforeSend'),

  /// Too many events waited.
  queueFull('queue-full'),

  /// The server refused it.
  refused('refused'),

  /// It named neither an installation nor a user.
  missingIdentity('missing-identity');

  const AnalyticsDropReason(this.code);

  /// The string of `inlet-sdk`.
  final String code;
}

/// An event that was dropped.
final class AnalyticsDrop {
  /// The [reason], and what is known of the event.
  const AnalyticsDrop(this.reason, {this.eventId, this.name, this.code, this.field});

  /// Why.
  final AnalyticsDropReason reason;

  /// The ID of the event, or null when it was not made.
  final String? eventId;

  /// Its name.
  final String? name;

  /// The server's or the rules' code, such as `invalid_event`.
  final String? code;

  /// The field that was wrong.
  final String? field;

  @override
  String toString() => 'AnalyticsDrop(${[reason.code, ?name, ?code, ?field].join(', ')})';
}

/// How the application is used. See `Inlet.analytics`.
abstract final class InletAnalytics {
  /// Queues one event with [name] of up to 64 letters, digits, `_ . : -`. A param is a `bool`, a finite `num` or a `String`.
  /// It returns at once, and an event that cannot be sent is told to [dropped].
  void track(String name, {String? category, Map<String, Object?>? params, DateTime? timestamp, String? attribution, Map<String, String>? experiments});

  /// Tracks `screen_viewed` with the [screen] the person sees.
  void screen(String screen, [Map<String, Object?> params = const {}]);

  /// Where the person came from, on every later event; null for none.
  void setAttribution(String? attribution);

  /// The variant of an experiment, on every later event; null clears it. At most five.
  void setExperiment(String key, String? variant);

  /// Off, nothing is made, tracked or sent, and the choice is kept. With [forget], the installation and what was kept with it is
  /// deleted, here and in what the other modules have waiting.
  void setEnabled(bool isEnabled, {bool forget = false});

  /// The ID of this installation, or null while analytics is off.
  String? getInstallationId();

  /// The ID of the current session, or null.
  String? getSessionId();

  /// Sends what waits, and ends when all has left or cannot, or [timeout] is over.
  Future<void> flush({Duration timeout});

  /// The events that will not reach the server.
  Stream<AnalyticsDrop> get dropped;
}

/// The module behind [InletAnalytics].
final class AnalyticsModule extends InletModule<AnalyticsOptions> implements InletAnalytics {
  /// By `Inlet` alone.
  AnalyticsModule(super.core) : super(name: 'analytics', prefix: 'adb_');

  static const _standardCategory = 'standard';
  static const _writeAfter = Duration(milliseconds: 500);
  static const _mostBytes = 256 * 1024 - 256;

  /// A segment of the queue, or what was held.
  static final _ourKey = RegExp(r'^events-[0-9a-f]+-(q\d+|held)-');

  final _dropped = StreamController<AnalyticsDrop>.broadcast();
  late final Pacer _pacer = Pacer(core.clock);
  EventQueue? _queue;

  /// Tracked before the store, the version or a session was known, and on the device under a key of its own meanwhile.
  final _held = <({Map<String, Object?> raw, String? attribution, Map<String, String>? experiments})>[];
  final _whenOpened = <void Function()>[];
  final _onTheWay = <String>{};

  /// The names of events that were wrong, and said to be.
  final _told = <String>{};
  static const _mostTold = 100;

  bool _isOpened = false;
  bool _isOn = false;

  /// What `setEnabled` said in this run.
  bool? _choice;
  bool _hasLaunched = false;
  Duration? _armedAt;
  Future<void>? _loading;
  bool _isWriteArmed = false;
  int _generation = 0;
  int _mostInBatch = 50;
  Future<void>? _sending;

  String? _attribution;
  var _experiments = <String, String>{};
  var _configKeys = <String>{};

  /// RC-129: the experiments of the config module's answer, once it said.
  Map<String, String>? _fromConfig;
  var _state = <String, Object?>{};

  @override
  Stream<AnalyticsDrop> get dropped => _dropped.stream;

  // --- The calls ---

  @override
  void track(String name, {String? category, Map<String, Object?>? params, DateTime? timestamp, String? attribution, Map<String, String>? experiments}) {
    if (!may('track')) return;
    core.safely(null, () {
      if (_isRefusedNow) return _drop(AnalyticsDropReason.disabled, name: name);
      // Activity first: a session that is over begins anew, so its `app_started` is queued ahead of this event (AN-229).
      final session = _isOn ? core.identity.sessionId(isActivity: true) : null;
      final raw = <String, Object?>{
        'eventId': uuidV7(core.clock.now()),
        'timestamp': timestamp == null ? core.clock.iso() : timestamp.toUtc().toIso8601String(),
        'name': name,
        if (category != null && category.isNotEmpty) 'category': category,
        'userId': ?core.identity.userId,
        'sessionId': ?session,
        // The application may change its own afterwards.
        if (params != null && params.isNotEmpty) 'params': {...params},
        ..._context(),
      };
      final call = (raw: raw, attribution: attribution, experiments: experiments == null ? null : {...experiments});
      if (_isOpened && core.isInFront) {
        _release();
        _admit(call.raw, call.attribution, call.experiments);
      } else {
        _hold(call);
      }
      _sendIfHidden();
    });
  }

  @override
  void screen(String screen, [Map<String, Object?> params = const {}]) =>
      track('screen_viewed', category: _standardCategory, params: {...params, 'screen': screen});

  @override
  void setAttribution(String? attribution) {
    if (!may('setAttribution')) return;
    core.safely(null, () => _onceOpened(() {
      _attribution = attribution == null ? null : _cut(attribution, longestAttribution);
      _writeState();
    }));
  }

  @override
  void setExperiment(String key, String? variant) {
    if (!may('setExperiment')) return;
    core.safely(null, () => _onceOpened(() {
      // The application's own from now on: the config module no longer clears it (RC-129).
      _configKeys.remove(key);
      if (variant == null) {
        _experiments.remove(key);
      } else {
        _put(key, variant);
      }
      _writeState();
    }));
  }

  @override
  void setEnabled(bool isEnabled, {bool forget = false}) {
    if (!may('setEnabled')) return;
    core.safely(null, () {
      _choice = isEnabled;
      if (isEnabled) {
        core.store.remove(Store.optOut);
        if (_isOpened && !_isOn) {
          _enable();
          _loadOthers();
        }
        return;
      }
      core.store.write(Store.optOut, {'optedOut': true});
      // What waits is kept, so it is on the device now.
      _queue?.write();
      _turnOff();
      if (forget) {
        _whenOpened.clear();
        core.identity.forget();
      }
    });
  }

  @override
  String? getInstallationId() => may('getInstallationId') && _isOn ? core.identity.installationFor(isConfig: false) : null;

  @override
  String? getSessionId() => may('getSessionId') && _isOn ? core.identity.currentSessionId : null;

  /// RC-129, by the config module at every activation. Those the application set stay as they are.
  void recordExperiments(Map<String, String> experiments) {
    _fromConfig = {...experiments};
    if (_isOpened) _applyConfig();
  }

  // --- The module's life ---

  @override
  void start() {
    final options = this.options;
    if (options == null) return;
    _queue = EventQueue(core, ending, options.queueSize < 1 ? 1 : options.queueSize);
    _mostInBatch = options.batchSize.clamp(1, 100);
    // Before the store is open, so that it keeps what is tracked meanwhile.
    if (options.enabled == true) core.store.remove(Store.optOut);
    core.identity.sessionTimeout = Duration(minutes: options.sessionTimeout.inMinutes.clamp(1, 240));
  }

  @override
  void opened() {
    _isOpened = true;
    final isOn = _choice ?? options?.enabled ?? !core.store.has(Store.optOut);
    _readState();
    for (final call in _whenOpened.toList()) {
      call();
    }
    _whenOpened.clear();
    if (isOn) {
      _enable();
    } else {
      _dropHeld();
    }
    // One whose `close` came first writes what waits.
    if (core.isClosing) {
      _release();
      _queue?.write();
    } else if (_held.isNotEmpty) {
      _arm();
    }
  }

  @override
  void inFront() {
    if (!_isOn) return;
    _launch();
    _announce(SessionTrigger.launch);
    _release();
    final queue = _queue;
    final session = core.identity.sessionId(isActivity: false);
    if (queue == null || session == null) return;
    for (final one in queue.items.where((one) => one.needsSession && !_onTheWay.contains(one.id)).toList()) {
      one.event['sessionId'] = session;
      one.needsSession = false;
      queue.rewrite(one);
    }
  }

  @override
  void sessionStarted(InletSession session, SessionTrigger trigger) {
    _followOptOut();
    if (!_isOn) return;
    _launch();
    _announce(trigger);
  }

  @override
  void crashFlagged(CrashFlag flag) {
    if (_isOn && _isOpened) _sendCrash(flag);
  }

  @override
  void looked() {
    if (_isOn) _loadOthers();
  }

  @override
  void hidden() {
    _followOptOut();
    _release();
    _queue?.write();
    _sendNow();
  }

  @override
  void shown(Duration away) {
    _followOptOut();
    if (_queue?.items.isNotEmpty ?? false) unawaited(_send());
  }

  @override
  void leave() => _queue?.write();

  @override
  void analyticsSwitched() {
    // Not by this module, which says so first: another window was told to forget.
    if (core.identity.isAnalyticsOn || !_isOn) return;
    _isOn = false;
    _dropHeld();
    _dropQueue();
  }

  @override
  void forgetInstallation() {
    _generation += 1;
    _queue?.clear();
    _onTheWay.clear();
    _hasLaunched = false;
    _attribution = null;
    _experiments = {};
    _configKeys = {};
    _state = {};
    // Of every database and run: all of it is this person's (AN-225).
    for (final key in core.store.keys('${Store.events}-')) {
      if (_ourKey.hasMatch(key)) core.store.remove(key);
    }
    // What is held has no installation yet: what was tracked before the forget went with the no that asked for it.
    for (final call in _held) {
      _writeHeld(call);
    }
  }

  @override
  void evicted(String key) {
    for (final one in _queue?.evicted(key) ?? const <Queued>[]) {
      _drop(AnalyticsDropReason.queueFull, id: one.id, name: _name(one.event));
    }
  }

  @override
  void refused() {
    _dropHeld();
    final queue = _queue;
    if (queue == null) return;
    for (final one in queue.items.toList()) {
      _drop(AnalyticsDropReason.disabled, id: one.id, name: _name(one.event));
      queue.remove([one]);
    }
  }

  @override
  Future<void> sendAll() async {
    _release();
    _queue?.write();
    if (_isOn) _loadOthers();
    await _send();
  }

  @override
  void closed() => unawaited(_dropped.close());

  // --- Enable and disable (AN-225) ---

  /// Before the store is open, whether what is tracked now is refused.
  bool get _isRefusedNow => _isOpened
      ? !_isOn
      : !(_choice ?? options?.enabled ?? !(core.store.isOpen && _hasOptedOut));

  /// Read, not looked for: a page's storage is listed whole to say that a key is not there.
  bool get _hasOptedOut => core.store.read(Store.optOut) != null;

  /// A no that another window wrote, seen where something is written or sent, not at each event. What waits is dropped.
  void _followOptOut() {
    if (!_isOn || !_hasOptedOut) return;
    // That window may have forgotten too, which is followed first: it turns analytics off itself.
    core.identity.followTheDevice();
    if (!_isOn) return;
    _turnOff();
    _dropQueue();
  }

  void _dropQueue() {
    final queue = _queue;
    if (queue == null) return;
    for (final one in queue.items.toList()) {
      _drop(AnalyticsDropReason.disabled, id: one.id, name: _name(one.event));
    }
    queue.remove(queue.items.toList());
  }

  void _turnOff() {
    _isOn = false;
    _hasLaunched = false;
    core.identity.setAnalyticsOn(false);
    _dropHeld();
  }

  void _enable() {
    _isOn = true;
    core.store.remove(Store.optOut);
    core.identity.setAnalyticsOn(true);
    _applyConfig();
    // AN-241: a page may close before anything was sent, and only a deployment that is known to list analytics is sent to then.
    if (core.platform.os.platform == 'web') unawaited(core.health.lists('analytics'));
    if (core.isClosing) return;
    if (core.isInFront) {
      _launch();
      core.identity.sessionId(isActivity: true);
      _announce(SessionTrigger.launch);
      _release();
    }
    core.identity.pendingFlags().forEach(_sendCrash);
  }

  // --- The standard events (AN-228 to AN-230) ---

  /// `app_installed` and `app_updated`, once a run, and before its `app_started`.
  void _launch() {
    final release = core.release;
    final installation = core.identity.installationFor(isConfig: false);
    if (_hasLaunched || !_isOn || !_isOpened || core.isClosing || release == null || installation == null) return;
    _hasLaunched = true;
    // Another tab may have written it since.
    final stored = core.store.read(Identity.state);
    _state = {'installed': stored?['installed'], 'version': stored?['version'], 'build': stored?['build']};
    final standard = options?.standardEvents ?? const StandardEvents();
    if (_state['installed'] != installation) {
      if (standard.appInstalled) _standardEvent('app_installed', const {});
      _state['installed'] = installation;
    }
    if (_state['version'] case final String before when before != release.version || _state['build'] != release.build) {
      if (standard.appUpdated) {
        _standardEvent('app_updated', {'previousVersion': before, 'previousBuild': ?_text(_state['build'])});
      }
    }
    _state['version'] = release.version;
    _state['build'] = release.build;
    // The events are on the device before what says they were made.
    _writeState();
  }

  void _announce(SessionTrigger trigger) {
    if (!_isOn || core.isClosing || !core.identity.announce()) return;
    if (!(options?.standardEvents.appStarted ?? true)) return;
    final isLaunch = trigger == SessionTrigger.launch;
    // AN-228: that of the launch is decided when it is first sent.
    _standardEvent('app_started', {'trigger': trigger.name, if (!isLaunch) 'crashReporting': core.runs.isWatched}, resolve: isLaunch);
  }

  void _sendCrash(CrashFlag flag) {
    if (options?.standardEvents.sessionCrashed ?? true) {
      final version = flag.appVersion;
      _standardEvent('session_crashed', {'kind': flag.kind, 'crashedAt': core.clock.iso(flag.at)}, envelope: {
        'sessionId': flag.sessionId,
        'installationId': ?flag.installationId,
        if (version != null) 'app': {'version': version, 'build': ?flag.appBuild, 'id': ?core.release?.id},
      });
    }
    // The flag goes once its event is on the device.
    core.identity.settleFlag(flag);
  }

  void _standardEvent(String name, Map<String, Object?> params, {bool resolve = false, Map<String, Object?> envelope = const {}}) {
    _admit({
      'eventId': uuidV7(core.clock.now()),
      'timestamp': core.clock.iso(),
      'name': name,
      'category': _standardCategory,
      'userId': ?core.identity.userId,
      'sessionId': ?core.identity.currentSessionId,
      if (params.isNotEmpty) 'params': params,
      ..._context(),
      ...envelope,
    }, null, null, standard: true, resolve: resolve);
    _queue?.write();
  }

  // --- From a call to the queue ---

  Map<String, Object?> _context() {
    final os = core.platform.os;
    return {
      'platform': os.platform,
      'os': osFacts(os),
      'runtime': ?runtimeFacts(os),
      'locale': ?localeTag,
      'sdk': sdkFacts,
    };
  }

  String get _heldKey => Store.keyOf(Store.events, core.runs.id, 'held', ending);

  void _hold(({Map<String, Object?> raw, String? attribution, Map<String, String>? experiments}) call) {
    _held.add(call);
    if (_held.length > (options?.queueSize ?? 1)) {
      final gone = _held.removeAt(0).raw;
      _drop(AnalyticsDropReason.queueFull, id: _text(gone['eventId']), name: _name(gone));
    }
    _writeHeld(call);
    if (_isOpened) _arm();
  }

  void _writeHeld(({Map<String, Object?> raw, String? attribution, Map<String, String>? experiments}) call) =>
      core.store.append(_heldKey, [{'raw': call.raw, 'attribution': ?call.attribution, 'experiments': ?call.experiments}]);

  /// What was held goes through the rules and into the queue, with what is known now.
  void _release() {
    if (!_isOpened || !_isOn || _held.isEmpty) return;
    final held = _held.toList();
    _held.clear();
    for (final call in held) {
      // The session that has begun since.
      call.raw['sessionId'] ??= core.identity.currentSessionId;
      if (call.raw['sessionId'] == null) call.raw.remove('sessionId');
      _admit(call.raw, call.attribution, call.experiments);
    }
    _queue?.write();
    core.store.remove(_heldKey);
  }

  void _dropHeld() {
    if (_held.isEmpty) return;
    for (final call in _held) {
      _drop(AnalyticsDropReason.disabled, id: _text(call.raw['eventId']), name: _name(call.raw));
    }
    _held.clear();
    core.store.remove(_heldKey);
  }

  /// The version, the installation and the sticky values; then the rules, `beforeSend`, and the rules again (AN-222, AN-234).
  void _admit(Map<String, Object?> raw, String? attribution, Map<String, String>? experiments, {bool standard = false, bool resolve = false}) {
    final release = core.release;
    final queue = _queue;
    // Under a test there is no installation, and nothing leaves (FL-010).
    if (release == null || queue == null || core.isMuted) return;
    // A hook or a listener may forget, and then nothing of this event is kept.
    final generation = _generation;
    raw['app'] ??= {'version': release.version, 'build': ?release.build, 'id': ?release.id};
    raw['installationId'] ??= core.identity.installationFor(isConfig: false);
    if (core.identity.isEphemeral) raw['ephemeral'] = true;
    final sticky = attribution ?? _attribution;
    if (sticky != null && sticky.isNotEmpty) raw['attribution'] = sticky;
    final all = {..._experiments, ...?experiments};
    if (all.isNotEmpty) raw['experiments'] = all;

    var event = _checked(raw);
    final hook = options?.beforeSend;
    if (event != null && hook != null) {
      final id = event['eventId'];
      final name = _name(event);
      final given = core.ask('beforeSend', () => hook(event!))?.given;
      // The server knows by its ID an event that comes twice.
      event = given == null ? null : _checked({...given, 'eventId': id});
      if (given == null) _drop(AnalyticsDropReason.beforeSend, id: '$id', name: name);
    }
    if (event == null || generation != _generation) return;
    final one = Queued(event, standard: standard, resolve: resolve, needsSession: event['sessionId'] == null && !core.isInFront);
    for (final gone in queue.add(one)) {
      _drop(AnalyticsDropReason.queueFull, id: gone.id, name: _name(gone.event));
    }
    _armWrite();
    if (queue.items.length >= _mostInBatch && !core.isHidden) scheduleMicrotask(() => unawaited(_send()));
    _arm();
  }

  Map<String, Object?>? _checked(Map<String, Object?> raw) {
    final result = validateEvent(raw);
    final event = result.event;
    if (event != null) return event;
    final name = _name(raw);
    final words = 'The event "${name == null ? '' : _cut(name, 64)}" was dropped: ${[result.code, ?result.field].join(' ')}.';
    // Once for each name, whatever is wrong with it.
    if (_told.length < _mostTold && _told.add('$name')) {
      core.warn(words);
    } else {
      core.say(words);
    }
    _drop(
      result.code == 'missing_identity' ? AnalyticsDropReason.missingIdentity : AnalyticsDropReason.bounds,
      id: _text(raw['eventId']), name: name, code: result.code, field: result.field,
    );
    return null;
  }

  void _drop(AnalyticsDropReason reason, {String? id, String? name, String? code, String? field}) {
    if (_dropped.isClosed) return;
    core.say('An event was dropped: ${reason.code}.');
    _dropped.add(AnalyticsDrop(reason, eventId: id, name: name, code: code, field: field));
  }

  static String? _text(Object? value) => value is String ? value : null;
  static String? _name(Map<String, Object?> event) => _text(event['name']);

  // --- The sticky values (AN-224) ---

  void _onceOpened(void Function() call) => _isOpened ? call() : _whenOpened.add(call);

  String _cut(String text, int most) => truncateText(sanitizeText(text), most);

  bool _put(String key, String variant) {
    if (!experimentKey.hasMatch(key) || reservedKeys.contains(key)) {
      core.say('setExperiment: "$key" cannot be an experiment key (1 to 40 letters, digits, "_", "." or "-"); refused.');
      return false;
    }
    if (!_experiments.containsKey(key) && _experiments.length >= mostExperiments) {
      core.say('setExperiment: at most $mostExperiments experiments; "$key" was refused. Clear one with setExperiment(key, null).');
      return false;
    }
    _experiments[key] = _cut(variant, longestVariant);
    return true;
  }

  void _applyConfig() {
    final given = _fromConfig;
    if (given == null) return;
    final mine = _configKeys;
    _experiments.removeWhere((key, _) => mine.contains(key) && !given.containsKey(key));
    _configKeys = {};
    for (final MapEntry(:key, :value) in given.entries) {
      // The application's own experiment on the same key stays as it set it.
      if (_experiments.containsKey(key) && !mine.contains(key)) continue;
      if (_put(key, value)) _configKeys.add(key);
    }
    _writeState();
  }

  void _readState() {
    final stored = core.store.read(Identity.state) ?? const <String, Object?>{};
    _state = {'installed': stored['installed'], 'version': stored['version'], 'build': stored['build']};
    _attribution = _text(stored['attribution']);
    _experiments = {};
    if (stored['experiments'] case final Map<String, Object?> kept) {
      for (final MapEntry(:key, :value) in kept.entries) {
        if (value is String) _put(key, value);
      }
    }
    final named = options?.experiments ?? const <String, String>{};
    _configKeys = {
      if (stored['config'] case final List<Object?> keys)
        for (final key in keys)
          if (key is String && !named.containsKey(key) && _experiments.containsKey(key)) key,
    };
    final attribution = options?.attribution;
    if (attribution != null) _attribution = _cut(attribution, longestAttribution);
    named.forEach(_put);
  }

  /// While analytics is on alone: off, the opt-out is all that is written (AN-225).
  void _writeState() {
    if (!_isOn || !_isOpened) return;
    core.store.write(Identity.state, {
      ..._state,
      'attribution': _attribution,
      'experiments': _experiments,
      'config': _configKeys.toList(),
    });
  }

  // --- The device and the server ---

  /// What other runs left, a segment a turn (9.5): a thousand events are several milliseconds.
  void _loadOthers() {
    if (_queue == null || !_isOpened) return;
    _loading ??= core.safelyLater(null, _load).whenComplete(() => _loading = null);
  }

  Future<void> _load() async {
    final queue = _queue;
    if (queue == null) return;
    final generation = _generation;
    bool isStale() => generation != _generation || !_isOn || core.isOver;
    var at = 0;
    for (final key in core.store.keys('${Store.events}-')) {
      if (!key.endsWith('-$ending') || key == _heldKey || !_ourKey.hasMatch(key) || queue.holds(key) || !core.runs.mayTake(key)) continue;
      if (key.contains('-held-')) {
        _takeHeld(key);
      } else {
        final added = queue.load(key, at);
        at += added.loaded;
        for (final gone in added.dropped) {
          _drop(AnalyticsDropReason.queueFull, id: gone.id, name: _name(gone.event));
        }
      }
      await core.wait(Duration.zero);
      if (isStale()) return;
    }
    // What another run left goes at once; what this one tracked keeps its time.
    if (at > 0) _arm(Duration.zero);
  }

  /// What another run tracked before it knew its version takes this one's (FL-006).
  void _takeHeld(String key) {
    for (final row in core.store.rows(key)) {
      if (row['raw'] case final Map<String, Object?> raw) {
        final experiments = row['experiments'];
        _admit(raw, _text(row['attribution']), {
          if (experiments is Map<String, Object?>)
            for (final MapEntry(:key, :value) in experiments.entries)
              if (value is String) key: value,
        });
      }
    }
    _queue?.write();
    core.store.remove(key);
  }

  void _armWrite() {
    if (_isWriteArmed) return;
    _isWriteArmed = true;
    core.after(_writeAfter, () {
      _isWriteArmed = false;
      _followOptOut();
      _queue?.write();
    });
  }

  /// One timer for what waits, and none while nothing does (9.5). Not before `/v1/health` would be asked again.
  void _arm([Duration? after]) {
    final interval = options?.flushInterval ?? Duration(seconds: core.platform.os.platform == 'web' ? 5 : 10);
    var wait = after ?? (interval < const Duration(milliseconds: 100) ? const Duration(milliseconds: 100) : interval);
    final health = core.health.untilNext('analytics');
    if (health > wait) wait = health;
    final due = core.clock.ticks() + wait;
    final armed = _armedAt;
    if (armed != null && armed <= due) return;
    _armedAt = due;
    core.after(wait, () {
      if (_armedAt != due) return;
      _armedAt = null;
      _release();
      unawaited(_send());
    });
  }

  void _sendIfHidden() {
    if (!core.isHidden) return;
    _queue?.write();
    _sendNow();
  }

  void _sendNow() => core.platform.os.platform == 'web' ? _sendAndLeave() : unawaited(_send());

  Future<void> _send() => _sending ??= core.safelyLater(null, _sendBatches).whenComplete(() => _sending = null);

  String get _path => '/v1/analytics-databases/${options?.databaseId}/batch';

  Future<void> _sendBatches() async {
    final queue = _queue;
    if (queue == null || !_isOpened) return;
    _followOptOut();
    var isFirst = true;
    await _loading;
    while (_isOn && !core.isOver && _pacer.isOpen && queue.items.any(_waits)) {
      if (!isFirst) await core.wait(Pacer.between);
      isFirst = false;
      // Said meanwhile: in another window, or by the client that this one closed for.
      _followOptOut();
      if (!_isOn || !await core.health.lists('analytics') || core.isOver || !_isOn) break;
      final batch = _batch(queue.items.where(_waits).toList());
      if (batch.isEmpty) break;
      final generation = _generation;
      final answer = await core.client.send('POST', _path, body: _body(batch), timeout: options?.timeout ?? Client.timeout);
      if (generation != _generation || !_settle(batch, answer)) break;
    }
    if (!core.isOver && _isOn && queue.items.isNotEmpty) _arm(_pacer.isOpen ? null : _pacer.left);
  }

  bool _waits(Queued one) => !_onTheWay.contains(one.id);

  List<Queued> _batch(Iterable<Queued> from) {
    final batch = <Queued>[];
    var bytes = 0;
    for (final one in from) {
      // AN-228: fixed at the first send, and kept for every retry.
      if (one.resolve) {
        one.resolve = false;
        one.event = {...one.event, 'params': {...?(one.event['params'] as Map<String, Object?>?), 'crashReporting': core.runs.isWatched}};
        _queue?.rewrite(one);
      }
      bytes += one.bytes + 1;
      if (batch.length >= _mostInBatch || (batch.isNotEmpty && bytes > _mostBytes)) break;
      batch.add(one);
    }
    return batch;
  }

  Body _body(List<Queued> batch) => Body.json({'sentAt': core.clock.iso(), 'events': [for (final one in batch) one.event]});

  /// Whether to go on with the next batch. What is not Inlet's answer leaves the events where they are.
  bool _settle(List<Queued> batch, Answer answer) {
    final queue = _queue;
    if (queue == null) return false;
    final status = answer.status;
    if (status == 429 || (status == 503 && answer.retryAfter > Duration.zero)) {
      _pacer.paused(answer.retryAfter);
      return false;
    }
    if (status == 413) {
      if (batch.length > 1) {
        _mostInBatch = (batch.length + 1) ~/ 2;
      } else {
        queue.remove(batch);
        _drop(AnalyticsDropReason.refused, id: batch.first.id, name: _name(batch.first.event), code: 'event_too_large');
      }
      return true;
    }
    if (answer.isOk) {
      if (answer.body case {'rejected': final List<Object?> rejected}) {
        _pacer.answered();
        queue.remove(batch);
        for (final issue in rejected) {
          if (issue case {'index': final int index, 'code': final String code} when index >= 0 && index < batch.length) {
            _drop(AnalyticsDropReason.refused, id: batch[index].id, name: _name(batch[index].event), code: code, field: _text(issue['field']));
          }
        }
        return true;
      }
    } else if (status >= 400 && status < 500) {
      // Inlet's last word on the batch: a key or a database, which sending again does not change (FD-012).
      if (answer.body case {'error': {'code': final String code}}) {
        _pacer.answered();
        queue.remove(batch);
        for (final one in batch) {
          _drop(AnalyticsDropReason.refused, id: one.id, name: _name(one.event), code: code);
        }
        return true;
      }
    }
    _pacer.failed();
    return false;
  }

  /// FL-035: the page is hidden. What fits in what is left of the 60 KiB, after what the crash module sent, leaves now.
  void _sendAndLeave() {
    final queue = _queue;
    if (queue == null || !_isOn || !_isOpened || !_pacer.isOpen || !core.health.knows('analytics')) return;
    while (true) {
      var batch = _batch(queue.items.where(_waits).toList());
      if (batch.isEmpty) return;
      var sent = core.client.sendAndLeave(_path, _body(batch));
      while (sent == null && batch.length > 1) {
        batch = batch.sublist(0, (batch.length + 1) ~/ 2);
        sent = core.client.sendAndLeave(_path, _body(batch));
      }
      if (sent == null) return;
      final ids = [for (final one in batch) one.id];
      _onTheWay.addAll(ids);
      final generation = _generation;
      unawaited(core.safelyLater(null, () async {
        final answer = await sent!;
        _onTheWay.removeAll(ids);
        // A refusal for the page leaves them; anything else is read as usual.
        if (generation == _generation && answer.status != 0) _settle(batch, answer);
      }));
    }
  }
}
