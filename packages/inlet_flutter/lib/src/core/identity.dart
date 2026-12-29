// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'clock.dart';
import 'store.dart';
import 'text.dart';

enum SessionTrigger { launch, resume, reset }

final class InletSession {
  InletSession(this.id, this.startedAt, this.lastActivityAt, {this.isAnnounced = false});

  final String id;

  /// Milliseconds since 1970, as another tab reads them.
  final int startedAt;
  int lastActivityAt;

  /// Its `app_started` is in a queue, of whichever tab or client.
  bool isAnnounced;

  Map<String, Object?> toJson() => {'id': id, 'startedAt': startedAt, 'lastActivityAt': lastActivityAt, 'announced': isAnnounced};

  static InletSession? of(Map<String, Object?>? json) => switch (json) {
    {'id': final String id, 'startedAt': final int startedAt, 'lastActivityAt': final int lastActivityAt} when normalizeUuid(id) != null =>
      InletSession(id, startedAt, lastActivityAt, isAnnounced: json['announced'] == true),
    _ => null,
  };
}

/// AN-151: a session that ended in a crash, until the analytics module has queued its event.
final class CrashFlag {
  const CrashFlag({required this.sessionId, required this.kind, required this.at, this.installationId, this.appVersion, this.appBuild});

  final String sessionId;
  final String kind;

  /// Milliseconds since 1970.
  final int at;
  final String? installationId;
  final String? appVersion;
  final String? appBuild;

  Map<String, Object?> toJson() => {
    'sessionId': sessionId, 'kind': kind, 'at': at, 'installationId': ?installationId, 'appVersion': ?appVersion, 'appBuild': ?appBuild,
  };

  static CrashFlag? of(Object? json) => switch (json) {
    {'sessionId': final String sessionId, 'kind': final String kind, 'at': final int at} when normalizeUuid(sessionId) != null => CrashFlag(
      sessionId: sessionId,
      kind: kind,
      at: at,
      installationId: normalizeUuid(json['installationId']),
      appVersion: switch (json['appVersion']) { final String version => version, _ => null },
      appBuild: switch (json['appBuild']) { final String build => build, _ => null },
    ),
    _ => null,
  };
}

/// What the identity tells the core, which tells the modules.
abstract interface class IdentityEars {
  void sessionStarted(InletSession session, SessionTrigger trigger);
  void userChanged();
  void analyticsSwitched();
  void crashFlagged(CrashFlag flag);

  /// AN-225: the installation ID leaves everything that waits.
  void forgotten();

  /// What a mark says of the identity is another.
  void identityChanged();
}

/// The one identity of every module (FL-020 to FL-025, Foundations FD-016): the session and the user in memory, and the
/// installation, which is on the device once the analytics or the config module made it.
///
/// Who may attach the installation is decided by [installationFor] alone: one that the config module made is on the device, and
/// no crash report, submission or message carries it.
final class Identity {
  Identity(this._clock, this._store, this._ears, {required bool sharesSession}) : _sharesSession = sharesSession;


  /// Of the analytics module, and gone with [forget].
  static const state = 'analytics-state';
  static const _flags = 'crash-flags';
  static const _session = 'session';
  static const _oldest = Duration(hours: 24);
  static const _writeEvery = Duration(seconds: 30);
  static const _mostFlags = 50;

  /// AN-221, set by the analytics module.
  Duration sessionTimeout = const Duration(minutes: 30);

  final InletClock _clock;
  final Store _store;
  final IdentityEars _ears;

  /// FL-021: the tabs of an origin have one, while analytics is on.
  final bool _sharesSession;

  InletSession? _current;
  Moment? _started;
  Moment? _active;
  Moment? _written;
  bool _hadSession = false;
  bool _mayBegin = false;

  String? _user;
  String? _installation;
  bool _isAnalyticsOn = false;
  bool _wasForgottenEarly = false;

  /// What the config module was given in this window. Gone from the device since, it was withdrawn in another one.
  String? _givenToConfig;

  /// Another window withdrew the installation: this one makes none until somebody agrees in it.
  bool _isWithdrawn = false;
  List<CrashFlag> _deferred = [];

  /// After `close`, `init` goes on with the session and the user of the run (FL-008).
  void goOnFrom(Identity before) {
    _user = before._user;
    _current = before._current;
    _started = before._started;
    _active = before._active;
    _hadSession = before._hadSession;
    sessionTimeout = before.sessionTimeout;
    _wasForgottenEarly = before._wasForgottenEarly;
    _isWithdrawn = before._isWithdrawn;
    _givenToConfig = before._givenToConfig;
  }

  // --- The session (FL-021, FL-022) ---

  /// The application is in front of a person: sessions begin from now on, and the first one does.
  void begin() {
    _mayBegin = true;
    sessionId(isActivity: true);
  }

  /// The current session, after a new one was begun if it is over; null before [begin]. What a person does, or a developer
  /// captures, is activity, and extends it.
  String? sessionId({required bool isActivity}) {
    if (!_mayBegin) return null;
    final current = _alive();
    if (current == null) {
      rotate(_hadSession ? SessionTrigger.resume : SessionTrigger.launch);
    } else if (isActivity) {
      _active = _clock.moment();
      current.lastActivityAt = _clock.now();
      final written = _written;
      if (written == null || _clock.since(written) >= _writeEvery) _writeSession();
    }
    return _current?.id;
  }

