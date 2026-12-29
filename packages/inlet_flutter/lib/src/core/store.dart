// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'json.dart';
import 'platform.dart';

/// What the device has not taken, for the runs of one process: what is written before the folder is known (FL-033), and what a
/// device that refuses or is full did not store. A run begun after `close` finds there what the one before could not write.
final class Memory {
  final values = <String, String>{};
  final rows = <String, List<String>>{};

  /// Removed, but the device would not let go of them, or is not known yet: they are not there, and are removed once they can be.
  final gone = <String>{};
}

/// What waits on the device (FL-032, 9.4), under keys that have either a value, replaced whole, or rows, added at the end.
/// Synchronous: what is written is written as the call returns, on the device or, until it can be, in memory.
///
/// Anybody may have changed what is read: a value or a row that is not whole is as if it was not there, and stays, since another
/// run may be at it.
final class Store {
  Store(this._memory, {required void Function(String) say, required void Function(String key) evicted}) : _say = say, _evicted = evicted;

  /// The kinds that go when all is full, in this order (9.4).
  static const events = 'events';
  static const report = 'report';
  static const installation = 'installation-id';
  static const optOut = 'analytics-opt-out';

  /// Small, and written past every bound: what the person chose, who the installation is, and the proof of who wrote.
  static const _always = [optOut, installation, 'support-participant'];

  final Memory _memory;
  final void Function(String) _say;
  final void Function(String) _evicted;
  StoreBackend? _device;
  bool _isOpen = false;
  bool _wasRefused = false;
  bool _isWritingWhatWaits = false;
  bool _mayRetry = false;
  Map<String, int> _sizes = {};
  bool _isWeighed = false;

  /// The keys on the device, while a look goes on: see [beginLook].
  Set<String>? _listed;

  /// The run that writes, whose own events may go to make room.
  String run = '';

  /// `<kind>-<run>-<name>-<ending>`: what a run writes for itself, and nobody else touches while it lives. Lower case letters,
  /// digits, `_` and `.`, and no `-` within a part.
  static String keyOf(String kind, String run, String name, String ending) => '$kind-$run-$name-$ending';

  /// The run in such a key, or an empty text.
  static String runOf(String key) => key.split('-').elementAtOrNull(1) ?? '';

  static String markOf(String run) => 'run-$run';

  bool get isOpen => _isOpen;

  /// The folder is known, or the device refuses it. What waited is written.
  void open(StoreBackend? device) {
    _isOpen = true;
    _device = device;
    if (device == null) {
      _refused();
      return;
    }
    // Of two first launches at one moment, the one that was written stays for both.
    if (readObject(device.read(installation)) != null && !_memory.gone.contains(installation)) _memory.values.remove(installation);
    // AN-225: what was tracked before a stored no could be read is not written. A yes of this run has removed the no by now.
    if (!_memory.gone.contains(optOut) && readObject(device.read(optOut)) != null) {
      _memory.rows.removeWhere((key, _) => key.startsWith('$events-') && key.contains('-held-'));
    }
    _writeWhatWaits();
  }

  /// What all of it takes, so that room is made from now on. Apart from [open], since it looks at each file (9.5).
  void weigh() {
    _device?.sweep(all: false);
    _sizes = _device?.sizes() ?? {};
    _isWeighed = true;
  }

  /// Until [endLook], [keys] lists the folder once for all who ask. What another run writes meanwhile is found at the next look; what it
  /// takes, `mayTake` and a read tell.
  void beginLook() => _listed = {...?_device?.keys()};

  void endLook() => _listed = null;

  Map<String, Object?>? read(String key) => readObject(readText(key));

  /// As it is written: JSON, if nobody else wrote it.
  String? readText(String key) => _memory.values[key] ?? (_memory.gone.contains(key) ? null : _device?.read(key));

  /// Whether it is on the device. If not, it is kept in memory, read as any other, and tried again after the next write that
  /// succeeds: nothing is to be done.
  bool write(String key, Map<String, Object?> value) {
    final text = writeJson(value);
    if (text == null) {
      _say('What was to be kept as ${key.split('-').first} nests too deep, or is no JSON, and was not.');
      return false;
    }
    return _write(key, text);
  }

  /// [write] of JSON that is written already.
  bool writeText(String key, String text) => _write(key, text);

  /// [write] where there is nothing yet, for one of all runs alone: whether it is ours.
  bool create(String key, Map<String, Object?> value) {
    if (has(key)) return false;
    final text = writeJson(value);
    if (text == null) return false;
    final device = _device;
    if (device != null && !_memory.gone.contains(key)) {
      try {
        if (!device.create(key, text)) return false;
        _sizes[key] = device.measure(text);
        _listed?.add(key);
        return true;
      } on StoreRefusal {
        // As any other write.
      }
    }
    _write(key, text);
    return true;
  }

  /// Adds rows at the end, in one go. As [write] for the rest.
  bool append(String key, List<Map<String, Object?>> rows) {
    final lines = [for (final row in rows) ?writeJson(row)];
    if (lines.length < rows.length) _say('A row that nests too deep, or is no JSON, was not kept.');
    return lines.isEmpty || _append(key, lines);
  }

  List<Map<String, Object?>> rows(String key) => [
    if (!_memory.gone.contains(key))
      for (final line in _device?.rows(key) ?? const <String>[]) ?readObject(line),
    for (final line in _memory.rows[key] ?? const <String>[]) ?readObject(line),
  ];

  bool has(String key) =>
      _memory.values.containsKey(key) ||
      _memory.rows.containsKey(key) ||
      (!_memory.gone.contains(key) && (_device?.has(key) ?? false));

  void remove(String key) {
    _memory.values.remove(key);
    _memory.rows.remove(key);
    _removeFromDevice(key);
  }

