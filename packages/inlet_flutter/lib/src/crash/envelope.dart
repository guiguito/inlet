// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// The crash envelope (Crash Reports 9.1), held to the bounds of the server, and what an error is called and says.
library;

import 'dart:async' show AsyncError, TimeoutException;
import 'dart:convert';

import 'package:flutter/foundation.dart' show FlutterError;
import 'package:flutter/services.dart' show MissingPluginException, PlatformException;
import 'package:flutter/widgets.dart' show NetworkImageLoadException, TickerCanceled;

import '../core/json.dart';
import '../core/platform.dart' show ioErrorName;
import '../core/text.dart';
import 'trace.dart';

const _mostBytes = 64 * 1024;
const _mostContextBytes = 16 * 1024;
const _longestMessage = 200;
const _mostFrames = 30;
const mostTags = 20;
const _mostParts = 8;

/// Of objects and lists inside one another, the envelope being the first (CR-011).
const _deepest = 64;

/// Of a message, before its redaction: some rules take a time that grows with the square of it.
const _longestWords = 1000;

const _platforms = {'node', 'browser', 'electron', 'other'};

/// CR-012.
const _needs = {
  'exception': 'exception', 'unhandled-rejection': 'exception', 'render-error': 'exception', 'message': 'exception',
  'native': 'native', 'renderer-gone': 'exit', 'child-exit': 'exit', 'unclean-exit': 'exit',
};

/// The blocks of short texts and numbers, with the longest of each text; 0 is a number, -1 one that is not below zero.
const _blocks = {
  'sdk': {'name': 64, 'version': 32}, 'release': {'version': 64, 'build': 64, 'channel': 32}, 'os': {'name': 32, 'version': 64, 'arch': 16},
  'runtime': {'name': 32, 'version': 32}, 'user': {'id': 128}, 'native': {'process': 32, 'fault': 32, 'module': 128, 'dumpBytes': -1},
  'exit': {'code': 0, 'signal': 16, 'reason': 64, 'name': 64, 'lastUptimeMs': -1},
};
const _frame = {'function': 128, 'file': 128, 'line': -1, 'col': -1};

final _kind = RegExp(r'^[a-z0-9]+(?:-[a-z0-9]+)*$');
/// As the server reads one: a day that there is, and with its seconds.
final _time = RegExp(
  r'^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8])))'
  r'T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$',
);

/// A copy with the fields the server knows, each of its kind and cut to its length (CR-096), and why the server would refuse it, or
/// null. What an application or its hook gives and a file holds may be anything.
({Map<String, Object?> envelope, String? problem}) fitEnvelope(Map<String, Object?> given) {
  final context = given['context'];
  final kept = context is Map ? readObject(writeJson(context)) : null;
  final fitted = <String, Object?>{
    'eventId': ?normalizeUuid(given['eventId']),
    'timestamp': ?_matching(given['timestamp'], _time),
    'platform': ?(_platforms.contains(given['platform']) ? given['platform'] : null),
    'kind': ?_kindOf(given['kind']),
    for (final MapEntry(key: name, value: bounds) in _blocks.entries)
      if (given[name] case final Map<Object?, Object?> block)
        if (_fitBlock(block, bounds) case final fits when fits.isNotEmpty) name: fits,
    if (given['exception'] case final Map<Object?, Object?> exception) 'exception': _fitException(exception),
    for (final name in const ['installationId', 'sessionId']) name: ?normalizeUuid(given[name]),
    if (given['tags'] case final Map<Object?, Object?> tags)
      if (fitTags(tags) case final fits when fits.isNotEmpty) 'tags': fits,
    'context': ?kept,
    if (given['fingerprint'] case final List<Object?> parts)
      if ([for (final part in parts) truncateText(sanitizeText('$part'), 128)].where((part) => part.isNotEmpty).take(_mostParts).toList() case final fits when fits.isNotEmpty)
        'fingerprint': fits,
  };
  _shorten(fitted);
  return (envelope: fitted, problem: context is Map && kept == null ? 'context is no JSON, or nests too deep' : _problem(fitted));
}

Map<String, String> fitTags(Map<Object?, Object?> given) {
  final tags = <String, String>{};
  for (final MapEntry(:key, :value) in given.entries) {
    final name = truncateText(sanitizeText('$key'), 64);
    if (name.isNotEmpty && (tags.length < mostTags || tags.containsKey(name))) tags[name] = truncateText(sanitizeText('$value'), 256);
  }
  return tags;
}

