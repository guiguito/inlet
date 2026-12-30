// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:math';

import 'clock.dart';
import 'identity.dart';
import 'store.dart';
import 'text.dart';

/// A run that ended without leaving. What could not be read of it is null.
final class DeadRun {
  DeadRun._(this.id, Map<String, Object?> mark, {required bool wasWatched})
    : isWatched = wasWatched && mark['isWatched'] == true && mark['isResting'] != true,
      watchedFor = _text(mark['watchedFor']) ?? '',
      release = _texts(mark['release'], const ['version', 'build', 'channel']),
      identity = _texts(mark['identity'], const ['sessionId', 'installationId', 'appVersion']),
      startedAt = _whole(mark['startedAt']),
      lastSeenAt = _whole(mark['at']),
      uptimeMs = _whole(mark['uptimeMs']);

  /// Read as a UUID it is the same for whoever finds it, so that a report named by it is stored once.
  final String id;

  /// Whether the crash module watched it, in front of a person: only then is its end a crash (FL-046).
  final bool isWatched;

  /// The ending of the crash database that would hear of it: another build in the same folder may report to another.
  final String watchedFor;
  final Map<String, String> release;
  final Map<String, String> identity;

  /// Milliseconds since 1970.
  final int? startedAt;
  final int? lastSeenAt;
  final int? uptimeMs;

  static String? _text(Object? value) => value is String ? value : null;
  static int? _whole(Object? value) => value is int && value >= 0 ? value : null;

  static Map<String, String> _texts(Object? from, List<String> names) => {
    if (from is Map<String, Object?>)
      for (final name in names)
        // Anybody may have written the file: an ID that is none would have the report refused.
        name: ?(name.endsWith('Id') ? normalizeUuid(from[name]) : _text(from[name])),
  };
}

/// One mark for each run (FL-034), `run-<id>`, touched every minute and removed when the run leaves. What a run writes for itself
/// has its ID in the key, and is for one other run to take once the mark is gone.
final class Runs {
  Runs(this._clock, this._store, this._identity, {required this.isPhone, required this.process, required this.isDebug})
    : _began = _clock.moment(),
      _id = _newId(_clock) {
    _store.run = _id;
  }

  /// A mark that has not moved for so long is of a dead run: longer than one that lives and has just woken takes to touch it.
  static const lookAtTheOldAfter = Duration(seconds: 70);
  static const lookAgainAfter = Duration(minutes: 3);
  static const touchEvery = Duration(minutes: 1);
  static const _oldAfter = 3600000;

  /// What earlier runs saw of the others: `{run: {touches, since, by}}`, `by` being how many.
  static const _seenKey = 'runs-seen';
  static const _enough = 2;

  final bool isPhone;
  final int process;
  final bool isDebug;

  /// What the mark says of the version: `version`, `build`, and `channel` from the crash module.
  final Map<String, String> release = {};

  /// Set by the crash module (FL-046), with [watchedFor]. Followed by [touch].
  bool isWatched = false;
  String watchedFor = '';

  /// FL-021: in front of a person at least once.
  bool wasInFront = false;

  final InletClock _clock;
  final Store _store;
  final Identity _identity;
  final Moment _began;
  final _seen = <String, Object?>{};
  final _old = <String>[];
  final _claimed = <String>{};
  final _dead = <DeadRun>[];
  String _id;
  int _touches = 0;
  bool _isResting = false;
  bool _isRunning = false;
  bool _wasForgotten = false;

  static int _lastId = 0;

  /// In the order they were made, also within a millisecond: what one run left goes before what the next one writes.
  static String _newId(InletClock clock) => uuidV7(_lastId = max(clock.now(), _lastId + 1)).replaceAll('-', '');

  /// Begun in this isolate, and not left: a hot restart forgets them, and `close` leaves one for two seconds.
  static final _living = <String>{};

  /// By a test alone, as a process begins.
  static void forgetLivingForTest() => _living.clear();

  /// Of this run. It may be another after a time away: make a key with it as you write.
  String get id => _id;

  /// The mark, before anything else this run writes.
  void begin() {
    _isRunning = true;
    _living.add(_id);
    _write();
  }

  /// Each minute, and when what the mark says is another.
  void touch() {
    if (!_isRunning) return;
    // Asleep for so long that another run took this one for dead, and what it had written with it.
    if (_store.isOpen && !_store.has(Store.markOf(_id))) _beAnother();
    _write();
  }

  void _write() {
    _touches += 1;
    _store.write(Store.markOf(_id), {
      'touches': _touches, 'at': _clock.now(), 'startedAt': _began.at, 'uptimeMs': _clock.since(_began).inMilliseconds, 'process': process,
      'isResting': _isResting, 'isWatched': isWatched && wasInFront, 'watchedFor': watchedFor, 'release': release,
      'identity': _identity.forTheMark(release['version']),
    });
  }

  void _beAnother() {
    _claimed.clear();
    _living.remove(_id);
    _store.run = _id = _newId(_clock);
    if (_isRunning) _living.add(_id);
  }

  /// A phone keeps the application hidden, where ending it is ordinary; or `close` has begun.
  void rest(bool isResting) {
    _isResting = isResting;
    touch();
  }

