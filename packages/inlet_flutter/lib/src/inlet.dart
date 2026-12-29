import 'dart:async';

import 'package:flutter/foundation.dart' show visibleForTesting;

import 'analytics/analytics.dart';
import 'config/config.dart';
import 'core/clock.dart';
import 'core/core.dart';
import 'core/identity.dart';
import 'core/module.dart';
import 'core/platform.dart';
import 'core/public.dart';
import 'core/runs.dart';
import 'core/store.dart';
import 'crash/crash.dart';
import 'feedback/feedback.dart';
import 'support/support.dart';

/// Crash reports, UX analytics, remote config, feedback and customer support, sent to your own Inlet.
///
/// Call [init] once, first thing in `main`. Every other call does nothing before it, and none of them throws.
abstract final class Inlet {
  static final _messages = StreamController<InletMessage>.broadcast();
  static InletPlatform? _platform;
  static InletClock _clock = InletClock();
  static List<AnyModule> Function(InletCore)? _probes;
  static Memory _memory = Memory();
  static InletCore? _current;

  /// Closed in this run, and not done yet.
  static final _closing = <InletCore>{};

  static InletCore get _core {
    for (final one in _closing) {
      one.lookForBinding();
    }
    return (_current ??= _newCore(isMuted: false))..lookForBinding();
  }

  static InletCore _newCore({required bool isMuted}) {
    final core = InletCore(
      _platform ??= platformHere(),
      _clock,
      // A test keeps nothing for the next one.
      isMuted ? Memory() : _memory,
      isMuted: isMuted,
      current: () => _current,
      tell: _messages.add,
    );
    _probes?.call(core).forEach(core.add);
    core.onForgotten = () {
      for (final one in [..._closing, ?_current]) {
        if (one != core) one.forgetToo();
      }
    };
    return core;
  }

  /// Starts the modules that are given options, and runs [app].
  ///
  /// [baseUrl] is the address of your Inlet, and [publishableKey] a client key, which begins with `ipk_`. The version of the
  /// application is [release], or what [readRelease] gives once Flutter's binding is there. [userId] says who is signed in.
  ///
  /// [app] runs the application, `() => runApp(const MyApp())`, once for each call and whatever was refused. A web application needs
  /// it, or errors in its timers and futures are not heard, and makes the binding inside it if it makes one itself.
  ///
  /// It returns at once. In a debug build, a wrong key, version, address or database ID throws an [ArgumentError]; in the others the
  /// console says what did not start. Under `flutter test` it is silent, unless [runInTests] is true.
  static void init({
    required String baseUrl,
    required String publishableKey,
    InletRelease? release,
    Future<InletRelease> Function()? readRelease,
    String? userId,
    CrashOptions? crash,
    AnalyticsOptions? analytics,
    ConfigOptions? config,
    FeedbackOptions? feedback,
    SupportOptions? support,
    bool runInTests = false,
    FutureOr<void> Function()? app,
  }) {
    var core = _core;
    if (!core.isCalledRightly('init')) {
      unawaited(Future.value(app?.call()));
      return;
    }
    final isMuted = !runInTests && core.platform.isUnderTest;
    if (core.hasBegun && !core.isClosing && !isMuted && !core.isMuted) {
      core.warn('init was called again, and changes nothing. Call close() before, to change its options.');
      return core.runApp(app);
    }
    if (core.hasBegun || core.isClosing || core.isMuted != isMuted) {
      final before = core;
      core = _current = _newCore(isMuted: isMuted);
      if (!isMuted && !before.isMuted) core.identity.goOnFrom(before.identity);
      if (!before.isClosing) unawaited(_end(before));
    }
    final address = _addressOf(baseUrl);
    final wrong = isMuted ? null : _wrong(address, publishableKey, release, readRelease);
    if (wrong != null) _refuse(core, 'nothing starts: $wrong');
    if (userId != null) core.identity.setUserId(userId);
    final starts = <(AnyModule, ModuleOptions)>[];
    // Each named for itself, so that the compiler leaves out the modules that an application gives no options for (9.5).
    final given = <(AnyModule, ModuleOptions)>[
      if (crash != null) (core.moduleOf<CrashModule>(CrashModule.new), crash),
      if (analytics != null) (core.moduleOf<AnalyticsModule>(AnalyticsModule.new), analytics),
      if (config != null) (core.moduleOf<ConfigModule>(ConfigModule.new), config),
      if (feedback != null) (core.moduleOf<FeedbackModule>(FeedbackModule.new), feedback),
      if (support != null) (core.moduleOf<SupportModule>(SupportModule.new), support),
      for (final module in core.modules)
        if (_probeOptions[module.name] case final options?) (module, options),
    ];
    for (final (module, options) in given) {
      if (wrong != null) continue;
      if (!isMuted && !_isDatabase(options.databaseId, module.prefix)) {
        _refuse(core, '${module.name} does not start: databaseId is not the ID of its database, which begins with ${module.prefix}.');
        continue;
      }
      starts.add((module, options));
    }
    if (wrong == null) {
      core.begin(
        baseUrl: address ?? baseUrl,
        publishableKey: publishableKey,
        release: release,
        readRelease: readRelease,
        starts: starts,
      );
    }
    core.runApp(app);
  }