String? _matching(Object? value, RegExp pattern) => value is String && pattern.hasMatch(value) ? value : null;

String? _kindOf(Object? value) => value is String && value.length <= 32 ? _matching(value, _kind) : null;

Map<String, Object?> _fitException(Map<Object?, Object?> given) => {
  'type': _text(given['type'], 128) ?? '',
  'message': _text(given['message'], _longestMessage) ?? '',
  'handled': given['handled'] != false,
  'frames': [
    if (given['frames'] case final List<Object?> frames)
      for (final frame in frames.whereType<Map<Object?, Object?>>().take(_mostFrames)) {..._fitBlock(frame, _frame), 'inApp': frame['inApp'] == true},
  ],
};

String? _text(Object? value, int most) => value is String ? truncateText(sanitizeText(value), most) : null;

Map<String, Object?> _fitBlock(Map<Object?, Object?> given, Map<String, int> bounds) => {
  for (final MapEntry(key: name, value: most) in bounds.entries)
    name: ?switch (given[name]) {
      final String text when most > 0 && text.isNotEmpty => _text(text, most),
      final num number when most <= 0 && number.isFinite && number.abs() <= 9007199254740991 => most < 0 && number < 0 ? 0 : number.toInt(),
      _ => null,
    },
};

int _bytesOf(Object? value) => utf8.encode(writeJson(value) ?? '').length;

String? _problem(Map<String, Object?> envelope) {
  for (final name in const ['eventId', 'timestamp', 'kind', 'sdk', 'release']) {
    if (envelope[name] == null) return '$name is missing, or is not what it should be';
  }
  if (envelope['release'] case final Map<String, Object?> release when release['version'] == null) return 'the release has no version';
  final kind = envelope['kind'];
  final needed = _needs[kind];
  if (needed != null && envelope[needed] == null) return 'kind $kind needs a block $needed';
  if (envelope['native'] case final Map<String, Object?> native when ['process', 'fault', 'module'].any((name) => native[name] == null)) {
    return 'a native block needs process, fault and module';
  }
  for (final name in const ['sdk', 'os', 'runtime']) {
    if (envelope[name] case final Map<String, Object?> block when block['name'] == null) return '$name has no name';
  }
  final context = envelope['context'];
  if (context != null) {
    if (_isDeeper(context, _deepest - 1)) return 'context nests deeper than ${_deepest - 1} levels';
    if (_bytesOf(context) > _mostContextBytes) return 'context exceeds 16 KiB';
  }
  // Without these it cannot be as long.
  return (context != null || envelope['tags'] != null) && _bytesOf(envelope) > _mostBytes ? 'the envelope exceeds 64 KiB' : null;
}

bool _isDeeper(Object? value, int levels) => switch (value) {
  Map() => levels == 0 || value.values.any((inner) => _isDeeper(inner, levels - 1)),
  List() => levels == 0 || value.any((inner) => _isDeeper(inner, levels - 1)),
  _ => false,
};

/// FL-052: the coded trace gives way to what the application itself has in the context.
void _shorten(Map<String, Object?> envelope) {
  final context = envelope['context'];
  if (context is! Map<String, Object?>) return;
  final ours = context['flutter'];
  if (ours is! Map<String, Object?>) return;
  final trace = ours['trace'];
  if (trace is! String || !trace.startsWith('***')) return;
  final over = _bytesOf(context) - _mostContextBytes;
  if (over <= 0) return;
  final shorter = shortenTrace(trace, over);
  if (shorter != null) {
    ours['trace'] = shorter;
  } else {
    context.remove('flutter');
    if (context.isEmpty) envelope.remove('context');
  }
}

/// CR-119: whether the run or its session ended with this.
bool isCrash(Map<String, Object?> envelope) => switch (envelope) {
  {'kind': 'exception', 'exception': {'handled': false}} => true,
  {'kind': 'unhandled-rejection' || 'native' || 'unclean-exit' || 'renderer-gone'} => true,
  _ => false,
};

// --- What an error is called, and says (FL-043) ---