  /// The run ends as it should, or may: [comeBack] undoes it.
  void leave() {
    if (!_isRunning) return;
    _isRunning = false;
    _living.remove(_id);
    for (final run in _claimed) {
      _store.remove(_claimOf(run));
    }
    _claimed.clear();
    _store.remove(Store.markOf(_id));
  }

  void comeBack() {
    if (_isRunning) return;
    // Another run took what this one had left.
    if (_store.has(_claimOf(_id))) _beAnother();
    _isResting = false;
    begin();
  }

  // --- What other runs left ---

  /// Whether this run may send and delete what a key holds: it wrote it, or the run that did is gone, and all that it left is this
  /// one's to take.
  bool mayTake(String key) {
    final run = Store.runOf(key);
    // Claimed, it is this one's for good: a run that comes back finds the claim, and goes on as another.
    return run == _id || _claimed.contains(run) || (!_store.has(Store.markOf(run)) && _claim(run));
  }

  static String _claimOf(String run) => 'claim-$run';

  bool _claim(String run) {
    if (_claimed.contains(run)) return true;
    final key = _claimOf(run);
    if (_store.has(key)) {
      final by = _store.read(key)?['by'];
      if (by is String && by != _id && _store.has(Store.markOf(by))) return false;
      // Whoever had it is gone, too.
      if (_store.take(key) == null) return false;
    }
    if (!_store.create(key, {'by': _id})) return false;
    _claimed.add(run);
    return true;
  }

  /// The runs found dead since the last call, each for one run alone.
  List<DeadRun> takeDead() {
    final dead = _dead.toList();
    _dead.clear();
    return dead;
  }

  /// At the start. A phone runs an application once, so that a mark of another process is of a dead run (FL-046). Elsewhere none is
  /// taken for dead yet by its age, since the machine may have slept or its clock been moved, but one that two earlier runs saw
  /// unchanged is: an application that dies soon after each start never looks again.
  void look() {
    _clearClaims();
    if (isPhone) {
      for (final key in _others()) {
        // One of the same process is left to the next start: it may live beside this one, in an engine of its own. In a debug build
        // it is what a hot restart left, which the next process would take for a crash.
        final isElsewhere = _store.read(key)?['process'] != process;
        if (isElsewhere || (isDebug && !_living.contains(Store.runOf(key)))) _found(key);
      }
      return;
    }
    final before = _store.read(_seenKey) ?? const {};
    final now = <String, Object?>{};
    for (final key in _others()) {
      final mark = _store.read(key) ?? const {};
      final run = Store.runOf(key);
      final touches = mark['touches'];
      var since = _clock.now();
      var by = 0;
      if (before[run] case {'touches': final Object? last, 'since': final int seen, 'by': final int count}
          // A time that is still to come is of a clock that was set back: the count begins again.
          when last == touches && seen <= since) {
        since = seen;
        by = count;
      }
      if (by >= _enough && _clock.now() - since > lookAgainAfter.inMilliseconds) {
        _found(key);
        continue;
      }
      now[run] = {'touches': touches, 'since': since, 'by': by + 1};
      _seen[key] = touches;
      if (mark['at'] case final int at when _clock.now() - at > _oldAfter) _old.add(key);
    }
    if (now.isNotEmpty) {
      _store.write(_seenKey, now);
    } else if (before.isNotEmpty) {
      _store.remove(_seenKey);
    }
  }

  /// Seventy seconds later, those that were old.
  void lookAtTheOld() {
    _old.forEach(_judge);
    _old.clear();
  }

  /// Three minutes later: a run that lives has touched its mark meanwhile, whatever the clocks say.
  void lookAgain() => _seen.keys.toList().forEach(_judge);

  void _judge(String key) {
    final touches = _seen.remove(key);
    if (_store.read(key)?['touches'] == touches) _found(key);
  }

  void _found(String key) {
    final run = Store.runOf(key);
    if (!_store.has(key) || !_claim(run)) return;
    final mark = _store.take(key);
    if (mark == null) return;
    // A hot restart leaves the mark of the run before, in the process that goes on. In a release the number may be a new one's.
    final wasReplaced = isDebug && mark['process'] == process;
    final dead = DeadRun._(run, mark, wasWatched: !wasReplaced);
    if (_wasForgotten) dead.identity.remove('installationId');
    _dead.add(dead);
  }

  /// Claims on runs that have nothing left.
  void _clearClaims() {
    final all = _store.keys('');
    final runs = {for (final key in all) if (!key.startsWith('claim-')) Store.runOf(key)};
    for (final key in all) {
      if (key.startsWith('claim-') && !runs.contains(Store.runOf(key))) _store.remove(key);
    }
  }

  List<String> _others() => _store.keys('run-')..remove(Store.markOf(_id));

  /// AN-225: no mark keeps the installation ID, nor what was found. Every other mark is written again, also that of a run that
  /// lives: it may die later without another knowing of this no. Its touches stay, so that it is judged as before.
  void forget() {
    _wasForgotten = true;
    for (final run in _dead) {
      run.identity.remove('installationId');
    }
    for (final key in _others()) {
      if (_store.read(key) case final mark? when mark['identity'] is Map<String, Object?>) {
        final identity = {...mark['identity']! as Map<String, Object?>};
        if (identity.remove('installationId') != null) _store.write(key, {...mark, 'identity': identity});
      }
    }
    touch();
  }
}