  /// Reads a value and removes it, for one caller of all runs: null for the others.
  Map<String, Object?>? take(String key) {
    final value = read(key);
    final wasHere = _memory.values.remove(key) != null;
    return _removeFromDevice(key) || wasHere ? value ?? const {} : null;
  }

  /// In their order, in which what a run wrote later comes later. It lists the folder: not for what comes at each event.
  List<String> keys(String prefix) => {
    for (final key in _listed ?? _device?.keys() ?? const <String>[])
      if (key.startsWith(prefix) && !_memory.gone.contains(key)) key,
    for (final key in _memory.values.keys.followedBy(_memory.rows.keys))
      if (key.startsWith(prefix)) key,
  }.toList()..sort();

  /// Whether a key is on the device rather than in memory. Known once the store is open.
  bool isLasting(String key) => _device != null && !_memory.values.containsKey(key) && !_memory.rows.containsKey(key);

  /// AN-225: nothing half written keeps what was forgotten.
  void sweep() => _device?.sweep(all: true);

  bool _write(String key, String text) {
    final device = _device;
    if (device != null && _save(key, device, device.measure(text), () => device.write(key, text))) {
      _memory.values.remove(key);
      _memory.gone.remove(key);
      _writeWhatWaits();
      return true;
    }
    _memory.values[key] = text;
    _refused();
    return false;
  }

  bool _append(String key, List<String> lines) {
    if (_memory.gone.contains(key) && !_memory.rows.containsKey(key)) _removeFromDevice(key);
    final device = _device;
    // Behind rows that wait already, or they would change places.
    if (device != null && !_memory.rows.containsKey(key) && !_memory.gone.contains(key)) {
      final size = (_sizes[key] ?? 0) + lines.fold<int>(0, (sum, line) => sum + device.measure(line) + 1);
      if (_save(key, device, size, () => device.append(key, lines))) {
        _writeWhatWaits();
        return true;
      }
    }
    (_memory.rows[key] ??= []).addAll(lines);
    _refused();
    return false;
  }

  bool _removeFromDevice(String key) {
    final device = _device;
    if (device == null) {
      if (!_isOpen) _memory.gone.add(key);
      return false;
    }
    try {
      final isOurs = device.remove(key);
      _memory.gone.remove(key);
      _sizes.remove(key);
      _listed?.remove(key);
      return isOurs;
    } on StoreRefusal {
      _memory.gone.add(key);
      return false;
    }
  }

  void _refused() {
    if (!_isOpen || _wasRefused) return;
    _wasRefused = true;
    _say('The device refuses to store, or is full. What waits is kept in memory for this run.');
  }

  void _writeWhatWaits() {
    // Each that succeeds comes back here.
    if (_isWritingWhatWaits || (_memory.gone.isEmpty && _memory.values.isEmpty && _memory.rows.isEmpty)) return;
    _isWritingWhatWaits = true;
    for (final key in _memory.gone.toList()) {
      // One that was written again takes the place of what is there.
      if (!_memory.values.containsKey(key)) _removeFromDevice(key);
    }
    // Every one is tried: one that cannot be written holds back no other.
    for (final MapEntry(:key, value: text) in _memory.values.entries.toList()) {
      _write(key, text);
    }
    for (final key in _memory.rows.keys.toList()) {
      final lines = _memory.rows.remove(key);
      if (lines != null) _append(key, lines);
    }
    _isWritingWhatWaits = false;
  }

  /// 9.4: at most [StoreBackend.most] in all, and a device that is full gives up its oldest events for what must not be lost.
  bool _save(String key, StoreBackend device, int size, void Function() save) {
    bool isSaved({required bool orRetry}) {
      try {
        save();
        _sizes[key] = size;
        _listed?.add(key);
        return true;
      } on StoreRefusal catch (refusal) {
        _mayRetry = refusal.isFull && orRetry;
        return false;
      }
    }

    if (!_makeRoom(key, device, size)) return false;
    if (isSaved(orRetry: _isAlwaysWritten(key))) return true;
    return _mayRetry && _evictable(key).any((one) => _evict(one) && isSaved(orRetry: true));
  }

  /// Nothing goes when that would not be enough, so that a value too large to keep costs nothing else.
  bool _makeRoom(String key, StoreBackend device, int size) {
    if (!_isWeighed) return true;
    int over() => size - (_sizes[key] ?? 0) + _sizes.values.fold<int>(0, (sum, one) => sum + one) - device.most;
    if (over() <= 0) return true;
    // Others have written and removed since.
    _sizes = device.sizes();
    var left = over();
    if (left <= 0) return true;
    final going = <String>[];
    for (final one in _evictable(key)) {
      if (left <= 0) break;
      left -= _sizes[one] ?? 0;
      going.add(one);
    }
    if (left > 0) return _isAlwaysWritten(key);
    going.forEach(_evict);
    return true;
  }

  /// Events first, then crash reports, the oldest before the others, and never what another run that lives is writing.
  List<String> _evictable(String key) {
    final all = {...?_device?.keys()}..removeAll(_memory.gone);
    bool lives(String other) => all.contains(markOf(other)) || _memory.values.containsKey(markOf(other));
    final sorted = all.toList()..sort();
    return [
      for (final kind in const [events, report])
        for (final one in sorted)
          if (one != key && one.startsWith('$kind-') && (runOf(one) == run || !lives(runOf(one)))) one,
    ];
  }

  bool _evict(String key) {
    _removeFromDevice(key);
    if (_memory.gone.contains(key)) return false;
    _evicted(key);
    return true;
  }

  static bool _isAlwaysWritten(String key) => _always.any(key.startsWith);
}
