// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// Android, iOS, macOS, Windows and Linux.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:ffi';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' show RootIsolateToken;

import 'package:flutter/foundation.dart' show kDebugMode, kProfileMode, visibleForTesting;
import 'package:path_provider/path_provider.dart';

import 'context.dart';
import 'lifecycle.dart' show hasTestBinding;
import 'platform.dart';

InletPlatform platformHere() => IoPlatform();

/// What `dart:io` calls an error, for a build whose names were replaced (FL-043); null when it is none of its own.
String? ioErrorName(Object error) => switch (error) {
  PathNotFoundException() => 'PathNotFoundException',
  PathAccessException() => 'PathAccessException',
  PathExistsException() => 'PathExistsException',
  FileSystemException() => 'FileSystemException',
  SocketException() => 'SocketException',
  HandshakeException() => 'HandshakeException',
  CertificateException() => 'CertificateException',
  TlsException() => 'TlsException',
  WebSocketException() => 'WebSocketException',
  RedirectException() => 'RedirectException',
  HttpException() => 'HttpException',
  ProcessException() => 'ProcessException',
  StdinException() => 'StdinException',
  SignalException() => 'SignalException',
  OSError() => 'OSError',
  _ => null,
};

final class IoPlatform implements InletPlatform {
  HttpClient? _client;
  HttpOverrides? _madeUnder;

  @override
  Future<StoreBackend?> openStore(String folder) async {
    try {
      final support = await getApplicationSupportDirectory();
      // FL-026: the one that Android never copies to another device, beside the one that is given.
      final base = Platform.isAndroid ? '${support.parent.path}/no_backup' : support.path;
      return FileBackend('$base/$folder');
    } on Object {
      return null;
    }
  }

  @override
  Future<HttpAnswer> send(HttpAsk ask) async {
    try {
      return await _Exchange(_clientOfNow(), ask).answer;
    } on Object {
      // An application's own HttpOverrides failed. Never by another client than the one it asks for.
      return HttpAnswer.none(HttpFailure.network);
    }
  }

  /// An application may set its own HttpOverrides at any time (FL-030).
  HttpClient _clientOfNow() {
    final overrides = HttpOverrides.current;
    final before = _client;
    if (before != null && identical(overrides, _madeUnder)) return before;
    final made = HttpClient()..idleTimeout = const Duration(seconds: 10);
    _client = made;
    _madeUnder = overrides;
    before?.close();
    return made;
  }

  @override
  Future<HttpAnswer>? sendAndLeave(HttpAsk ask) => null;

  @override
  late final OsFacts os = _os();

  @override
  String get architecture => Abi.current().toString().split('_').last;

  @override
  bool get isUnderTest => (Platform.environment['FLUTTER_TEST'] ?? 'false') != 'false' || hasTestBinding();

  @override
  BuildMode get mode => kDebugMode ? BuildMode.debug : kProfileMode ? BuildMode.profile : BuildMode.release;

  @override
  bool get isMainIsolate => RootIsolateToken.instance != null;

  @override
  int get process => pid;

  @override
  void Function() listenToPage(void Function(PageError) hear) => () {};

  @override
  void Function()? listenToVisibility({required void Function() hidden, required void Function() shown, required void Function() left}) => null;

  @override
  PageChannel? openChannel(String name, void Function(String text) hear) => null;

  @override
  Future<bool> mayUseNetwork() async {
    if (!Platform.isAndroid && !Platform.isMacOS) return true;
    try {
      // Nothing listens there: who may use the network is refused by the device, who may not by the system.
      (await Socket.connect(InternetAddress.loopbackIPv4, 9, timeout: const Duration(seconds: 2))).destroy();
      return true;
    } on SocketException catch (error) {
      return !isForbidden(error.osError?.errorCode);
    } on Object {
      return true;
    }
  }

  /// EPERM and EACCES.
  @visibleForTesting
  static bool isForbidden(int? code) => code == 1 || code == 13;
}

