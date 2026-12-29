// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// The events that wait (AN-231, 9.4): in memory, the oldest first, and on the device in segments of at most a hundred, added at
/// the end by the run that writes them, each removed once all of it was answered or dropped. Until then a row `{gone}` names those
/// of it that were, so that no start brings them back (AN-233). A row written again replaces the one before.
library;

import 'dart:convert';

import '../core/core.dart';
import '../core/json.dart';
import '../core/store.dart';
import '../core/text.dart';

const _segmentSize = 100;

final class Queued {
  Queued(this.event, {this.standard = false, this.resolve = false, this.needsSession = false});

  Map<String, Object?> event;

  /// One of the SDK's own: the last to go when the queue is full.
  final bool standard;

  /// AN-228: `crashReporting` is still to be decided, as it is first sent.
  bool resolve;

  /// Tracked before there was a session (FL-021): it takes the one that begins.
  bool needsSession;

  String segment = '';
  bool isGone = false;
  int? _bytes;

  String get id => '${event['eventId']}';
  int get bytes => _bytes ??= utf8.encode(writeJson(event) ?? '').length;

  void changed() => _bytes = null;

  Map<String, Object?> get row => {'event': event, 'standard': standard, if (resolve) 'resolve': true};
}

final class EventQueue {
  EventQueue(this._core, this._ending, this._most);

  final InletCore _core;
  final String _ending;
  final int _most;

  final items = <Queued>[];
  final _unwritten = <Queued>[];

  /// The items of each segment that are not answered.
  final _left = <String, int>{};
  String _segment = '';
  int _rows = 0;
  int _numbered = 0;

  /// Those that had to go for it (AN-231).
  List<Queued> add(Queued one) {
    items.add(one);
    _unwritten.add(one);
    return _bound();
  }

  void write() {
    while (_unwritten.isNotEmpty) {
      if (_segment.isEmpty || _rows >= _segmentSize || Store.runOf(_segment) != _core.runs.id) {
        _rows = 0;
        _segment = Store.keyOf(Store.events, _core.runs.id, 'q${_numbered += 1}', _ending);
      }
      final taken = _unwritten.take(_segmentSize - _rows).toList();
      _unwritten.removeRange(0, taken.length);
      for (final one in taken) {
        one.segment = _segment;
      }
      _left[_segment] = (_left[_segment] ?? 0) + taken.length;
      _rows += taken.length;
      _core.store.append(_segment, [for (final one in taken) one.row]);
    }
  }

  /// Of one that changed.
  void rewrite(Queued one) {
    one.changed();
    if (one.segment.isNotEmpty) _core.store.append(one.segment, [one.row]);
  }

  /// Answered or dropped: it leaves memory, and its segment once all of it did.
  void remove(Iterable<Queued> gone) {
    final named = <String, List<String>>{};
    for (final one in gone) {
      if (one.isGone) continue;
      one.isGone = true;
      if (_left.containsKey(one.segment)) (named[one.segment] ??= []).add(one.id);
    }
    items.removeWhere((one) => one.isGone);
    _unwritten.removeWhere((one) => one.isGone);
    for (final MapEntry(key: segment, value: ids) in named.entries) {
      final left = (_left[segment] ?? 0) - ids.length;
      if (left > 0) {
        _left[segment] = left;
        _core.store.append(segment, [{'gone': ids}]);
      } else {
        _left.remove(segment);
        _core.store.remove(segment);
        if (segment == _segment) _segment = '';
      }
    }
  }

  List<Queued> _bound() {
    final over = items.length - _most;
    if (over <= 0) return const [];
    final going = [...items.where((one) => !one.standard), ...items.where((one) => one.standard)].take(over).toList();
    remove(going);
    return going;
  }

  /// Segments that are free now (9.4): those another run left, and those this one wrote before it was another. Those that had to go
  /// for them.
  // ponytail: all are read at once; a thousand events are a few milliseconds. One segment a turn if a device says otherwise.
  List<Queued> load() {
    var at = 0;
    for (final key in _core.store.keys('${Store.events}-')) {
      if (!key.endsWith('-$_ending') || _left.containsKey(key) || key.contains('-held-') || !_core.runs.mayTake(key)) continue;
      final found = <String, Queued>{};
      final gone = <Object?>[];
      for (final row in _core.store.rows(key)) {
        if (row['gone'] case final List<Object?> ids) {
          gone.addAll(ids);
        } else if (row['event'] case final Map<String, Object?> event) {
          if (normalizeUuid(event['eventId']) case final id?) {
            found[id] = Queued(event, standard: row['standard'] == true, resolve: row['resolve'] == true)
              ..segment = key;
          }
        }
      }
      gone.forEach(found.remove);
      if (found.isEmpty) {
        _core.store.remove(key);
        continue;
      }
      _left[key] = found.length;
      // Older than what this run tracked, and in front of it.
      items.insertAll(at, found.values);
      at += found.length;
    }
    return at == 0 ? const [] : _bound();
  }

  /// The store let a segment go to make room. Those that were in it.
  List<Queued> evicted(String key) {
    final gone = [...items.where((one) => one.segment == key)];
    items.removeWhere((one) => one.segment == key);
    _left.remove(key);
    if (key == _segment) _segment = '';
    return gone;
  }

  void clear() {
    items.clear();
    _unwritten.clear();
    _left.clear();
    _segment = '';
  }
}
