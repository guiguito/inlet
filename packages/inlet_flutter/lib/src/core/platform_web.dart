// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// A page, compiled to JavaScript or to WebAssembly.
library;

import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:ui_web' as ui_web;

import 'package:flutter/foundation.dart' show kDebugMode, kProfileMode;
import 'package:web/web.dart' as web;

import 'context.dart';
import 'lifecycle.dart' show hasTestBinding;
import 'platform.dart';

InletPlatform platformHere() => WebPlatform();

/// A page has no error of `dart:io`.
String? ioErrorName(Object error) => null;

final class WebPlatform implements InletPlatform {
  WebPlatform({bool isDebug = kDebugMode}) {
    // Two applications may be on one page, and no release is restarted so.
    if (!isDebug) return;
    // A hot restart begins Dart anew in the page that is there: what the run before listened to ends here (FL-008).
    const name = 'inlet_flutter';
    final before = web.window.getProperty<JSAny?>(name.toJS);
    if (before.isA<web.AbortController>()) (before! as web.AbortController).abort();
    web.window.setProperty(name.toJS, _listening);
  }

  /// Browsers let 64 KiB of such requests be on their way for one page.
  static const _mostOnTheWay = 60 * 1024;

  final _listening = web.AbortController();
  int _onTheWay = 0;

  @override
  Future<StoreBackend?> openStore(String folder) async {
    try {
      // A page in another site's frame may be refused the property itself.
      final storage = web.window.localStorage;
      storage.getItem('$sdkName:');
      return PageBackend(storage, '$sdkName:$folder:');
    } on Object {
      return null;
    }
  }

  @override
  Future<HttpAnswer> send(HttpAsk ask) async {
    final controller = web.AbortController();
    ask.cancel = () => controller.abort();
    var isLate = false;
    final limit = Timer(ask.timeout, () {
      isLate = true;
      controller.abort();
    });
    try {
      final answer = await _fetch(ask, signal: controller.signal);
      if (answer.failure == null) ask.onProgress?.call(1);
      return answer;
    } on Object {
      return HttpAnswer.none(isLate ? HttpFailure.timeout : HttpFailure.unclear);
    } finally {
      limit.cancel();
      ask.cancel = null;
    }
  }

  Future<HttpAnswer> _fetch(HttpAsk ask, {web.AbortSignal? signal, bool keepalive = false}) async {
    final headers = web.Headers();
    ask.headers.forEach((name, value) => headers.set(name, value));
    final init = web.RequestInit(
      method: ask.method,
      headers: headers,
      // FL-031: the next address would receive the proofs of Customer Support.
      redirect: 'manual',
      // Neither the cookies of an Inlet on the same address nor the address of the page.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      keepalive: keepalive,
    );
    if (signal != null) init.signal = signal;
    if (ask.length > 0) init.body = web.Blob([for (final part in ask.body) part.toJS].toJS);
    final response = await web.window.fetch(ask.url.toString().toJS, init).toDart;
    if (response.type == 'opaqueredirect') return HttpAnswer.none(HttpFailure.redirect);
    final bytes = await response.arrayBuffer().toDart;
    return HttpAnswer(
      response.status,
      headers: {'content-type': ?response.headers.get('content-type'), 'retry-after': ?response.headers.get('retry-after')},
      bytes: bytes.toDart.asUint8List(),
    );
  }

  @override
  Future<HttpAnswer>? sendAndLeave(HttpAsk ask) {
    final size = ask.length;
    if (_onTheWay + size > _mostOnTheWay) return null;
    _onTheWay += size;
    return () async {
      try {
        return await _fetch(ask, keepalive: true);
      } on Object {
        return HttpAnswer.none(HttpFailure.unclear);
      } finally {
        _onTheWay -= size;
      }
    }();
  }

  @override
  late final OsFacts os = browserFacts(web.window.navigator.userAgent);

  @override
  String get architecture => '';

  @override
  bool get isUnderTest => ui_web.TestEnvironment.instance != const ui_web.TestEnvironment.production() || hasTestBinding();

  @override
  BuildMode get mode => kDebugMode ? BuildMode.debug : kProfileMode ? BuildMode.profile : BuildMode.release;

  @override
  bool get isMainIsolate => true;

  @override
  int get process => 0;

  void Function() _listen(web.EventTarget target, String event, void Function(web.Event) hear) {
    final listener = hear.toJS;
    target.addEventListener(event, listener, web.AddEventListenerOptions(signal: _listening.signal));
    return () => target.removeEventListener(event, listener);
  }

