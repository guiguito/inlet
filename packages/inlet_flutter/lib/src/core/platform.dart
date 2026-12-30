// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// What differs between `dart:io` and the web, and nothing else: platform_io.dart and platform_web.dart, chosen as the
/// application is compiled. A test gives its own.
library;

import 'dart:typed_data';

export 'platform_io.dart' if (dart.library.js_interop) 'platform_web.dart' show ioErrorName, platformHere;

/// Flutter's three ways to build.
enum BuildMode { debug, profile, release }

/// The system, in the words of 9.3. [platform] is that of events: `android`, `ios`, `macos`, `windows`, `linux`, `web`.
final class OsFacts {
  const OsFacts(this.platform, this.name, {this.version, this.browser, this.browserVersion});

  final String platform;
  final String name;

  /// What a person reads, or null.
  final String? version;

  /// On the web alone, with its major version.
  final String? browser;
  final String? browserVersion;
}

/// Why a request has no answer.
enum HttpFailure {
  network,
  timeout,

  /// It was answered with a redirect, which nobody follows (FL-031).
  redirect,

  /// A browser says no more: a lost connection, or a redirect that it hides.
  unclear,
}

final class HttpAsk {
  HttpAsk(this.method, this.url, {this.headers = const {}, this.body = const [], this.timeout = const Duration(seconds: 20), this.onProgress});

  final String method;
  final Uri url;
  final Map<String, String> headers;

  /// In parts, so that a picture is not copied into a longer body.
  final List<Uint8List> body;
  final Duration timeout;

  /// 0 to 1, as the connection takes the body. On the web once, with 1 (FL-083).
  final void Function(double)? onProgress;

  /// Set while it is on its way: ends it, and no other.
  void Function()? cancel;

  int get length => body.fold(0, (sum, part) => sum + part.length);
}

final class HttpAnswer {
  HttpAnswer(this.status, {this.headers = const {}, Uint8List? bytes}) : bytes = bytes ?? Uint8List(0), failure = null;
  HttpAnswer.none(HttpFailure this.failure) : status = 0, headers = const {}, bytes = Uint8List(0);

  /// 0 when nobody answered.
  final int status;
  final HttpFailure? failure;

  /// `content-type` and `retry-after` alone.
  final Map<String, String> headers;
  final Uint8List bytes;
}

/// What the page tells of an error (FL-005).
final class PageError {
  const PageError({required this.message, required this.file, required this.line, required this.column, required this.stack});

  final String message;
  final String file;
  final int line;
  final int column;

  /// Empty when the page has none.
  final String stack;
}

/// Of [InletPlatform.openChannel].
typedef PageChannel = ({void Function(String text) tell, void Function() close});

/// The device did not store or remove something.
final class StoreRefusal implements Exception {
  const StoreRefusal({required this.isFull});

  /// For want of room, and not for another reason.
  final bool isFull;
}

/// Values, replaced whole, and rows, added at the end, by key. Each is written whole or not at all, and another run may write
/// at the same moment. What writes throws [StoreRefusal], and nothing else throws.
abstract interface class StoreBackend {
  String? read(String key);
  void write(String key, String text);

  /// [write] where there is nothing yet, for one of all runs alone. False when there was something.
  bool create(String key, String text);

  /// Those that are whole.
  List<String> rows(String key);
  void append(String key, List<String> rows);

  /// Whether this call is the one of all runs that removed it.
  bool remove(String key);
  bool has(String key);

  /// Every key. Cheaper than [sizes], which looks at each.
  Iterable<String> keys();

  /// Every key, with what it takes.
  Map<String, int> sizes();

  /// What [text] takes, in the unit of [most].
  int measure(String text);
  int get most;

  /// Removes what a killed run had half written: that of any moment, or what is too old to be under way.
  void sweep({required bool all});
}

abstract interface class InletPlatform {
  /// Null where the device refuses. [folder] is of one kind of build.
  Future<StoreBackend?> openStore(String folder);

  /// Never throws, and follows no redirect.
  Future<HttpAnswer> send(HttpAsk ask);

  /// The web: a request that outlives the page, up to 60 KiB of them at once. Null when it was not sent, as everywhere else.
  Future<HttpAnswer>? sendAndLeave(HttpAsk ask);

  OsFacts get os;

  /// That of the build; empty on the web.
  String get architecture;
  bool get isUnderTest;
  BuildMode get mode;

  /// FL-011.
  bool get isMainIsolate;

  /// The number of the process; 0 on the web.
  int get process;

  /// The errors that the page itself tells, on the web. Gives what ends it.
  void Function() listenToPage(void Function(PageError) hear);

  /// The web tells by its page what Flutter's binding tells elsewhere, where this gives null. `left` comes as the page closes.
  void Function()? listenToVisibility({required void Function() hidden, required void Function() shown, required void Function() left});

  /// The web: what the tabs of an origin tell one another under [name], in memory alone. [hear] gets what the others told. Null where
  /// there is none.
  PageChannel? openChannel(String name, void Function(String text) hear);

  /// FL-003: whether the application may open connections at all, tried with one to the device itself.
  Future<bool> mayUseNetwork();
}
