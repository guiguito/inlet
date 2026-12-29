// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:async';

import 'package:flutter/foundation.dart' show debugPrint, visibleForTesting;
import 'package:flutter/widgets.dart' show AppLifecycleState, WidgetsBinding, WidgetsFlutterBinding;

import '../support/leftovers.dart';
import 'client.dart';
import 'clock.dart';
import 'health.dart';
import 'identity.dart';
import 'lifecycle.dart';
import 'module.dart';
import 'platform.dart';
import 'public.dart';
import 'runs.dart';
import 'store.dart';
import 'text.dart';

/// What the modules stand on, from one `init` to its `close`.
final class InletCore implements IdentityEars {
  InletCore(
    this.platform,
    this.clock,
    Memory memory, {
    required void Function(InletMessage) tell,
    required InletCore? Function() current,
    this.isMuted = false,
  }) : _tell = tell, _current = current {
    store = Store(memory, say: say, evicted: (key) => _each(modules, (module) => module.evicted(key)));
    identity = Identity(clock, store, this, sharesSession: platform.os.platform == 'web');
    runs = Runs(clock, store, identity, isPhone: isPhone, process: platform.process, isDebug: platform.mode == BuildMode.debug);
    client = Client(platform, sayPlainly: sayPlainly);
    health = Health(clock, client, say: warn);
  }

  static const flushTimeout = Duration(seconds: 5);
  static const _closeTimeout = Duration(seconds: 2);
  static const _openTimeout = Duration(seconds: 10);

  final InletPlatform platform;
  final InletClock clock;
  final void Function(InletMessage) _tell;

  /// The core of the last `init`, whom the zone of the page asks.
  final InletCore? Function() _current;

  /// Marks the zone of the page, which outlives the core that made it.
  static final _pageZone = Object();

  /// FL-010: under a test. Nothing is listened to, written or sent, and no timer runs; all else goes on as in a run.
  final bool isMuted;
  late final Store store;
  late final Identity identity;
  late final Runs runs;
  late final Client client;
  late final Health health;

  static const _order = ['crash', 'analytics', 'config', 'feedback', 'support'];

  /// Those that `init` was given options for, or that somebody asked for, in the order they start. One that is not here is not in the
  /// application at all: what it left on the device is dealt with by its keys ([_forgetHere], [userChanged]).
  final modules = <AnyModule>[];

  T add<T extends AnyModule>(T module) {
    int place(AnyModule one) => _order.contains(one.name) ? _order.indexOf(one.name) : _order.length;
    final at = modules.indexWhere((one) => place(one) > place(module));
    modules.insert(at < 0 ? modules.length : at, module);
    return module;
  }

  /// The one that is here, else a new one.
  T moduleOf<T extends AnyModule>(T Function(InletCore core) make) => modules.whereType<T>().firstOrNull ?? add<T>(make(this));

  /// Null until it is known: always there from `opened` on.
  InletRelease? release;

  /// Set by the crash module as it starts, on the web, to hear of what the zone of `app` hears (FL-005). The error goes on to the
  /// zone around it.
  void Function(Object error, StackTrace stack)? hearUncaught;

  bool _hasBegun = false;
  bool _isReady = false;
  bool _areOpened = false;
  bool _isLooking = false;
  bool _isToLookAgain = false;
  bool _isInFront = false;
  bool _wasShown = false;
  bool _isHidden = false;
  bool _hasLeft = false;
  bool _isOver = false;
  Moment? _hiddenSince;
  String _baseUrl = '';
  Zone _zone = Zone.current;
  Future<InletRelease> Function()? _readRelease;
  bool _hasBinding = false;
  void Function()? _stopListening;
  Future<void>? _closing;
  final _isOpened = Completer<void>();
  final _timers = <Timer, void Function()?>{};
  final _said = <String>{};

  bool get isPhone => const {'android', 'ios'}.contains(platform.os.platform);

  /// `init` has begun it, for good.
  bool get hasBegun => _hasBegun;
  bool get isClosing => _closing != null;

  /// `close` is done: what is awaited by a module ends here. Look at it after each `await`.
  bool get isOver => _isOver;

  /// `opened` was told.
  bool get isReady => _isReady;

  /// FL-021: a phone's application was in front of a person. Always true elsewhere, once [isReady].
  bool get isInFront => _isInFront;

  /// From the moment the application is hidden, or may end: what is recorded now is written and sent at once.
  bool get isHidden => _isHidden;