  @override
  void Function() listenToPage(void Function(PageError) hear) => _listen(web.window, 'error', (event) {
    if (!event.isA<web.ErrorEvent>()) return;
    final error = event as web.ErrorEvent;
    final thrown = error.error;
    final stack = thrown.isA<JSObject>() ? (thrown! as JSObject).getProperty<JSAny?>('stack'.toJS) : null;
    hear(PageError(
      message: error.message,
      file: error.filename,
      line: error.lineno,
      column: error.colno,
      stack: stack.isA<JSString>() ? (stack! as JSString).toDart : '',
    ));
  });

  @override
  void Function()? listenToVisibility({required void Function() hidden, required void Function() shown, required void Function() left}) {
    final ends = [
      _listen(web.document, 'visibilitychange', (_) => web.document.visibilityState == 'hidden' ? hidden() : shown()),
      // Safari closes a page without the event before, and may bring it back as it was.
      _listen(web.window, 'pagehide', (_) => left()),
      _listen(web.window, 'pageshow', (_) {
        if (web.document.visibilityState == 'visible') shown();
      }),
    ];
    if (web.document.visibilityState == 'hidden') hidden();
    return () {
      for (final end in ends) {
        end();
      }
    };
  }

  @override
  PageChannel? openChannel(String name, void Function(String text) hear) {
    try {
      final channel = web.BroadcastChannel(name);
      final end = _listen(channel, 'message', (event) {
        final told = event.isA<web.MessageEvent>() ? (event as web.MessageEvent).data : null;
        if (told.isA<JSString>()) hear((told! as JSString).toDart);
      });
      return (
        tell: (text) {
          try {
            channel.postMessage(text.toJS);
          } on Object {
            // Closed meanwhile.
          }
        },
        close: () {
          end();
          channel.close();
        },
      );
    } on Object {
      return null;
    }
  }

  @override
  Future<bool> mayUseNetwork() async => true;
}

/// The page's `localStorage`, which the tabs of one origin share. The browser writes an entry whole or not at all: a value is one,
/// and rows are one for each time that some were added, `<key>#<number>`.
///
/// ponytail: `create` and `remove` look first and then write, which no browser makes one step for two tabs. Both may then send
/// the same, which has an ID that the server knows again; Web Locks would close it, and are asynchronous.
final class PageBackend implements StoreBackend {
  PageBackend(this._storage, this._prefix);

  final web.Storage _storage;
  final String _prefix;
  final _added = <String, int>{};

  @override
  int get most => 2 * 1024 * 1024;

  @override
  int measure(String text) => text.length;

  T? _orNull<T>(T? Function() read) {
    try {
      return read();
    } on Object {
      return null;
    }
  }

  @override
  String? read(String key) => _orNull(() => _storage.getItem('$_prefix$key'));

  @override
  void write(String key, String text) {
    try {
      _storage.setItem('$_prefix$key', text);
    } on Object {
      // A browser that refuses to write says it in the same way as one that is full.
      throw const StoreRefusal(isFull: true);
    }
  }

  @override
  bool create(String key, String text) {
    if (has(key)) return false;
    write(key, text);
    return true;
  }

  /// Every entry of ours, without the prefix.
  List<String> _names() =>
      _orNull(() => [
        for (var at = 0; at < _storage.length; at += 1)
          if (_storage.key(at) case final name? when name.startsWith(_prefix)) name.substring(_prefix.length),
      ]) ??
      const [];

  List<String> _entries(String key) => _names().where((name) => name.startsWith('$key#')).toList()..sort();

  @override
  List<String> rows(String key) => [
    for (final name in _entries(key))
      for (final line in (read(name) ?? '').split('\n'))
        if (line.isNotEmpty) line,
  ];

  @override
  void append(String key, List<String> rows) {
    final last = _added[key] ?? int.tryParse(_entries(key).lastOrNull?.split('#').last ?? '') ?? 0;
    write('$key#${'${last + 1}'.padLeft(6, '0')}', rows.join('\n'));
    _added[key] = last + 1;
  }

  @override
  bool remove(String key) {
    var isOurs = false;
    // It has a value or rows, never both, and to look for rows lists the whole storage.
    for (final name in read(key) != null ? [key] : _entries(key)) {
      if (read(name) == null) continue;
      isOurs = true;
      _orNull(() => _storage.removeItem('$_prefix$name'));
      if (read(name) != null) throw const StoreRefusal(isFull: false);
    }
    return isOurs;
  }

  @override
  bool has(String key) => read(key) != null || _entries(key).isNotEmpty;

  @override
  Set<String> keys() => {for (final name in _names()) name.split('#').first};

  @override
  Map<String, int> sizes() {
    final found = <String, int>{};
    for (final name in _names()) {
      final key = name.split('#').first;
      found[key] = (found[key] ?? 0) + (read(name)?.length ?? 0);
    }
    return found;
  }

  @override
  void sweep({required bool all}) {}
}
