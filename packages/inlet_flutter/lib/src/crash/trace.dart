// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// What a stack trace says of where it happened: with names, with addresses in their place, or of a browser (FL-050 to FL-053).
library;

import '../core/context.dart' show sdkName;

/// CR-093.
const external = '<external>';
const _mostFrames = 30;

/// FL-052.
const _mostCoded = 6 * 1024;

/// Longer than any line of Dart or of a browser, and than any trace.
const _longestLine = 1000;
const _longestTrace = 256 * 1024;

typedef Frame = Map<String, Object?>;

/// The frames, the innermost first; and of a coded trace what Dart's decoder needs, `buildId`, `architecture` and `trace`.
typedef Trace = ({List<Frame> frames, Map<String, Object?>? coded});

/// Never inlined, so that it stands in a trace on every platform.
@pragma('vm:never-inline')
@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
StackTrace traceHere() => StackTrace.current;

/// What of a trace is the application's.
final class Home {
  /// [initTrace] is that of the call of `init`. FL-050: the package of its `main`, also where one of the team's calls `init` for it.
  /// Without a `main`, as in what another tool calls back, it is the innermost. On the web, FL-053, the script is the one of that call.
  Home.of(String initTrace, {List<String>? appPackages}) {
    String? innermost;
    for (final line in _lines(initTrace)) {
      final name = _package.firstMatch(line)?[1];
      if (name != null && name != sdkName && name != 'flutter') {
        innermost ??= name;
        if (_main.hasMatch(line)) package = name;
      }
      final web = _webFrame(line);
      if (script.isEmpty && web != null) script = web.file.replaceFirst(_scriptEnd, '');
    }
    package ??= innermost;
    packages = appPackages?.toSet() ?? {?package};
    // Two calls of one function: what both traces begin with is not of who called.
    // Nothing, where WebAssembly's compiler wrote [traceHere] into its callers all the same.
    final start = _commonStart('${traceHere()}', '${traceHere()}');
    if (start != null) ownFrames = start.length + 1;
    if (script.isNotEmpty) _learnThrowers();
  }

  static final _package = RegExp(r'(?:^|\(| )package:([\w.]+)/');
  static final _main = RegExp(r'^#\d+ +main(?:\.<[^(]*)? \(|\d  main$');
  static final _scriptEnd = RegExp(r'\.(?:js|mjs|wasm)$');

  /// The one that holds `main`, or null in a coded trace.
  String? package;
  late final Set<String> packages;

  /// Of the web, without its ending: what its parts and its WebAssembly begin with.
  String script = '';

  /// How many frames of [traceHere] stand before who called the function that asks for it.
  int ownFrames = 0;

  /// Compiled to JavaScript, every error is made by a function of the compiler's, one for a `throw` that is a statement and one for an
  /// expression. It would stand at the top of each.
  final _throwers = <String>{};

  bool holdsScript(String file) => script.isNotEmpty && file.startsWith(script);

  void _learnThrowers() {
    final isAsked = script.isNotEmpty;
    final traces = <String>[];
    void hear(void Function() work) {
      try {
        work();
      } on StateError catch (_, stack) {
        traces.add('$stack');
      }
    }

    // Two of each kind, each in a place of its own.
    hear(() {
      throw StateError('');
    });
    hear(() {
      throw StateError('');
    });
    int? none(int? value) => isAsked ? null : value;
    hear(() => none(1) ?? (throw StateError('')));
    hear(() => none(2) ?? (throw StateError('')));
    if (traces.length < 4) return;
    _throwers
      ..addAll(_commonStart(traces[0], traces[1]) ?? const [])
      ..addAll(_commonStart(traces[2], traces[3]) ?? const []);
  }
}

/// The places that two traces begin with alike; null when they do not part.
List<String>? _commonStart(String one, String other) {
  List<String> placesOf(String trace) => [for (final line in _lines(trace)) ?_placeOf(line)];
  final (ours, theirs) = (placesOf(one), placesOf(other));
  for (var at = 0; at < ours.length && at < theirs.length; at += 1) {
    if (ours[at] != theirs[at]) return ours.sublist(0, at);
  }
  return null;
}

