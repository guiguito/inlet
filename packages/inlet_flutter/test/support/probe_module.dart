import 'package:inlet_flutter/src/core/client.dart';
import 'package:inlet_flutter/src/core/identity.dart';
import 'package:inlet_flutter/src/core/module.dart';
import 'package:inlet_flutter/src/core/store.dart';

final class ProbeOptions extends ModuleOptions {
  const ProbeOptions({required super.databaseId, this.isAnalytics = true});
  final bool isAnalytics;
}

/// A module that writes down what it is told, and has a queue as the real ones: rows of `events` with who and when, sent one key
/// at a time.
final class ProbeModule extends InletModule<ProbeOptions> {
  ProbeModule(super.core, {this.hear}) : super(name: 'probe', prefix: 'prb_');

  /// What the zone of `app` hears, as the crash module asks for it.
  final void Function(Object, StackTrace)? hear;

  final told = <String>[];
  final sent = <Object?>[];
  final _early = <Map<String, Object?>>[];

  /// What the application's own code does at that moment.
  void Function(String what)? during;

  void _note(String what) {
    told.add(what);
    during?.call(what);
  }

  String get key => Store.keyOf(Store.events, core.runs.id, 'q', ending);

  void record(String name) {
    if (!may('record')) return;
    final row = {
      'name': name,
      'session': ?core.identity.sessionId(isActivity: true),
      'installation': ?core.identity.installationFor(isConfig: false),
      'version': ?core.release?.version,
    };
    if (core.isReady) {
      core.store.append(key, [row]);
    } else {
      _early.add(row);
      core.store.write(Store.keyOf(Store.events, core.runs.id, 'early', ending), {'rows': _early});
    }
    if (core.isHidden) core.after(Duration.zero, sendAll);
  }

  /// Every row that waits, of whichever run.
  List<Object?> get waiting => [
    for (final key in core.store.keys('events-'))
      if (key.endsWith('-$ending')) ...[...core.store.rows(key), if (core.store.read(key)?['rows'] case final List<Object?> rows) ...rows],
  ];

  @override
  void start() {
    if (hear != null) core.hearUncaught = hear;
    _note('start');
  }

  @override
  void opened() {
    if (options?.isAnalytics ?? false) {
      if (!core.store.has(Store.optOut)) core.identity.setAnalyticsOn(true);
    }
    _note('opened');
  }

  @override
  void inFront() => _note('inFront');

  @override
  void looked() => _note('looked');

  @override
  void hidden() => _note('hidden');

  @override
  void shown(Duration away) => _note('shown ${away.inSeconds}');

  @override
  void leave() => _note('leave');

  @override
  void stop() => _note('stop');

  @override
  void closed() => _note('closed');

  @override
  void refused() {
    for (final name in ['q', 'early']) {
      core.store.remove(Store.keyOf(Store.events, core.runs.id, name, ending));
    }
    _note('refused');
  }

  @override
  void userChanged() => _note('user ${core.identity.userId}');

  @override
  void analyticsSwitched() {
    if (!core.identity.isAnalyticsOn) _note('analytics false');
  }

  @override
  void crashFlagged(CrashFlag flag) => _note('flag ${flag.kind}');

  @override
  void evicted(String key) => _note('evicted $key');

  @override
  void sessionStarted(InletSession session, SessionTrigger trigger) {
    _note('session ${trigger.name}');
    if (core.identity.announce()) _note('announced');
  }

  @override
  void forgetInstallation() {
    _note('forget');
    for (final row in _early) {
      row.remove('installation');
    }
    for (final key in core.store.keys('events-')) {
      final rows = core.store.rows(key);
      if (rows.isEmpty) continue;
      core.store.remove(key);
      core.store.append(key, [for (final row in rows) {...row}..remove('installation')]);
    }
  }

  @override
  Future<void> sendAll() async {
    for (final key in core.store.keys('events-')) {
      if (core.isOver) return;
      if (!key.endsWith('-$ending') || !core.runs.mayTake(key)) continue;
      final rows = [...core.store.rows(key), if (core.store.read(key)?['rows'] case final List<Object?> early) ...early];
      final answer = await core.client.send('POST', '/v1/probe/${options?.databaseId}', body: Body.json({'rows': rows}));
      if (!answer.isOk) return;
      sent.addAll(rows);
      core.store.remove(key);
    }
  }
}