  String ending(String databaseId) => sha256Hex('$_baseUrl $databaseId').substring(0, 16);

  // --- What the SDK says (FL-016) ---

  /// A detail, for who listens to `debugMessages`. Never a proof of Customer Support, nor what a person wrote.
  void say(String text, {Object? error}) => _tell(InletMessage(text, error: error));

  /// What a developer should change: printed once in a debug or profile build.
  void warn(String text) {
    if (!_said.add(text)) return;
    say(text);
    if (!isMuted && platform.mode != BuildMode.release) debugPrint('Inlet: $text');
  }

  /// One of the four that every build prints, once: without it a release says nothing at all.
  void sayPlainly(String text) {
    if (!_said.add(text)) return;
    say(text);
    // Not `debugPrint`, which applications silence in a release.
    if (!isMuted) Zone.root.print('Inlet: $text');
  }

  /// FL-011, and FL-006: any call may be the one that finds the binding made.
  bool isCalledRightly(String call) {
    if (!platform.isMainIsolate) {
      warn('$call was called in another isolate, and does nothing. Call it in the one that runs the application.');
      return false;
    }
    return true;
  }

  // --- Calling what may fail ---

  /// What [body] gives, or [otherwise]: nothing of the SDK's own reaches the application.
  T safely<T>(T otherwise, T Function() body) {
    try {
      return body();
    } on Object catch (error, stack) {
      _failed(error, stack);
      return otherwise;
    }
  }

  /// The same of work that nobody awaits, or whose future an application is given.
  Future<T> safelyLater<T>(T otherwise, Future<T> Function() body) async {
    try {
      return await body();
    } on Object catch (error, stack) {
      _failed(error, stack);
      return otherwise;
    }
  }

  void _failed(Object error, StackTrace stack) => say('something failed in the SDK itself: ${error.runtimeType}\n$stack', error: error);

  /// What a hook of the application gives, FL-015; null when it threw, which is said and never captured. Not for one whose null
  /// means something: that is `(given: null)`.
  ({T given})? ask<T>(String hook, T Function() call) {
    try {
      return (given: call());
    } on Object catch (error) {
      _hookFailed(hook, error);
      return null;
    }
  }

  /// The same of a hook that gives a future.
  Future<({T given})?> askLater<T>(String hook, Future<T> Function() call) async {
    try {
      return (given: await call());
    } on Object catch (error) {
      _hookFailed(hook, error);
      return null;
    }
  }

  void _hookFailed(String hook, Object error) => say('$hook threw ${error.runtimeType}.', error: error);

  void _each(Iterable<AnyModule> some, void Function(AnyModule module) tell) {
    for (final module in some.toList()) {
      safely(null, () => tell(module));
    }
  }

  Iterable<AnyModule> get _started => modules.where((module) => module.isStarted);

  /// With those that `close` has stopped.
  Iterable<AnyModule> get _begun => modules.where((module) => module.options != null);

  // --- Waiting ---

  /// Calls [then] once after some time, unless the core is over by then. Never under a test.
  void after(Duration time, void Function() then) => _timer(time, then, null);

  /// A pause within some work: ends at once under a test and as the core ends.
  Future<void> wait(Duration time) {
    if (isMuted || _isOver) return Future.value();
    final done = Completer<void>();
    _timer(time, done.complete, done.complete);
    return done.future;
  }

  void _timer(Duration time, void Function() then, void Function()? atTheEnd) {
    if (isMuted || _isOver) return;
    late final Timer timer;
    timer = clock.timer(time, () {
      _timers.remove(timer);
      safely(null, then);
    });
    _timers[timer] = atTheEnd;
  }

  /// What [work] gives, or null once the time is over, or when it failed. The work goes on then.
  Future<T?> within<T extends Object>(Duration time, Future<T?> Function() work) {
    final done = Completer<T?>();
    void finish(T? given) {
      if (!done.isCompleted) done.complete(given);
    }

    final limit = isMuted ? null : clock.timer(time, () => finish(null));
    unawaited(safelyLater(null, work).then((given) {
      limit?.cancel();
      finish(given);
    }));
    return done.future;
  }

  // --- The start (FL-004 to FL-006) ---

