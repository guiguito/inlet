import 'dart:async';
import 'dart:convert';

import 'package:inlet_flutter/src/core/clock.dart';
import 'package:inlet_flutter/src/core/platform.dart';

/// A device in memory, which outlives the runs on it: give the same one to several platforms.
final class FakeDevice implements StoreBackend {
  final values = <String, String>{};
  final lines = <String, List<String>>{};

  /// Refuses to write, or for want of room.
  bool isRefusing = false;
  bool isFull = false;
  bool keepsAll = false;

  /// How often it was listed or asked for a key: a page's storage is listed whole for either.
  int looks = 0;

  /// How often the rows of a key were read.
  int rowReads = 0;

  /// How often the whole of it was listed, and what was read.
  int listings = 0;
  final reads = <String>[];

  /// Everything that is written, one after the other.
  final log = <String>[];

  @override
  int most = 5 * 1024 * 1024;

  void _mayWrite() {
    if (isRefusing || isFull) throw StoreRefusal(isFull: isFull);
  }

  @override
  int measure(String text) => utf8.encode(text).length;

  @override
  String? read(String key) {
    reads.add(key);
    return values[key];
  }

  @override
  void write(String key, String text) {
    _mayWrite();
    values[key] = text;
    log.add(key);
  }

  @override
  bool create(String key, String text) {
    _mayWrite();
    if (values.containsKey(key)) return false;
    write(key, text);
    return true;
  }

  @override
  List<String> rows(String key) {
    rowReads += 1;
    return lines[key] ?? const [];
  }

  @override
  void append(String key, List<String> rows) {
    _mayWrite();
    (lines[key] ??= []).addAll(rows);
    log.add(key);
  }

  @override
  bool remove(String key) {
    if (keepsAll) throw const StoreRefusal(isFull: false);
    final hadRows = lines.remove(key) != null;
    return values.remove(key) != null || hadRows;
  }

  @override
  bool has(String key) {
    looks += 1;
    return values.containsKey(key) || lines.containsKey(key);
  }

  @override
  List<String> keys() {
    looks += 1;
    listings += 1;
    return {...values.keys, ...lines.keys}.toList();
  }

  @override
  Map<String, int> sizes() {
    listings += 1;
    looks += 1;
    return {
    for (final MapEntry(:key, :value) in values.entries) key: measure(value),
    for (final MapEntry(:key, :value) in lines.entries) key: value.fold(0, (sum, line) => sum + measure(line) + 1),
    };
  }

  @override
  void sweep({required bool all}) {}

  /// All that it holds, as one text.
  String get everything => '$values$lines';
}

/// Time that a test moves.
final class FakeClock extends InletClock {
  int wall = DateTime.utc(2026, 12, 29, 10).millisecondsSinceEpoch;
  Duration engine = Duration.zero;
  final timers = <FakeTimer>[];

  /// How many were ever made.
  int made = 0;

  @override
  int now() => wall;

  @override
  Duration ticks() => engine;

  @override
  Timer timer(Duration after, void Function() then) {
    made += 1;
    final timer = FakeTimer(engine + after, then);
    timers.add(timer);
    return timer;
  }

  /// Both clocks go on, and the timers that are due run, in their order.
  Future<void> pass(Duration time) async {
    final end = engine + time;
    await settle();
    while (true) {
      final due = timers.where((timer) => timer.isActive && timer.at <= end).toList()..sort((a, b) => a.at.compareTo(b.at));
      if (due.isEmpty) break;
      _goTo(due.first.at);
      due.first.run();
      await settle(3);
    }
    _goTo(end);
    await settle();
    timers.removeWhere((timer) => !timer.isActive);
  }

  void _goTo(Duration to) {
    if (to <= engine) return;
    wall += (to - engine).inMilliseconds;
    engine = to;
  }

  int get running => timers.where((timer) => timer.isActive).length;
}

final class FakeTimer implements Timer {
  FakeTimer(this.at, this._then);

  final Duration at;
  final void Function() _then;

  @override
  bool isActive = true;

  @override
  int get tick => 0;

  @override
  void cancel() => isActive = false;

  void run() {
    isActive = false;
    _then();
  }
}

/// Lets everything that waits for no time end: a start takes one turn of the event loop for each piece (9.5).
Future<void> settle([int turns = 20]) async {
  for (var i = 0; i < turns; i += 1) {
    await Future<void>.delayed(Duration.zero);
  }
}

final class FakePlatform implements InletPlatform {
  FakePlatform({
    this.device,
    String platform = 'linux',
    this.mode = BuildMode.release,
    this.process = 1,
    this.isUnderTest = false,
  }) : os = OsFacts(platform, platform, version: '1');

  /// Null refuses.
  FakeDevice? device;

  /// Holds the folder back until it is completed.
  Completer<void>? folder;
  String? openedFolder;

  final asked = <HttpAsk>[];
  final left = <HttpAsk>[];

  /// What the server says; a lost connection without it.
  FutureOr<HttpAnswer> Function(HttpAsk ask)? answer;
  bool mayUse = true;
  bool leaves = true;

  /// What is left of the 60 KiB of a page that closes; the rest is refused.
  int? leaveBudget;

  @override
  OsFacts os;
  @override
  String get architecture => 'arm64';
  @override
  bool isUnderTest;
  @override
  BuildMode mode;
  @override
  bool isMainIsolate = true;
  @override
  int process;

  /// The page's, on the web.
  void Function()? hidden;
  void Function()? shown;
  void Function()? gone;
  void Function(PageError)? page;

  @override
  Future<StoreBackend?> openStore(String name) async {
    openedFolder = name;
    await folder?.future;
    return device;
  }

  @override
  Future<HttpAnswer> send(HttpAsk ask) async {
    asked.add(ask);
    return await answer?.call(ask) ?? HttpAnswer.none(HttpFailure.network);
  }

  @override
  Future<HttpAnswer>? sendAndLeave(HttpAsk ask) {
    if (!leaves || ask.length > (leaveBudget ?? ask.length)) return null;
    if (leaveBudget case final budget?) leaveBudget = budget - ask.length;
    left.add(ask);
    return Future.value(HttpAnswer(201));
  }

  @override
  void Function() listenToPage(void Function(PageError) hear) {
    page = hear;
    return () => page = null;
  }

  @override
  void Function()? listenToVisibility({required void Function() hidden, required void Function() shown, required void Function() left}) {
    if (os.platform != 'web') return null;
    this.hidden = hidden;
    this.shown = shown;
    gone = left;
    return () => this.hidden = this.shown = gone = null;
  }

  /// What this tab told the others, and what hears them.
  final toldTabs = <String>[];
  void Function(String)? hearTab;

  @override
  PageChannel? openChannel(String name, void Function(String text) hear) {
    if (os.platform != 'web') return null;
    hearTab = hear;
    return (tell: toldTabs.add, close: () => hearTab = null);
  }

  @override
  Future<bool> mayUseNetwork() async => mayUse;
}

HttpAnswer jsonAnswer(int status, Object? body, {String? retryAfter}) =>
    HttpAnswer(status, headers: {'content-type': 'application/json; charset=utf-8', 'retry-after': ?retryAfter}, bytes: utf8.encode(jsonEncode(body)));
