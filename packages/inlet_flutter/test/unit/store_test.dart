import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/platform_io.dart';
import 'package:inlet_flutter/src/core/store.dart';

import '../support/fake_platform.dart';

void main() {
  late Directory folder;
  final said = <String>[];
  final evicted = <String>[];
  setUp(() {
    folder = Directory.systemTemp.createTempSync('inlet-store');
    said.clear();
    evicted.clear();
  });
  tearDown(() {
    if (folder.existsSync()) folder.deleteSync(recursive: true);
  });
  FileBackend files() => FileBackend('${folder.path}/inlet');
  Store store([StoreBackend? device, Memory? memory]) => Store(memory ?? Memory(), say: said.add, evicted: evicted.add)
    ..open(device)
    ..weigh();

  test('a value and rows are there for the next run', () {
    final one = store(files());
    expect(one.write('a', {'text': 'é😀\n"'}), isTrue);
    expect(one.append('events-r-q-x', [{'n': 1}, {'n': 2}]), isTrue);
    one.append('events-r-q-x', [{'n': 3}]);
    final two = store(files());
    expect(two.read('a'), {'text': 'é😀\n"'});
    expect(two.rows('events-r-q-x'), [{'n': 1}, {'n': 2}, {'n': 3}]);
    expect(two.keys(''), ['a', 'events-r-q-x']);
    expect(two.isLasting('a'), isTrue);
    two.remove('a');
    expect(one.has('a'), isFalse);
    expect(one.read('a'), isNull);
  });

  test('a file cut at any byte gives the one before', () {
    final backend = files();
    store(backend).write('a', {'text': 'before'});
    final next = utf8.encode('{"text":"é after"}');
    for (var length = 0; length <= next.length; length += 1) {
      // Killed as it writes: the half is beside the whole.
      File('${folder.path}/inlet/a.1-1.part').writeAsBytesSync(next.sublist(0, length));
      expect(store(files()).read('a'), {'text': 'before'});
      expect(store(files()).keys(''), ['a']);
    }
    // Rows are added in place: what is not whole is not there, and what comes next is whole.
    for (var length = 1; length < next.length; length += 1) {
      final file = File('${folder.path}/inlet/rows$length.jsonl')..writeAsBytesSync([...utf8.encode('{"n":1}\n'), ...next.sublist(0, length)]);
      expect(store(files()).rows('rows$length'), [{'n': 1}]);
      store(files()).append('rows$length', [{'n': 2}]);
      expect(store(files()).rows('rows$length'), [{'n': 1}, {'n': 2}]);
      file.deleteSync();
    }
    // Cut by something else than a run of ours.
    for (var length = 0; length < next.length; length += 1) {
      File('${folder.path}/inlet/a.json').writeAsBytesSync(next.sublist(0, length));
      expect(store(files()).read('a'), isNull);
    }
  });

  test('what is not of the shape it should have is as if it was not there', () {
    final one = store(files());
    for (final bytes in [utf8.encode('[1]'), utf8.encode('3'), [0xFF, 0xFE], <int>[]]) {
      File('${folder.path}/inlet/a.json').writeAsBytesSync(bytes);
      expect(one.read('a'), isNull);
    }
    File('${folder.path}/inlet/r.jsonl').writeAsBytesSync([...utf8.encode('3\n{"a":1}\n'), 0xFF, 10, ...utf8.encode('{"a":2}\n')]);
    expect(one.rows('r'), [{'a': 1}, {'a': 2}]);
    Directory('${folder.path}/inlet/d.json').createSync();
    expect(one.read('d'), isNull);
  });

  test('what is half written goes at a sweep, and at the start when it is old', () {
    final backend = files();
    final part = File('${folder.path}/inlet/a.1-1.part')..writeAsStringSync('x');
    store(backend);
    expect(part.existsSync(), isTrue, reason: 'another run may be at it');
    part.setLastModifiedSync(DateTime.now().subtract(const Duration(minutes: 5)));
    store(backend);
    expect(part.existsSync(), isFalse);
    part.writeAsStringSync('x');
    store(backend).sweep();
    expect(part.existsSync(), isFalse);
  });

  test('the folder is its user’s alone, and made again when somebody emptied it', () {
    final one = store(files());
    if (!Platform.isWindows) expect(Directory('${folder.path}/inlet').statSync().mode & 0x3F, 0);
    Directory('${folder.path}/inlet').deleteSync(recursive: true);
    expect(one.write('a', {'n': 1}), isTrue);
    expect(one.append('r', [{'n': 1}]), isTrue);
    expect(one.isLasting('a') && one.isLasting('r'), isTrue);
  });

  test('of all runs one takes a value, and one creates it', () {
    final one = store(files());
    final two = store(files());
    expect(one.create('a', {'by': 1}), isTrue);
    expect(two.create('a', {'by': 2}), isFalse);
    expect(two.read('a'), {'by': 1});
    expect(two.take('a'), {'by': 1});
    expect(one.take('a'), isNull);
  });

  test('what was called before the folder is known is written in its order once it is', () {
    final device = FakeDevice()
      ..values['old'] = '{"n":0}'
      ..lines['r'] = ['{"n":0}'];
    final one = Store(Memory(), say: said.add, evicted: evicted.add);
    one
      ..write('mark', {'n': 1})
      ..append('r', [{'n': 1}])
      ..append('r', [{'n': 2}])
      ..remove('old')
      ..write('mark', {'n': 2});
    expect(one.rows('r'), [{'n': 1}, {'n': 2}]);
    expect(said, isEmpty);
    one.open(device);
    expect(device.log, ['mark', 'r']);
    expect(device.values, {'mark': '{"n":2}'});
    expect(one.rows('r'), [{'n': 0}, {'n': 1}, {'n': 2}]);
  });

  test('of two first launches the installation that was written stays', () {
    final device = FakeDevice()..values['installation-id'] = '{"id":"theirs"}';
    final one = Store(Memory(), say: said.add, evicted: evicted.add)..write('installation-id', {'id': 'ours'});
    one.open(device);
    expect(one.read('installation-id'), {'id': 'theirs'});
  });

  test('two databases in one folder never read each other’s keys', () {
    final one = store(files());
    one
      ..append(Store.keyOf('events', 'r', 'q', 'aaaa'), [{'n': 1}])
      ..append(Store.keyOf('events', 'r', 'q', 'bbbb'), [{'n': 2}]);
    expect(one.rows(Store.keyOf('events', 'r', 'q', 'aaaa')), [{'n': 1}]);
    expect(Store.runOf(Store.keyOf('events', 'r', 'q', 'aaaa')), 'r');
    expect(Store.runOf('x'), '');
  });

  test('a device that refuses in the middle keeps the rest in memory, says so once, and takes it when it can', () {
    final device = FakeDevice();
    final one = store(device);
    one
      ..write('a', {'n': 1})
      ..append('r', [{'n': 1}]);
    device.isRefusing = true;
    expect(one.write('a', {'n': 2}), isFalse);
    expect(one.append('r', [{'n': 2}]), isFalse);
    expect(one.create('b', {'n': 1}), isTrue);
    expect(one.create('b', {'n': 2}), isFalse);
    expect(one.read('a'), {'n': 2});
    expect(one.rows('r'), [{'n': 1}, {'n': 2}]);
    expect(one.isLasting('a'), isFalse);
    expect(said, hasLength(1));
    device.isRefusing = false;
    one.write('c', {'n': 1});
    expect(device.values['a'], '{"n":2}');
    expect(device.lines['r'], ['{"n":1}', '{"n":2}']);
    expect(one.isLasting('b'), isTrue);
  });

  test('what the device would not let go of is not there, and goes when it can', () {
    final device = FakeDevice();
    final one = store(device)
      ..write('a', {'n': 1})
      ..append('r', [{'n': 1}]);
    device.keepsAll = true;
    one
      ..remove('a')
      ..remove('r');
    expect(one.has('a') || one.has('r'), isFalse);
    expect(one.keys(''), isEmpty);
    one.append('r', [{'n': 2}]);
    expect(one.rows('r'), [{'n': 2}]);
    device.keepsAll = false;
    one.write('b', {'n': 1});
    expect(device.values.keys, ['b']);
    expect(device.lines['r'], ['{"n":2}']);
  });

  test('past the bound the oldest events go, then reports, never those of a run that lives, nor the person’s no', () {
    final device = FakeDevice()..most = 340;
    final one = store(device)..run = 'me';
    final row = {'text': 'x' * 60};
    one
      ..append('report-old-1-x', [row])
      ..write('run-alive', {'n': 1})
      ..append('events-alive-q-x', [row])
      ..append('events-b-q-x', [row])
      ..append('events-a-q-x', [row])
      ..append('events-me-1-x', [row]);
    expect(evicted, ['events-a-q-x']);
    one.append('events-me-2-x', [row, row]);
    expect(evicted, ['events-a-q-x', 'events-b-q-x', 'events-me-1-x']);
    // One that no room would be enough for costs nothing.
    expect(one.append('events-me-3-x', [for (var i = 0; i < 20; i += 1) row]), isFalse);
    expect(evicted, hasLength(3));
    expect(one.rows('events-me-3-x'), hasLength(20));
    device.most = 10;
    expect(one.write(Store.optOut, {'optedOut': true}), isTrue);
  });

  test('room is made with a few looks at the folder, however many runs are dead', () {
    final device = FakeDevice()..most = 8000;
    for (var i = 100; i < 200; i += 1) {
      device.lines['events-$i-q-x'] = ['{"text":"${'x' * 60}"}'];
    }
    final one = store(device)..run = 'me';
    device.looks = 0;
    one.append('events-me-q-x', [{'text': 'x' * 1500}]);
    expect(evicted.first, 'events-100-q-x');
    expect(device.looks, lessThan(5));
  });

  test('a full device gives its oldest events for the person’s no', () {
    final device = _Full();
    final one = store(device)
      ..append('events-a-q-x', [{'n': 1}])
      ..append('events-b-q-x', [{'n': 1}]);
    device.room = 2;
    expect(one.write(Store.optOut, {'optedOut': true}), isTrue);
    expect(evicted, ['events-a-q-x']);
    expect(one.write('other', {'n': 1}), isFalse);
  });

  test('what is no JSON is not kept, and said', () {
    final one = store(FakeDevice());
    expect(one.write('a-b', {'n': DateTime(2026)}), isFalse);
    one.append('r', [{'n': 1}, {'n': Object()}]);
    expect(one.rows('r'), [{'n': 1}]);
    expect(said, hasLength(2));
  });
}

/// Room for so many keys.
final class _Full implements StoreBackend {
  final _device = FakeDevice();
  int room = 100;

  void _check(String key) {
    if (!_device.has(key) && _device.sizes().length >= room) throw const StoreRefusal(isFull: true);
  }

  @override
  void write(String key, String text) {
    _check(key);
    _device.write(key, text);
  }

  @override
  bool create(String key, String text) {
    _check(key);
    return _device.create(key, text);
  }

  @override
  void append(String key, List<String> rows) {
    _check(key);
    _device.append(key, rows);
  }

  @override
  int get most => _device.most;
  @override
  String? read(String key) => _device.read(key);
  @override
  List<String> rows(String key) => _device.rows(key);
  @override
  bool remove(String key) => _device.remove(key);
  @override
  bool has(String key) => _device.has(key);
  @override
  Iterable<String> keys() => _device.keys();
  @override
  Map<String, int> sizes() => _device.sizes();
  @override
  int measure(String text) => _device.measure(text);
  @override
  void sweep({required bool all}) {}
}