  /// Its modules have their options, and nothing is refused.
  void begin({
    required String baseUrl,
    required String publishableKey,
    required InletRelease? release,
    required Future<InletRelease> Function()? readRelease,
    required List<(AnyModule, ModuleOptions)> starts,
  }) {
    _hasBegun = true;
    _baseUrl = baseUrl;
    _readRelease = readRelease;
    this.release = release;
    if (!isMuted) {
      client.open(baseUrl, publishableKey);
      if (baseUrl.startsWith('http://')) warn('baseUrl is not https. What the application sends can be read on its way.');
    }
    if (starts.isEmpty) return;
    if (!isMuted) runs.begin();
    for (final (module, options) in starts) {
      safely(null, () => module.begin(options));
    }
    if (isMuted) {
      // As a run whose store and version are there, and whose device takes nothing.
      this.release = release ?? const InletRelease('0');
      _isReady = _areOpened = true;
      _isOpened.complete();
      _each(_begun, (module) => module.opened());
      _wasShown = true;
      _comeInFront();
    }
  }

  bool get _hasModules => _begun.isNotEmpty;

  /// Runs [app], in a zone where the crash module asked for one, and looks for the binding it made. An error of [app] is the
  /// application's own.
  void runApp(FutureOr<void> Function()? app) {
    _zone = Zone.current;
    if (app == null) {
      if (hearUncaught != null && !isMuted && !_hasBinding && platform.os.platform == 'web') {
        warn('init was not given app. On the web, errors in timers and futures then arrive without their type or message.');
      }
      lookForBinding(orMake: true);
      return;
    }
    if (isMuted || hearUncaught == null || platform.os.platform != 'web') {
      try {
        _await(app());
      } finally {
        lookForBinding();
      }
      return;
    }
    if (_zone[_pageZone] == null) {
      _zone = _zone.fork(
        zoneValues: {_pageZone: true},
        specification: ZoneSpecification(handleUncaughtError: (_, parent, zone, error, stack) {
          final core = _current();
          final hear = core?.hearUncaught;
          if (core != null && hear != null) core.safely(null, () => hear(error, stack));
          parent.handleUncaughtError(zone, error, stack);
        }),
      );
    }
    _zone.runGuarded(() => _await(app()));
    lookForBinding();
  }

  void _await(FutureOr<void> app) {
    // Its error goes on to the zone, as that of any future that nobody awaits.
    if (app is Future<void>) unawaited(app.whenComplete(() => lookForBinding(orMake: true)));
  }

  /// FL-006: as `app` returns, at each later call of the SDK, and at the latest as its future ends, where one is made.
  void lookForBinding({bool orMake = false}) {
    if (_hasBinding || _isOver || isMuted || !_hasModules) return;
    safely(null, () {
      final binding = bindingHere() ?? (orMake ? _zone.run(WidgetsFlutterBinding.ensureInitialized) : null);
      if (binding == null) return;
      _hasBinding = true;
      // One that closes already is only here to write what waited.
      if (!isClosing) _listen(binding);
      unawaited(safelyLater(null, _open));
    });
  }

  Future<void> _open() async {
    final read = _readRelease;
    // Both at once. A version that never comes holds nothing back but what needs it.
    final asked = release == null && read != null && !isClosing ? _zone.run(() => _versionOf(read)) : null;
    final folder = platform.mode == BuildMode.debug ? 'inlet-debug' : 'inlet';
    store.open(await within(_openTimeout, () => platform.openStore(folder)));
    identity.storeOpened(isOver: _isOver);
    if (!_hasSupport) {
      for (final user in usersBefore) {
        safely(null, () => followWithoutSupport(this, user));
      }
    }
    if (_isOver) return;
    runs.touch();
    if (asked != null) release = await asked;
    if (_isOver) return;
    final known = release;
    if (known == null) {
      if (!isClosing) {
        _each(_started, (module) => module.refused());
        _each(modules, (module) => module.end());
      }
      _isOpened.complete();
      return;
    }
    runs.release.addAll({'version': known.version, 'build': ?known.build});
    runs.touch();
    _isReady = true;
    await _turn();
    if (_isOver) return;
    store.weigh();
    // Each in a turn of its own: together they would hold a frame (9.5).
    for (final module in _begun.toList()) {
      await _turn();
      if (_isOver) return;
      safely(null, module.opened);
    }
    _areOpened = true;
    if (!isClosing) {
      await _turn();
      _comeInFront();
      await _turn();
      await _lookAtRuns(runs.look);
    }
    // What an earlier run left is known: `flush` sends it too.
    _isOpened.complete();
    if (isClosing) return;
    if (!isPhone) {
      after(Runs.lookAtTheOldAfter, () => unawaited(_lookAtRuns(runs.lookAtTheOld)));
      after(Runs.lookAgainAfter, () => unawaited(_lookAtRuns(runs.lookAgain)));
    }
    _touchEachMinute();
  }