/// Null for a line that is no frame.
String? _placeOf(String line) {
  if (_codedLine.firstMatch(line) case final row?) return row[1];
  // Without the receiver, by which some browsers call one function differently.
  if (_webFrame(line) case (:final function, :final file, :final line, :final col)) return '$file:${line ?? function}:$col';
  return _vmLine.hasMatch(line) || _debugWebLine.hasMatch(line) ? line : null;
}

/// [most] frames of a trace, after the first [skip]. What is no frame is left out, such as the marks of an asynchronous gap.
Trace readTrace(String text, Home home, {int most = _mostFrames, int skip = 0}) {
  if (text.contains(_coded)) return _readCoded(text, most, skip);
  final frames = <Frame>[];
  var left = skip;
  for (final line in _lines(text)) {
    final frame = _plainFrame(line, home) ?? _ofBrowser(line, home);
    if (frame == null) continue;
    if (left > 0) {
      left -= 1;
      continue;
    }
    // Where a capture was asked for is not where it went wrong.
    if (frames.isEmpty && frame['file'] == external && line.contains('package:$sdkName/')) continue;
    if (frames.isEmpty && home._throwers.contains(_placeOf(line))) continue;
    frames.add(frame);
    if (frames.length == most) break;
  }
  return (frames: frames, coded: null);
}

Iterable<String> _lines(String text) sync* {
  for (var from = 0; from < text.length && from < _longestTrace;) {
    var end = text.indexOf('\n', from);
    if (end < 0) end = text.length;
    if (end - from <= _longestLine) yield text.substring(from, end).trimRight();
    from = end + 1;
  }
}

// --- With names ---

/// `#1      Shop.pay.<anonymous closure> (package:shop/shop.dart:12:5)`
final _vmLine = RegExp(r'^#\d+ +(.+) \(([^()]+?)(?::(\d{1,9}))?(?::(\d{1,9}))?\)$');

/// `package:shop/shop.dart 12:5  pay`, as a debug build has it in a browser.
final _debugWebLine = RegExp(r'^((?:package:|dart:|org-dartlang-sdk:|dart-sdk/|lib/|packages/)\S*) (?:(\d{1,9}):(\d{1,9}) )? *(\S.*)$');

Frame? _plainFrame(String line, Home home) {
  final vm = _vmLine.firstMatch(line);
  if (vm != null) return _named(vm[1], vm[2], vm[3], vm[4], home);
  final web = _debugWebLine.firstMatch(line);
  return web == null ? null : _named(web[4], web[1]?.replaceFirst(RegExp('^packages/'), 'package:'), web[2], web[3], home);
}

Frame _named(String? function, String? file, String? line, String? col, Home home) {
  final isInApp = file != null && file.startsWith('package:') && home.packages.contains(file.substring(8).split('/').first);
  return {
    'function': ?function, 'file': isInApp ? file : external, 'line': ?_number(line), 'col': ?_number(col), 'inApp': isInApp,
  };
}

int? _number(String? digits) => digits == null ? null : int.tryParse(digits);

// --- Of a browser ---

typedef _WebFrame = ({String? function, String file, int? line, int? col});

/// `    at Object.aB (https://shop.example/main.dart.js:12:5)`, or without a name. The message of an error stands before its trace in
/// some browsers: only what has an address and a place is a frame.
final _v8Line = RegExp(r'^\s+at (?:async )?(?:(\S.*?) \()?([a-z-]{2,30}://[^()\s]+?)(?::(\d{1,9}):(\d{1,9}))?\)?$');

/// `aB@https://shop.example/main.dart.js:12:5`
final _geckoLine = RegExp(r'^([^@\s]*(?: handler[^@\s]*)?)@([a-z-]{2,30}://[^\s@]+?|\[wasm code\])(?::(\d{1,9}):(\d{1,9}))?$');
final _wasm = RegExp(r'wasm-function\[(\d{1,9})\](?::(0x[0-9a-f]{1,12}))?');
final _address = RegExp(r':?wasm-function\[.*$|[?#].*$');

_WebFrame? _webFrame(String line) {
  final v8 = _v8Line.firstMatch(line);
  final found = v8 ?? _geckoLine.firstMatch(line);
  final address = found?[2];
  if (found == null || address == null) return null;
  final file = address.replaceFirst(_address, '').split('/').last;
  final place = _wasm.firstMatch(line);
  // Safari has no file for WebAssembly.
  if (place != null) return (function: 'wasm-function[${place[1]}]${place[2] == null ? '' : ':${place[2]}'}', file: file.endsWith('.wasm') ? file : '', line: null, col: null);
  if (found[3] == null) return null;
  // Firefox says what an asynchronous call began with: `setTimeout handler*aB`.
  final function = found[1]?.split('*').last;
  return (function: function == null || function.isEmpty ? null : function, file: file, line: _number(found[3]), col: _number(found[4]));
}