  /// The same without beginning one, for an error that a module captured by itself: null when none is current.
  String? get currentSessionId => _mayBegin ? _alive()?.id : null;

  void rotate(SessionTrigger trigger) {
    if (!_mayBegin) return;
    final installation = _installation;
    final over = _current;
    // AN-229: tabs that find the same session over begin the same one.
    final id = _isShared && trigger != SessionTrigger.reset && installation != null && over != null
        ? derivedSessionId(installation, over.id)
        : uuidV7(_clock.now());
    final session = InletSession(id, _clock.now(), _clock.now());
    _use(session);
    _writeSession();
    _ears.sessionStarted(session, trigger);
    _ears.identityChanged();
  }

  /// Whether this caller is the one that queues the `app_started` of the current session: once for every tab, and for a client
  /// that was closed and begun again.
  bool announce() {
    final current = _alive();
    if (current == null || current.isAnnounced) return false;
    current.isAnnounced = true;
    _writeSession();
    return true;
  }

  bool get _isShared => _sharesSession && _isAnalyticsOn;

  void _use(InletSession session) {
    _current = session;
    _hadSession = true;
    _started = _clock.moment();
    _active = _started;
  }

  InletSession? _alive() {
    if (_isShared) _followOtherTabs();
    final current = _current;
    final (started, active) = (_started, _active);
    if (current == null || started == null || active == null) return null;
    final now = _clock.now();
    final isOver = _clock.since(active) > sessionTimeout || _clock.since(started) > _oldest ||
        // Of another page, dated by the system's clock alone. One that is still to come is of a clock that was set back.
        now - current.lastActivityAt > sessionTimeout.inMilliseconds || now - current.startedAt > _oldest.inMilliseconds;
    return isOver ? null : current;
  }

  void _followOtherTabs() {
    final stored = InletSession.of(_store.read(_session));
    if (stored == null) return;
    final current = _current;
    if (current != null && current.id == stored.id) {
      current.isAnnounced |= stored.isAnnounced;
      if (stored.lastActivityAt > current.lastActivityAt) {
        current.lastActivityAt = stored.lastActivityAt;
        _active = _clock.moment();
      }
    } else if (stored.startedAt <= _clock.now() + 60000 && (current == null || stored.lastActivityAt > current.lastActivityAt)) {
      _current = stored;
      // How long ago is told by its dates.
      _started = _active = _clock.moment();
      final isOver = _clock.now() - stored.lastActivityAt > sessionTimeout.inMilliseconds;
      _hadSession = _hadSession || !isOver;
      if (!isOver) _ears.identityChanged();
    }
  }

  void _writeSession() {
    final current = _current;
    if (!_isShared || current == null) return;
    _written = _clock.moment();
    _store.write(_session, current.toJson());
  }

  /// The page is hidden. It never writes over the session of another tab, nor over later activity.
  void flushSession() {
    final stored = _isShared ? InletSession.of(_store.read(_session)) : null;
    final current = _current;
    if (stored != null && current != null && stored.id == current.id && stored.lastActivityAt < current.lastActivityAt) _writeSession();
  }

  // --- The user ---

  String? get userId => _user;

  /// Null and an empty text sign out, and are told also while nobody is signed in: SU-165 deletes the proof of who was here.
  void setUserId(String? id) {
    final cut = id == null ? '' : truncateText(sanitizeText(id), 128);
    final user = cut.isEmpty ? null : cut;
    if (user != null && user == _user) return;
    _user = user;
    _ears.userChanged();
  }

  // --- The installation (RC-119, FL-024) ---

  /// What a module sends, or null when it may not. For the config module, which asks only while its own option allows it, that is
  /// the one on the device, made when there is none. For any other it is there while analytics is on alone. Null before the store
  /// is open.
  String? installationFor({required bool isConfig}) => !_store.isOpen
      ? null
      : _isAnalyticsOn
      ? _installation
      : isConfig
      ? _forConfig()
      : null;

  String? _forConfig() {
    final stored = _stored();
    // One that cannot be read for a moment is no no.
    if (stored == null && _givenToConfig != null && _store.has(Store.installation)) return _givenToConfig;
    if (stored == null && _givenToConfig != null) _isWithdrawn = true;
    return _givenToConfig = stored ?? (_isWithdrawn ? null : _storedOrMade());
  }

  /// Somebody said yes in this window, to analytics or to the config module's own installation.
  void agree() {
    _isWithdrawn = false;
    _givenToConfig = null;
  }

  bool get isAnalyticsOn => _isAnalyticsOn;

  /// By the analytics module at each change. The first yes makes an installation, or takes the one the config module made.
  void setAnalyticsOn(bool isOn) {
    if (isOn) agree();
    if (isOn == _isAnalyticsOn) return;
    _isAnalyticsOn = isOn;
    _installation = isOn && _store.isOpen ? _storedOrMade() : null;
    if (isOn && _current != null) _writeSessionIfNone();
    _ears.identityChanged();
    _ears.analyticsSwitched();
    if (!isOn) return;
    final deferred = _deferred;
    _deferred = [];
    deferred.forEach(flagCrash);
  }

