import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/json.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:inlet_flutter/src/core/platform_web.dart';
import 'package:inlet_flutter/src/core/store.dart';
import 'package:inlet_flutter/src/core/text.dart';
import 'package:web/web.dart' as web;

void main() {
  setUp(() => web.window.localStorage.clear());

  Future<Store> open([void Function(String)? evicted]) async =>
      Store(Memory(), say: (_) {}, evicted: evicted ?? (_) {})..open(await WebPlatform().openStore('inlet'));

  test('a value and rows are there for the next page, under keys of ours', () async {
    final one = await open();
    one
      ..write('a', {'text': 'é😀\n"'})
      ..append('events-r-q-x', [{'n': 1}, {'n': 2}])
      ..append('events-r-q-x', [{'n': 3}]);
    web.window.localStorage.setItem('else', 'x');
    final two = await open();
    expect(two.read('a'), {'text': 'é😀\n"'});
    expect(two.rows('events-r-q-x'), [{'n': 1}, {'n': 2}, {'n': 3}]);
    two.append('events-r-q-x', [{'n': 4}]);
    expect(one.rows('events-r-q-x'), hasLength(4));
    expect(two.keys(''), ['a', 'events-r-q-x']);
    for (var at = 0; at < web.window.localStorage.length; at += 1) {
      expect(web.window.localStorage.key(at), anyOf('else', startsWith('inlet_flutter:inlet:')));
    }
    two.remove('events-r-q-x');
    expect(one.has('events-r-q-x'), isFalse);
    expect(one.create('a', {}), isFalse);
    expect(one.take('a'), {'text': 'é😀\n"'});
    expect(two.take('a'), isNull);
  });

  test('a localStorage that is refused gives no store, and a full one keeps what waits in memory', () async {
    final prototype = web.window.getProperty<JSObject>('Storage'.toJS).getProperty<JSObject>('prototype'.toJS);
    final setItem = prototype.getProperty<JSAny>('setItem'.toJS);
    final getItem = prototype.getProperty<JSAny>('getItem'.toJS);
    void fails(JSAny? _, [JSAny? _]) => throw StateError('refused');
    final one = await open();
    one.write('a', {'n': 1});
    try {
      prototype.setProperty('setItem'.toJS, fails.toJS);
      expect(one.write('a', {'n': 2}), isFalse);
      expect(one.append('r', [{'n': 1}]), isFalse);
      expect(one.read('a'), {'n': 2});
      prototype.setProperty('getItem'.toJS, fails.toJS);
      expect(await WebPlatform().openStore('inlet'), isNull);
    } finally {
      prototype
        ..setProperty('setItem'.toJS, setItem)
        ..setProperty('getItem'.toJS, getItem);
    }
    one.write('b', {'n': 1});
    expect((await open()).read('a'), {'n': 2});
    expect((await open()).rows('r'), [{'n': 1}]);
  });

  test('a hot restart ends what the run before listened to', () {
    var heard = 0;
    final first = WebPlatform();
    first
      ..listenToVisibility(hidden: () => heard += 1, shown: () => heard += 1, left: () => heard += 1)
      ..listenToPage((_) => heard += 1);
    web.window.dispatchEvent(web.Event('pagehide'));
    expect(heard, 1);
    final second = WebPlatform();
    web.window
      ..dispatchEvent(web.Event('pagehide'))
      ..dispatchEvent(web.ErrorEvent('error', web.ErrorEventInit(message: 'x')));
    expect(heard, 1);
    PageError? told;
    final end = second.listenToPage((error) => told = error);
    web.window.dispatchEvent(web.ErrorEvent('error', web.ErrorEventInit(message: 'x', filename: 'main.js', lineno: 3, colno: 4)));
    expect((told?.message, told?.file, told?.line, told?.column, told?.stack), ('x', 'main.js', 3, 4, ''));
    end();
    told = null;
    web.window.dispatchEvent(web.ErrorEvent('error', web.ErrorEventInit(message: 'x')));
    expect(told, isNull);
  });

  test('in a release, a second application on the page leaves the first one its listeners', () {
    var heard = 0;
    final end = WebPlatform(isDebug: false).listenToPage((_) => heard += 1);
    WebPlatform(isDebug: false);
    web.window.dispatchEvent(web.ErrorEvent('error', web.ErrorEventInit(message: 'x')));
    expect(heard, 1);
    end();
  });

  test('a page that is loaded or brought back behind another is not shown', () {
    var shown = 0;
    final end = WebPlatform().listenToVisibility(hidden: () {}, shown: () => shown += 1, left: () {});
    final document = web.document as JSObject;
    void see(String state) => globalContext
        .getProperty<JSObject>('Object'.toJS)
        .callMethod('defineProperty'.toJS, document, 'visibilityState'.toJS, {'configurable': true, 'value': state}.jsify());
    see('hidden');
    web.window.dispatchEvent(web.Event('pageshow'));
    expect(shown, 0);
    see('visible');
    web.window.dispatchEvent(web.Event('pageshow'));
    expect(shown, 1);
    document.delete('visibilityState'.toJS);
    end?.call();
  });

  test('a request to nobody is unclear, a late one timed out, and more than 60 KiB do not leave with the page', () async {
    final platform = WebPlatform();
    final answer = await platform.send(HttpAsk('GET', Uri.parse('http://127.0.0.1:1/x')));
    expect(answer.failure, HttpFailure.unclear);
    final ask = HttpAsk('POST', Uri.parse('http://127.0.0.1:1/x'), body: Body40.parts);
    final first = platform.sendAndLeave(ask);
    expect(first, isNotNull);
    expect(platform.sendAndLeave(ask), isNull);
    expect((await first)?.failure, HttpFailure.unclear);
    expect(platform.sendAndLeave(ask), isNotNull);
  });

  test('text and JSON as on the VM', () {
    expect(writeJson([3.0, -0.0, 5.5, double.nan, 1e-7]), '[3,0,5.5,null,1e-7]');
    expect(uuidV7(0x0193F2A47C1E), startsWith('0193f2a4-7c1e-7'));
    expect(sanitizeText('a\uD83Db'), 'a\uFFFDb');
    expect(sha256Hex('é😀中'), 'fec0e4d258099829d5bffb1aaf8cc362a5f79a762115b6daf5cda91cea5dc6c8');
  });

  testWidgets('a widget test in a browser is known as one', (tester) async {
    Inlet.restartForTest(null);
    Inlet.init(baseUrl: '', publishableKey: '', analytics: const AnalyticsOptions(databaseId: ''), app: () => runApp(const SizedBox()));
    await tester.pump();
    expect(Inlet.coreForTest.isMuted, isTrue);
    expect(web.window.localStorage.length, 0);
    await Inlet.close();
  });
}

/// 40 KiB.
abstract final class Body40 {
  static final parts = [Uint8List(40 * 1024)];
}