/// The more particular first. What is private in Dart is known by its text.
final _known = <(bool Function(Object), String)>[
  ((error) => error is FlutterError, 'FlutterError'),
  ((error) => error is IndexError, 'IndexError'),
  ((error) => error is RangeError, 'RangeError'),
  ((error) => error is ArgumentError, 'ArgumentError'),
  ((error) => error is UnimplementedError, 'UnimplementedError'),
  ((error) => error is UnsupportedError, 'UnsupportedError'),
  ((error) => error is StateError, 'StateError'),
  ((error) => error is NoSuchMethodError, 'NoSuchMethodError'),
  ((error) => error is AssertionError, 'AssertionError'),
  ((error) => error is TypeError, 'TypeError'),
  ((error) => error is ConcurrentModificationError, 'ConcurrentModificationError'),
  ((error) => error is StackOverflowError, 'StackOverflowError'),
  ((error) => error is OutOfMemoryError, 'OutOfMemoryError'),
  ((error) => error is JsonCyclicError, 'JsonCyclicError'),
  ((error) => error is JsonUnsupportedObjectError, 'JsonUnsupportedObjectError'),
  ((error) => error is AsyncError, 'AsyncError'),
  ((error) => error is FormatException, 'FormatException'),
  ((error) => error is TimeoutException, 'TimeoutException'),
  ((error) => error is PlatformException, 'PlatformException'),
  ((error) => error is MissingPluginException, 'MissingPluginException'),
  ((error) => error is NetworkImageLoadException, 'NetworkImageLoadException'),
  ((error) => error is TickerCanceled, 'TickerCanceled'),
  ((error) => error is String, 'String'),
];
final _byText = RegExp(r'^(?:(Late)Initialization(Error)|(IntegerDivisionByZeroException|ImageCodecException))\b');

/// Of an error of JavaScript, which has no class of Dart.
final _ofJavaScript = RegExp(r'^((?:Type|Syntax|Reference|Range|URI|Eval|Internal)Error|(?:Abort|NotAllowed|NotFound|NotSupported|Security|Network|Timeout|QuotaExceeded|Invalid\w{1,20})Error): ');
final _generic = RegExp('<.*');

typedef Told = ({String type, String words});

/// What [error] is and says, before its redaction.
Told tellOf(Object error, {required bool areNamesReplaced}) {
  final text = _textOf(error);
  if (error is! Error && error is! Exception && error is! String) {
    final own = _ofJavaScript.firstMatch(text)?[1];
    if (own != null) return (type: own, words: text);
  }
  // As the engine of Flutter 3.41 throws what later ones give an Exception for.
  if (error is String && text.startsWith('Exception: ')) return (type: 'Exception', words: _wordsOf(text, 'Exception'));
  final private = _byText.firstMatch(text);
  var type = '';
  if (private != null) type = private[3] ?? '${private[1]}${private[2]}';
  if (type.isEmpty) {
    final name = '${error.runtimeType}';
    if (!areNamesReplaced && !name.startsWith('_') && !name.startsWith('Js')) type = name.replaceFirst(_generic, '');
  }
  if (type.isEmpty) type = ioErrorName(error) ?? _known.where((one) => one.$1(error)).firstOrNull?.$2 ?? '';
  if (type.isEmpty) type = areNamesReplaced ? (error is Error ? 'Error' : 'Exception') : '${error.runtimeType}'.replaceFirst(_generic, '').replaceFirst(RegExp('^_+'), '');
  return (type: type, words: _wordsOf(text, type));
}

String _textOf(Object error) {
  try {
    // In a debug build it draws a page of text, whose first part is the message.
    if (error is FlutterError) return error.diagnostics.firstOrNull?.toDescription() ?? '';
    return '$error';
  } on Object {
    return '';
  }
}

/// Without the name that stands before it, and whole words of the first thousand characters: half of an address would no longer look
/// like one.
String _wordsOf(String text, String type) {
  var words = text == type && type != 'IntegerDivisionByZeroException' || text.startsWith("Instance of '") ? '' : text;
  if (words.startsWith('$type: ')) words = words.substring(type.length + 2);
  if (words.length <= _longestWords) return words;
  final space = words.lastIndexOf(RegExp(r'\s'), _longestWords);
  return truncateText(words, space > 0 ? space : _longestWords);
}

/// Cut the same way, for a text that an application gives.
String cutWords(String text) => _wordsOf(text, 'Message');
