// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// JSON as `inlet-sdk` writes it, and what is read from a stranger.
library;

import 'dart:convert';

import 'text.dart';

/// Of objects and lists inside one another. The server takes 64 in what an application passes, and an answer holds such a value
/// some levels down. A bound also ends a list that holds itself.
const _deepest = 80;

/// The text of [value], or null when it nests too deep or holds what JSON has no word for. A whole number has no decimals, and
/// one that is not finite is null, as in JavaScript.
String? writeJson(Object? value) {
  try {
    return jsonEncode(_plain(value, 0));
  } on FormatException {
    return null;
  }
}

Object? _plain(Object? value, int depth) {
  if (depth > _deepest) throw const FormatException('too deep');
  return switch (value) {
    num() when !value.isFinite => null,
    // -0.0 too, which on the web is an int.
    num() when value == 0 => 0,
    null || bool() || int() => value,
    double() when value.abs() < 1e18 && value == value.truncateToDouble() => value.toInt(),
    double() => value,
    String() => sanitizeText(value),
    Map() => {for (final MapEntry(:key, value: inner) in value.entries) sanitizeText('$key'): _plain(inner, depth + 1)},
    Iterable() => [for (final inner in value) _plain(inner, depth + 1)],
    _ => throw const FormatException('no JSON'),
  };
}

/// Null when it is no JSON, or nests too deep.
Object? readJson(String text) {
  try {
    final value = jsonDecode(text) as Object?;
    return _isTooDeep(value, 0) ? null : value;
  } on FormatException {
    return null;
  }
}

/// The same, of an object.
Map<String, Object?>? readObject(String? text) => switch (text == null ? null : readJson(text)) {
  final Map<String, Object?> map => map,
  _ => null,
};

/// The same of bytes. Outside of any class, so that another isolate can run it.
Object? readJsonBytes(List<int> bytes) {
  try {
    return readJson(utf8.decode(bytes));
  } on FormatException {
    return null;
  }
}

bool _isTooDeep(Object? value, int depth) =>
    depth > _deepest ||
    switch (value) {
      Map() => value.values.any((inner) => _isTooDeep(inner, depth + 1)),
      List() => value.any((inner) => _isTooDeep(inner, depth + 1)),
      _ => false,
    };