  void _writeSessionIfNone() {
    if (_isShared && _store.isOpen && _alive() != null && !_store.has(_session)) _writeSession();
  }

  /// The installation is not on the device, so that the next run is another (FL-033). Known once the store is open.
  bool get isEphemeral => !_store.isLasting(Store.installation);

  /// The folder is known: who said yes or no before it is followed now. A core that [isOver] only forgets.
  void storeOpened({bool isOver = false}) {
    if (_wasForgottenEarly) {
      _wasForgottenEarly = false;
      _ears.forgotten();
    }
    if (_isAnalyticsOn && !isOver) {
      _installation = _storedOrMade();
      _ears.identityChanged();
    }
  }

  String? _stored() => normalizeUuid(_store.read(Store.installation)?['id']);

  String _storedOrMade() {
    final stored = _stored();
    if (stored != null) return stored;
    final made = {'id': uuidV4()};
    // Of two first runs at one moment, both take the one that was written.
    if (!_store.create(Store.installation, made) && _stored() == null) _store.write(Store.installation, made);
    return _stored() ?? made['id']!;
  }

  /// RC-119, for the config module that may no longer send it. While analytics is on it stays, until [forget].
  void dropInstallation() {
    if (_isAnalyticsOn) return;
    _givenToConfig = null;
    _store.remove(Store.installation);
  }

  /// AN-225, by the analytics module: the installation, the session, what is kept with them, and, through the modules, the ID in
  /// all that waits. What is left on the device is the opt-out, which is that module's.
  void forget() {
    setAnalyticsOn(false);
    for (final key in const [Store.installation, state, _flags, _session]) {
      _store.remove(key);
    }
    _deferred = [];
    _givenToConfig = null;
    _current = null;
    _hadSession = false;
    // What runs before this one left is not known yet.
    _wasForgottenEarly = !_store.isOpen;
    _ears.forgotten();
    _store.sweep();
  }

  /// Another core of this run forgets: what this one holds in memory goes, and it tells nobody.
  void forgetToo() {
    _isAnalyticsOn = false;
    _givenToConfig = null;
    _installation = null;
    _deferred = [];
  }

  /// Each minute: another window may have been told to forget, and this one then forgets too. If it has agreed again since, the
  /// ID on the device is another: this one takes it, and the old one leaves what waits.
  void followTheDevice() {
    if (!_isAnalyticsOn || !_store.isOpen || isEphemeral) return;
    final stored = _stored();
    if (stored == _installation) return;
    if (stored != null) {
      _installation = stored;
      _current = null;
      _hadSession = false;
      _ears.identityChanged();
      _ears.forgotten();
    } else if (_store.has(Store.optOut)) {
      _isWithdrawn = true;
      forget();
    } else {
      _installation = _storedOrMade();
      _ears.identityChanged();
    }
  }

  // --- Sessions that ended in a crash (AN-150, AN-151, CR-119) ---

  /// Nothing while analytics is off, but for one about an earlier run, which is read before the application can have said yes: it
  /// waits in memory for that.
  void flagCrash(CrashFlag flag, {bool isOfAnEarlierRun = false}) {
    if (!_isAnalyticsOn) {
      if (isOfAnEarlierRun) _deferred.add(flag);
      return;
    }
    _writeFlags([...pendingFlags(), flag]);
    _ears.crashFlagged(flag);
  }

  /// Those whose `session_crashed` is not queued yet, of an earlier run too.
  List<CrashFlag> pendingFlags() => switch (_store.read(_flags)?['flags']) {
    final List<Object?> flags => [for (final flag in flags) ?CrashFlag.of(flag)],
    _ => [],
  };

  void settleFlag(CrashFlag settled) =>
      _writeFlags(pendingFlags().where((flag) => flag.sessionId != settled.sessionId || flag.at != settled.at).toList());

  void _writeFlags(List<CrashFlag> flags) {
    if (flags.isEmpty) return _store.remove(_flags);
    _store.write(_flags, {'flags': [for (final flag in flags.skip(flags.length > _mostFlags ? flags.length - _mostFlags : 0)) flag.toJson()]});
  }

  /// What the mark of a run holds (CR-119): nothing while analytics is off.
  Map<String, String> forTheMark(String? version) {
    final session = _current;
    return !_isAnalyticsOn || session == null
        ? const {}
        : {'sessionId': session.id, 'installationId': ?_installation, 'appVersion': ?version};
  }
}

/// AN-229: a UUID of version 8 (RFC 9562), the same in every tab.
String derivedSessionId(String installationId, String overSessionId) {
  final digest = sha256Hex('inlet-session:$installationId:$overSessionId');
  final variant = ((int.parse(digest[16], radix: 16) & 3) | 8).toRadixString(16);
  final hex = '${digest.substring(0, 12)}8${digest.substring(13, 16)}$variant${digest.substring(17, 32)}';
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