/// One request, until its answer or the end of its time, whichever is first.
final class _Exchange {
  _Exchange(HttpClient client, this._ask) {
    _limit = Timer(_ask.timeout, () => _end(HttpAnswer.none(HttpFailure.timeout)));
    _ask.cancel = () => _end(HttpAnswer.none(HttpFailure.network));
    unawaited(_run(client));
  }

  /// No answer of Inlet is longer; the largest is an image of a conversation.
  static const _longest = 32 * 1024 * 1024;
  static const _piece = 32 * 1024;

  final HttpAsk _ask;
  final _answer = Completer<HttpAnswer>();
  late final Timer _limit;
  HttpClientRequest? _request;
  StreamSubscription<List<int>>? _reading;

  Future<HttpAnswer> get answer => _answer.future;

  void _end(HttpAnswer answer) {
    if (_answer.isCompleted) return;
    _limit.cancel();
    _ask.cancel = null;
    _answer.complete(answer);
    if (answer.failure == null) return;
    _request?.abort();
    // Once an answer has begun, this is what closes the connection.
    unawaited(_reading?.cancel().then<void>((_) {}, onError: (Object _) {}));
  }

  Future<void> _run(HttpClient client) async {
    try {
      final request = _request = await client.openUrl(_ask.method, _ask.url);
      // Whoever aborts it, or loses the connection, is told by what is awaited below: this one would be an error of nobody.
      unawaited(request.done.then<void>((_) {}, onError: (Object _) {}));
      if (_answer.isCompleted) return request.abort();
      request
        ..followRedirects = false
        ..headers.set(HttpHeaders.userAgentHeader, '$sdkName/$sdkVersion');
      _ask.headers.forEach(request.headers.set);
      if (_ask.length > 0) {
        request.contentLength = _ask.length;
        await request.addStream(_pieces());
      }
      final response = await request.close();
      final bytes = BytesBuilder(copy: false);
      final whole = Completer<void>();
      final reading = _reading = response.listen((chunk) {
        bytes.add(chunk);
        if (bytes.length > _longest) _end(HttpAnswer.none(HttpFailure.network));
      }, onError: (Object _) => _end(HttpAnswer.none(HttpFailure.network)), onDone: whole.complete);
      if (_answer.isCompleted) return await reading.cancel();
      if (response.statusCode >= 300 && response.statusCode < 400) return _end(HttpAnswer.none(HttpFailure.redirect));
      await whole.future;
      _end(HttpAnswer(
        response.statusCode,
        headers: {
          for (final name in const ['content-type', 'retry-after'])
            // More than one is as good as none.
            if (response.headers[name] case [final value]) name: value,
        },
        bytes: bytes.takeBytes(),
      ));
    } on Object {
      _end(HttpAnswer.none(HttpFailure.network));
    }
  }

  /// The next piece is asked for once the connection has taken the one before.
  Stream<List<int>> _pieces() async* {
    var sent = 0;
    for (final part in _ask.body) {
      for (var at = 0; at < part.length; at += _piece) {
        if (_answer.isCompleted) return;
        final piece = Uint8List.sublistView(part, at, at + _piece < part.length ? at + _piece : part.length);
        yield piece;
        sent += piece.length;
        _ask.onProgress?.call(sent / _ask.length);
      }
    }
  }
}

/// A file for each value, `<key>.json`, and one for each key of rows, `<key>.jsonl`. A value is written beside the one it
/// replaces and renamed over it (FL-032), so that a run killed at any moment leaves one of the two whole.
final class FileBackend implements StoreBackend {
  FileBackend(this._folder) {
    _makeFolder();
  }

  static const _value = '.json';
  static const _rows = '.jsonl';
  static const _part = '.part';

  final String _folder;

  /// Two runs never write the same half.
  late final _mine = '${identityHashCode(this).toRadixString(16)}-$pid$_part';

  /// Rows that this run knows to end with a whole line.
  final _whole = <String>{};

  File _file(String key, String end) => File('$_folder/$key$end');

  @override
  int get most => 5 * 1024 * 1024;