  /// Lets the application draw between two pieces of work. Hidden it draws nothing, and may have little time left.
  Future<void> _turn() => _isHidden || isMuted ? Future.value() : Future<void>.delayed(Duration.zero);

  Future<InletRelease?> _versionOf(Future<InletRelease> Function() read) async {
    final answer = await within(_openTimeout, () async => await askLater('readRelease', read));
    final given = answer?.given;
    if (given != null && given.version.trim().isNotEmpty) return given;
    sayPlainly('nothing starts: readRelease threw, gave an empty version or did not answer in ten seconds.');
    return null;
  }

  void _comeInFront() {
    if (_isInFront || !_areOpened || isClosing || (isPhone && !_wasShown)) return;
    _isInFront = true;
    runs.wasInFront = true;
    identity.begin();
    if (!isMuted) runs.touch();
    _each(_started, (module) => module.inFront());
  }

  Future<void> _lookAtRuns(void Function() look) async {
    if (isClosing) return;
    safely(null, look);
    await _turn();
    await _look();
  }

  /// Also when a core that was closed in this run has ended.
  void lookAtWhatIsFree() => unawaited(_look());

  /// Each module in a turn of its own, on one listing of the folder.
  Future<void> _look() async {
    if (!_areOpened || isClosing) return;
    _isToLookAgain = true;
    if (_isLooking) return;
    _isLooking = true;
    while (_isToLookAgain && !isClosing) {
      _isToLookAgain = false;
      safely(null, store.beginLook);
      for (final module in _started.toList()) {
        if (module.isStarted) safely(null, module.looked);
        await _turn();
      }
      store.endLook();
    }
    _isLooking = false;
  }

  void _touchEachMinute() => after(Runs.touchEvery, () {
    _touchEachMinute();
    if (_hasLeft && !isPhone && platform.os.platform != 'web') {
      // It was asked whether it may quit, and did not.
      _hasLeft = false;
      if (_hiddenSince == null) _isHidden = false;
      runs.comeBack();
    }
    _catchUp();
    // What a window that was closed meanwhile left. One that has left itself takes nothing.
    if (!_hasLeft) lookAtWhatIsFree();
  });

  /// Another run may have taken this one for dead, or been told to forget.
  void _catchUp() {
    runs.touch();
    if (!isClosing) identity.followTheDevice();
  }

  // --- What happens to the application ---

  void _listen(WidgetsBinding binding) {
    _stopListening = platform.listenToVisibility(hidden: _hide, shown: _resume, left: _leave);
    if (_stopListening != null) return;
    final lifecycle = Lifecycle(hidden: _hide, shown: _show, resumed: _resume, left: _leave);
    binding.addObserver(lifecycle);
    _stopListening = () => binding.removeObserver(lifecycle);
    switch (binding.lifecycleState) {
      case AppLifecycleState.resumed:
        _resume();
      case AppLifecycleState.inactive:
        _show();
      case AppLifecycleState.hidden || AppLifecycleState.paused:
        _hide();
      case AppLifecycleState.detached || null:
    }
  }

  void _hide() {
    if (_hiddenSince != null) return;
    _hiddenSince = clock.moment();
    _isHidden = true;
    if (isPhone) runs.rest(true);
    identity.flushSession();
    _each(_started, (module) => module.hidden());
  }

  /// FL-021: in front of a person. A phone's application that is only `inactive` may not be yet.
  void _resume() {
    _wasShown = true;
    _show();
  }

  void _show() {
    if (_hasLeft) {
      _hasLeft = false;
      runs.comeBack();
    } else if (isPhone && _isHidden) {
      runs.rest(false);
    }
    final since = _hiddenSince;
    // Before a module writes under an ID that is another's by now.
    if (since != null) _catchUp();
    _isHidden = false;
    _hiddenSince = null;
    if (since != null) {
      health.hurry();
      final away = clock.since(since);
      _each(_started, (module) => module.returning(away));
      // FL-022: a return is activity.
      if (_isInFront && !isClosing) identity.sessionId(isActivity: true);
      _each(_started, (module) => module.shown(away));
    }
    _comeInFront();
  }

