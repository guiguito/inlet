// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'core.dart';
import 'identity.dart';

/// The options of any module: the database it targets.
abstract base class ModuleOptions {
  /// The database that a module sends to.
  const ModuleOptions({required this.databaseId});

  /// The ID of the database, as its Integrate tab shows it.
  final String databaseId;
}

/// What crash, analytics, config, feedback and support have in common: what each is given, and when it is told what. A module
/// writes again what concerns it. All are called on the main isolate, and what one throws is said through `debugMessages`.
///
/// One lives from `init` to `close`, and a new one is made for the next `init`: what one began never goes on with the options of
/// another.
abstract base class InletModule<O extends ModuleOptions> {
  InletModule(this.core, {required this.name, required this.prefix});

  final InletCore core;

  /// As in `Inlet.<name>`.
  final String name;

  /// What the ID of its database begins with.
  final String prefix;

  /// Null until it starts, and for good when it never does.
  O? options;
  bool _isStarted = false;

  /// Whether its public calls do anything: from [start] until `close`, whose [sendAll] looks at `core.isOver` instead.
  bool get isStarted => _isStarted;

  /// What ends its keys, so that nothing of one database leaves for another (9.4). Empty when it never started.
  String get ending => switch (options) {
    final options? => core.ending(options.databaseId),
    null => '',
  };

  /// For every public call: whether it may go on. It says why not, once (FL-007, FL-011).
  bool may(String call) {
    if (!core.isCalledRightly('$name.$call')) return false;
    if (!_isStarted) core.warn('$name.$call was called, and does nothing: $name has not started.');
    return _isStarted;
  }

  /// Sends what waits, and ends when all has left or cannot, or [timeout] is over.
  Future<void> flush({Duration timeout = InletCore.flushTimeout}) async {
    if (may('flush')) await core.flushOne(this, timeout);
  }

  /// Called by `init`. [options] are there. The store, the version and the binding may not be: what is written meanwhile waits in
  /// memory, in its order, and nothing is sent.
  void start() {}

  /// The store is open and the version known, `core.release`. What was kept without a version takes it now. Also while the module
  /// closes, when `close` came first: complete and write what waits, and begin nothing.
  void opened() {}

  /// A phone: the first time in front of a person. Elsewhere right after [opened], which always comes before. The session has begun.
  void inFront() {}

  /// Rows and values that another run left may be free now (`core.runs.mayTake`), and dead runs found (`core.runs.takeDead`).
  /// After [opened], and later again.
  void looked() {}

  /// The application is hidden: write what waits, and begin to send it. It may come before [opened]. From here on
  /// `core.isHidden` is true, and what is recorded is written and sent at once.
  void hidden() {}

  /// It is coming back after this long, and the session has not yet begun anew if it is over.
  void returning(Duration away) {}

  /// It is back, after this long.
  void shown(Duration away) {}

  /// The run may end now: write what waits. Nothing can be awaited. It may go on all the same.
  void leave() {}

  /// AN-225: take the installation ID out of what waits here in memory. The core takes it out of every report, submission and message
  /// on the device. It is told to every module there is, also to one that never started, whose [options] are null. It may come twice.
  void forgetInstallation() {}

  void sessionStarted(InletSession session, SessionTrigger trigger) {}

  /// Whether [userChanged] is told also before it starts and once it is closed, since what it keeps on the device is a person's.
  bool get hearsOfEveryUser => false;

  /// `core.identity.userId` is another; or still null, as somebody signs out where nobody was signed in (SU-165).
  void userChanged() {}

  /// `core.identity.isAnalyticsOn` is another: by your own call, or because another window was told to forget. Off, the analytics
  /// module drops what waits, and writes nothing.
  void analyticsSwitched() {}

  void crashFlagged(CrashFlag flag) {}

  /// A key of this module, or of another, went to make room (9.4).
  void evicted(String key) {}

  /// Send what waits, and end when all has left or cannot. Also while the module closes. Never before [opened].
  Future<void> sendAll() async {}

  /// `close` was called: give back what was taken, such as error handlers, within this call. [leave] and [sendAll] follow.
  void stop() {}

  /// The version was never known (FL-006): what waited of this run is dropped as `disabled`.
  void refused() {}

  /// Nothing is sent any more. Close the streams and notifiers.
  void closed() {}

  /// By the core. Options of another module, which `init` cannot give, start nothing.
  void begin(ModuleOptions given) {
    if (given is! O) return;
    options = given;
    _isStarted = true;
    start();
  }

  /// By the core.
  void end() => _isStarted = false;
}

/// Any of them.
typedef AnyModule = InletModule<ModuleOptions>;