  @override
  int measure(String text) => utf8.encode(text).length;

  void _makeFolder() {
    final folder = Directory(_folder);
    if (folder.existsSync()) return;
    folder.createSync(recursive: true);
    // FL-086: before anything is in it. On a phone the system keeps applications apart, and Windows its people.
    if (Platform.isMacOS || Platform.isLinux) _makePrivate(_folder);
  }

  T _orRefuse<T>(T Function() write) {
    try {
      return write();
    } on PathNotFoundException {
      // Somebody emptied the application's folder.
      try {
        _makeFolder();
        return write();
      } on FileSystemException catch (error) {
        throw StoreRefusal(isFull: _isFull(error));
      }
    } on FileSystemException catch (error) {
      throw StoreRefusal(isFull: _isFull(error));
    }
  }

  /// ENOSPC and EDQUOT, and what Windows calls them.
  static bool _isFull(FileSystemException error) {
    final code = error.osError?.errorCode;
    return Platform.isWindows ? const {39, 112, 1295}.contains(code) : code == 28 || code == (Platform.isMacOS || Platform.isIOS ? 69 : 122);
  }

  @override
  String? read(String key) {
    try {
      return utf8.decode(_bytes(key, _value));
    } on Object {
      return null;
    }
  }

  Uint8List _bytes(String key, String end) {
    final file = _file(key, end);
    // Nothing of ours is longer.
    if (file.lengthSync() > most + 1024 * 1024) return Uint8List(0);
    return file.readAsBytesSync();
  }

  @override
  void write(String key, String text) => _orRefuse(() {
    final part = File('$_folder/$key.$_mine');
    try {
      part.writeAsStringSync(text);
      part.renameSync(_file(key, _value).path);
    } on FileSystemException {
      _drop(part);
      rethrow;
    }
  });

  static void _drop(File file) {
    try {
      file.deleteSync();
    } on FileSystemException {
      // It never was, or the next `sweep` takes it.
    }
  }

  @override
  bool create(String key, String text) => _orRefuse(() {
    final file = _file(key, _value);
    try {
      file.createSync(exclusive: true);
    } on PathExistsException {
      return false;
    }
    try {
      file.writeAsStringSync(text);
    } on FileSystemException {
      _drop(file);
      rethrow;
    }
    return true;
  });

  @override
  List<String> rows(String key) {
    final Uint8List bytes;
    try {
      bytes = _bytes(key, _rows);
    } on FileSystemException {
      return const [];
    }
    final lines = <String>[];
    var begin = 0;
    for (var at = 0; at < bytes.length; at += 1) {
      if (bytes[at] != 10) continue;
      try {
        if (at > begin) lines.add(utf8.decode(Uint8List.sublistView(bytes, begin, at)));
      } on FormatException {
        // Not whole.
      }
      begin = at + 1;
    }
    return lines;
  }

  @override
  void append(String key, List<String> rows) => _orRefuse(() {
    final file = _file(key, _rows).openSync(mode: FileMode.append);
    try {
      final before = file.lengthSync();
      try {
        final begins = _whole.contains(key) || before == 0 || _endsWhole(key) ? '' : '\n';
        file.writeStringSync('$begins${rows.join('\n')}\n');
        _whole.add(key);
      } on FileSystemException {
        _whole.remove(key);
        // The part that was taken goes again, or some rows would be there twice.
        file.truncateSync(before);
        rethrow;
      }
    } finally {
      file.closeSync();
    }
  });

  bool _endsWhole(String key) {
    final file = _file(key, _rows).openSync();
    try {
      file.setPositionSync(file.lengthSync() - 1);
      return file.readByteSync() == 10;
    } finally {
      file.closeSync();
    }
  }

  @override
  bool remove(String key) {
    _whole.remove(key);
    var isOurs = false;
    for (final end in const [_value, _rows]) {
      final file = _file(key, end);
      try {
        file.deleteSync();
        isOurs = true;
      } on PathNotFoundException {
        // Nothing was there, or another run was first.
      } on FileSystemException {
        if (file.existsSync()) throw const StoreRefusal(isFull: false);
      }
    }
    return isOurs;
  }