Frame? _ofBrowser(String line, Home home) {
  final found = _webFrame(line);
  if (found == null) return null;
  // One of WebAssembly without a file is of the one there is.
  final isInApp = home.holdsScript(found.file) || (found.file.isEmpty && home.script.isNotEmpty);
  return {
    'function': ?found.function, 'file': isInApp ? (found.file.isEmpty ? '${home.script}.wasm' : found.file) : external,
    'line': ?found.line, 'col': ?found.col, 'inApp': isInApp,
  };
}

// --- With addresses ---

const _coded = '*** *** ***';
final _system = RegExp(r'^os: \w{1,20} arch: (\w{1,20}) comp: \w{1,5} sim: \w{1,5}$');
final _buildId = RegExp(r"^build_id: '([0-9a-fA-F]{8,64})'$");
final _codedLine = RegExp(r'^\s*#\d{2,5} abs [0-9a-f]{1,16} virt ([0-9a-f]{1,16}) (_kDart\w{1,40})\+0x([0-9a-f]{1,16})$');

/// FL-051, FL-052: relative to the start of the application's own library. Neither a process, a thread nor an address of the memory.
Trace _readCoded(String text, int most, int skip) {
  final frames = <Frame>[];
  final rows = <String>[];
  var system = '', architecture = '', buildId = '', isolate = '0', vm = '0';
  var bytes = 0, number = 0, left = skip;
  for (final line in _lines(text)) {
    final row = _codedLine.firstMatch(line);
    if (row == null) {
      final arch = _system.firstMatch(line)?[1];
      if (arch != null) (system, architecture) = (line, arch);
      buildId = _buildId.firstMatch(line)?[1] ?? buildId;
      if (line == '<asynchronous suspension>' && rows.isNotEmpty) {
        rows.add(line);
        bytes += line.length + 2;
      }
      continue;
    }
    if (left > 0) {
      left -= 1;
      continue;
    }
    final virtual = (row[1] ?? '').padLeft(16, '0');
    final (section, offset) = (row[2] ?? '', row[3] ?? '');
    final start = (BigInt.parse(virtual, radix: 16) - BigInt.parse(offset, radix: 16)).toRadixString(16);
    // What is of the virtual machine itself is no code of the application.
    final isApp = !section.startsWith('_kDartVm');
    if (isApp && isolate == '0') isolate = start;
    if (!isApp && vm == '0') vm = start;
    if (isApp && frames.length < most) frames.add({'function': '+0x$offset', 'inApp': true});
    // The place alone is asked for, at every error that repeats.
    if (most < _mostFrames && frames.length == most) break;
    final whole = '    #${'${number++}'.padLeft(2, '0')} abs $virtual virt $virtual $section+0x$offset';
    bytes += whole.length + 2;
    // With the lines that are written before them.
    if (bytes > _mostCoded - 400) break;
    rows.add(whole);
  }
  return (
    frames: frames,
    coded: rows.isEmpty
        ? null
        : {
            'buildId': ?(buildId.isEmpty ? null : buildId),
            'architecture': ?(architecture.isEmpty ? null : architecture),
            'trace': [
              '*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
              if (system.isNotEmpty) system,
              if (buildId.isNotEmpty) "build_id: '$buildId'",
              'isolate_dso_base: 0, vm_dso_base: 0',
              'isolate_instructions: $isolate, vm_instructions: $vm',
              ...rows,
            ].join('\n'),
          },
  );
}

/// A coded trace that is [bytes] shorter, or null when not one of its frames would be left. A line is ASCII, and its end takes two in
/// JSON.
String? shortenTrace(String trace, int bytes) {
  final lines = trace.split('\n');
  var left = bytes;
  while (left > 0 && lines.isNotEmpty) {
    left -= lines.removeLast().length + 2;
  }
  return lines.any((line) => line.contains(' virt ')) ? lines.join('\n') : null;
}