  static void _refuse(InletCore core, String why) {
    if (core.platform.mode == BuildMode.debug) throw ArgumentError('Inlet: $why');
    core.sayPlainly(why);
  }

  /// Without the `/` at its end, or null when it is no address.
  static String? _addressOf(String baseUrl) {
    final uri = Uri.tryParse(baseUrl.trim());
    final isOne = uri != null && (uri.isScheme('https') || uri.isScheme('http')) && uri.host.isNotEmpty && uri.userInfo.isEmpty &&
        !uri.hasQuery && !uri.hasFragment;
    if (!isOne) return null;
    // The SDK adds it itself.
    if (uri.pathSegments.where((part) => part.isNotEmpty).lastOrNull == 'v1') return null;
    final text = uri.toString();
    var end = text.length;
    while (text.codeUnitAt(end - 1) == 0x2F) {
      end -= 1;
    }
    return text.substring(0, end);
  }

  /// FL-007. What is wrong is said without repeating it: it may be a secret.
  static String? _wrong(String? address, String key, InletRelease? release, Object? readRelease) {
    if (key.startsWith('isk_')) {
      return 'a secret key (isk_…) must never be in an application. Give a publishable client key (ipk_…), and revoke this one if a build left with it.';
    }
    if (!RegExp(r'^ipk_[\x21-\x7E]+$').hasMatch(key)) return 'publishableKey is not a publishable client key, which begins with ipk_.';
    if (address == null) return 'baseUrl is not an address like https://inlet.example.com, without /v1.';
    if (release == null && readRelease == null) return 'it needs the version of the application, as release or readRelease.';
    if (release != null && release.version.trim().isEmpty) return 'the version in release is empty.';
    return null;
  }

  static bool _isDatabase(String id, String prefix) => id.startsWith(prefix) && RegExp(r'^[a-z]+_[A-Za-z0-9_-]{1,64}$').hasMatch(id);

  /// What goes wrong in the application.
  static InletCrash get crash => _core.moduleOf<CrashModule>(CrashModule.new);

  /// How the application is used.
  static InletAnalytics get analytics => _core.moduleOf<AnalyticsModule>(AnalyticsModule.new);

  /// Values that the team changes without a release.
  static InletConfig get config => _core.moduleOf<ConfigModule>(ConfigModule.new);

  /// What people answer to a form of the team.
  static InletFeedback get feedback => _core.moduleOf<FeedbackModule>(FeedbackModule.new);

  /// What people write to the team, and its answers.
  static InletSupport get support => _core.moduleOf<SupportModule>(SupportModule.new);

  /// Who is signed in, for every module; null for nobody. An ID of yours, and no address or name.
  static void setUserId(String? id) {
    final core = _core;
    if (core.isCalledRightly('setUserId')) core.safely(null, () => core.identity.setUserId(id));
  }

  /// The sign-out: nobody is signed in, and a new session begins.
  static void reset() {
    final core = _core;
    if (!core.isCalledRightly('reset')) return;
    core.safely(null, () {
      core.identity.setUserId(null);
      core.identity.rotate(SessionTrigger.reset);
    });
  }

  /// Sends what waits of every module. It ends when all has left or cannot, or the [timeout] is over.
  static Future<void> flush({Duration timeout = InletCore.flushTimeout}) async {
    final core = _core;
    if (core.isCalledRightly('flush')) await core.flush(timeout);
  }

  /// Ends every module: writes what waits, tries to send it for two seconds, and gives the error handlers back. [init] may be called
  /// again after it, awaited or not, and nothing that waited is lost. Await it before `exit`.
  static Future<void> close() async {
    final core = _core;
    if (!core.isCalledRightly('close') || !core.hasBegun) return;
    await _end(core);
  }

  static Future<void> _end(InletCore core) async {
    if (core.isClosing) return core.close();
    _closing.add(core);
    await core.close();
    _closing.remove(core);
    // What it could not send is for whoever began since.
    final now = _current;
    if (now != null && now != core) now.lookAtWhatIsFree();
  }

  /// What the SDK does and what went wrong in it, or in a hook of yours, in sentences for a developer.
  static Stream<InletMessage> get debugMessages => _messages.stream;

  static Map<String, ModuleOptions> _probeOptions = const {};

  /// A new run on [platform], as if the process had just begun: with [memory], as if it went on. [probes] are modules of a test, begun
  /// with [probeOptions] by their names.
  @visibleForTesting
  static void restartForTest(
    InletPlatform? platform, {
    InletClock? clock,
    Memory? memory,
    List<AnyModule> Function(InletCore)? probes,
    Map<String, ModuleOptions> probeOptions = const {},
  }) {
    _platform = platform;
    _clock = clock ?? InletClock();
    _memory = memory ?? Memory();
    _probes = probes;
    _probeOptions = probeOptions;
    _current = null;
    _closing.clear();
    Runs.forgetLivingForTest();
  }

  /// Other options for the next `init` of the same run.
  @visibleForTesting
  static void useProbeForTest(Map<String, ModuleOptions> options) => _probeOptions = options;

  /// The core of now.
  @visibleForTesting
  static InletCore get coreForTest => _core;
}