  /// The run ends, or the application is asked whether it may.
  void _leave() {
    if (platform.os.platform == 'web') _hide();
    _isHidden = true;
    if (_hasLeft) return;
    _hasLeft = true;
    _each(_begun, (module) => module.leave());
    runs.leave();
  }

  /// FL-005: what the page itself tells of errors, on the web. Gives what ends it.
  void Function() listenToPage(void Function(PageError) hear) =>
      isMuted ? () {} : platform.listenToPage((error) => safely(null, () => hear(error)));

  // --- What the identity tells ---

  @override
  void sessionStarted(InletSession session, SessionTrigger trigger) =>
      _each(_started, (module) => module.sessionStarted(session, trigger));

  @override
  void userChanged() {
    _each(modules.where((module) => module.isStarted || module.hearsOfEveryUser), (module) => module.userChanged());
    // What customer support keeps on the device is a person's, also in a run without it (SU-165).
    if (isMuted || _hasSupport) return;
    if (store.isOpen) {
      safely(null, () => followWithoutSupport(this, identity.userId));
    } else {
      usersBefore.add(identity.userId);
    }
  }

  /// Who came, and left as null, while customer support was not here and nothing could be read: for it as it starts, or for the core
  /// once the store is open.
  final usersBefore = <String?>[];

  bool get _hasSupport => modules.any((module) => module.name == 'support');

  @override
  void crashFlagged(CrashFlag flag) => _each(_started, (module) => module.crashFlagged(flag));

  @override
  void analyticsSwitched() => _each(_started, (module) => module.analyticsSwitched());

  @override
  void identityChanged() => runs.touch();

  /// Tells the cores that are closing, too: see `Inlet`.
  void Function()? onForgotten;

  @override
  void forgotten() {
    _forgetHere();
    onForgotten?.call();
  }

  /// Another core of this run was told to forget.
  void forgetToo() {
    identity.forgetToo();
    _forgetHere();
  }

  /// Where each kind of value has the installation. Events go whole, by the analytics module, without which nobody forgets.
  static const _carriers = {Store.report: 'envelope', 'submission': 'identity', 'message': 'body'};

  void _forgetHere() {
    client.endWhatCarriesAnInstallation();
    runs.forget();
    _each(modules, (module) => module.forgetInstallation());
    // Of every run and database, whether or not their module is here.
    for (final MapEntry(key: kind, value: field) in _carriers.entries) {
      for (final key in store.keys('$kind-')) {
        final kept = store.read(key);
        if (kept?[field] case final Map<String, Object?> carrier when carrier.remove('installationId') != null) store.write(key, {...?kept});
      }
    }
  }

  // --- The end ---

  Future<void> flush(Duration timeout) => within(timeout, _sendAll);

  Future<void> flushOne(AnyModule module, Duration timeout) => within(timeout, () async {
    await _isOpened.future;
    if (_isReady) await module.sendAll();
    return null;
  });

  Future<Object?> _sendAll() async {
    if (!_hasModules || !_hasBegun) return null;
    await _isOpened.future;
    // All at once: one that waits for its `429` does not hold the others.
    if (_isReady) await Future.wait([for (final module in _begun) safelyLater(null, module.sendAll)]);
    return null;
  }

  /// FL-008. What must be done before another `init` in the same turn is done as this returns: the handlers are given back, and
  /// what waits is written.
  Future<void> close() => _closing ??= _close();

  Future<void> _close() {
    for (final module in _started.toList()) {
      module.end();
      safely(null, module.stop);
      safely(null, module.leave);
    }
    hearUncaught = null;
    // An application that ends here has left.
    runs.rest(true);
    return _finish();
  }

  Future<void> _finish() async {
    if (_hasBegun && _hasModules && !isMuted) await within(_closeTimeout, _sendAll);
    _isOver = true;
    client.close();
    _stopListening?.call();
    for (final MapEntry(key: timer, value: atTheEnd) in _timers.entries.toList()) {
      timer.cancel();
      atTheEnd?.call();
    }
    _timers.clear();
    _each(_begun, (module) => module.closed());
    runs.leave();
  }

  /// As in a process that ended, whose binding goes on in a test.
  @visibleForTesting
  void stopListeningForTest() => _stopListening?.call();
}