  @override
  bool has(String key) => _file(key, _value).existsSync() || _file(key, _rows).existsSync();

  Iterable<File> _files() {
    try {
      return Directory(_folder).listSync(followLinks: false).whereType<File>();
    } on FileSystemException {
      return const [];
    }
  }

  @override
  Set<String> keys() => {
    for (final file in _files()) ?_keyOf(file.path),
  };

  String? _keyOf(String path) {
    final begin = _folder.length + 1;
    for (final end in const [_value, _rows]) {
      if (path.endsWith(end) && path.length > begin + end.length) return path.substring(begin, path.length - end.length);
    }
    return null;
  }

  @override
  Map<String, int> sizes() {
    final found = <String, int>{};
    for (final file in _files()) {
      final key = _keyOf(file.path);
      if (key == null) continue;
      try {
        found[key] = (found[key] ?? 0) + file.lengthSync();
      } on FileSystemException {
        // Another run removed it.
      }
    }
    return found;
  }

  @override
  void sweep({required bool all}) {
    for (final file in _files().where((file) => file.path.endsWith(_part))) {
      try {
        if (all || DateTime.now().difference(file.lastModifiedSync()).inMinutes.abs() >= 1) file.deleteSync();
      } on FileSystemException {
        // At the next start.
      }
    }
  }
}

// --- The C library, for the two things that Dart does not do ---

typedef _Text = Pointer<Uint8>;

T? _withText<T>(DynamicLibrary library, String text, int room, T? Function(_Text text, _Text room) body) {
  final malloc = library.lookupFunction<_Text Function(Size), _Text Function(int)>('malloc');
  final free = library.lookupFunction<Void Function(_Text), void Function(_Text)>('free');
  final bytes = utf8.encode(text);
  final given = malloc(bytes.length + 1 + room);
  if (given == nullptr) return null;
  try {
    given.asTypedList(bytes.length + 1 + room)
      ..fillRange(0, bytes.length + 1 + room, 0)
      ..setAll(0, bytes);
    return body(given, given + (bytes.length + 1));
  } finally {
    free(given);
  }
}

void _makePrivate(String path) {
  try {
    final library = DynamicLibrary.process();
    final chmod = library.lookupFunction<Int Function(_Text, UnsignedInt), int Function(_Text, int)>('chmod');
    _withText(library, path, 0, (text, _) => chmod(text, 0x1C0 /* 0700 */));
  } on Object {
    // As the system made it.
  }
}

/// 9.3: the release that a person reads, and never Dart's text, which holds the build.
String? _androidRelease() {
  try {
    final library = DynamicLibrary.open('libc.so');
    final get = library.lookupFunction<Int Function(_Text, _Text), int Function(_Text, _Text)>('__system_property_get');
    const room = 92; // PROP_VALUE_MAX
    return _withText(library, 'ro.build.version.release', room, (name, value) {
      final length = get(name, value);
      return length > 0 && length < room ? utf8.decode(value.asTypedList(length), allowMalformed: true) : null;
    });
  } on Object {
    return null;
  }
}

String? _linuxVersion() {
  try {
    for (final line in File('/etc/os-release').readAsLinesSync()) {
      if (line.startsWith('VERSION_ID=')) return line.substring(11).replaceAll('"', '');
    }
  } on Object {
    // Without one.
  }
  return null;
}

OsFacts _os() {
  final platform = Platform.operatingSystem;
  final (name, text) = switch (platform) {
    'android' => ('Android', _androidRelease()),
    'ios' => ('iOS', Platform.operatingSystemVersion),
    'macos' => ('macOS', Platform.operatingSystemVersion),
    'windows' => ('Windows', Platform.operatingSystemVersion),
    'linux' => ('Linux', _linuxVersion()),
    _ => ('other', null),
  };
  return OsFacts(platform, name, version: versionOf(platform, text));
}
