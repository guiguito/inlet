// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// Text and identifiers, by the rules of `@inlet/shared` (FL-100). The examples `text` and `halves` hold them to it.
library;

import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';

final _uuid = RegExp(r'^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$');
final _broken = RegExp('[\u0000\uD800-\uDFFF]');
final _half = RegExp('[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]');
// What JavaScript trims. Dart's own `trim` takes U+0085 as well.
final _spacesBefore = RegExp(r'^\s+');
final _random = Random.secure();

/// CR-011: without U+0000, and with U+FFFD for half of a surrogate pair.
String sanitizeText(String text) => _broken.hasMatch(text) ? text.replaceAll('\u0000', '').replaceAll(_half, '\uFFFD') : text;

/// At most [most] UTF-16 units, and no character cut in two (CR-011).
String truncateText(String text, int most) {
  if (text.length <= most) return text;
  if (most <= 0) return '';
  final isCut = text.codeUnitAt(most - 1) & 0xFC00 == 0xD800;
  return text.substring(0, isCut ? most - 1 : most);
}

String trimText(String text) {
  final begun = text.replaceFirst(_spacesBefore, '');
  // Not with a pattern, which would try at every space of a long text.
  var end = begun.length;
  while (end > 0 && _spacesBefore.hasMatch(begun[end - 1])) {
    end -= 1;
  }
  return begun.substring(0, end);
}

/// Lower case with dashes, or null when it is none. Takes what a stranger wrote, of any type.
String? normalizeUuid(Object? value) {
  if (value is! String || value.length > 36) return null;
  final lower = value.toLowerCase();
  return _uuid.hasMatch(lower) ? _dashed(lower.replaceAll('-', '')) : null;
}

/// Random alone: the installation, which says nothing of when it was made.
String uuidV4() => _dashed(_hex(6) + _afterTime(0x40));

/// Ordered by time (RFC 9562): the session, the run, an event.
String uuidV7(int now) => _dashed(max(now, 0).toRadixString(16).padLeft(12, '0') + _afterTime(0x70));

String _afterTime(int version) =>
    _byte(_random.nextInt(16) | version) + _hex(1) + _byte(_random.nextInt(64) | 0x80) + _hex(7);

String _hex(int bytes) => [for (var i = 0; i < bytes; i += 1) _byte(_random.nextInt(256))].join();

String _byte(int value) => value.toRadixString(16).padLeft(2, '0');

String _dashed(String hex) =>
    '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';

String sha256Hex(String text) => sha256.convert(utf8.encode(text)).toString();

const _placeholders = {'', 'null', 'undefined', 'none', 'nil', 'anonymous', 'guest', 'unknown', '0', '-1'};

/// AN-016: what an application passes where nobody is signed in.
bool isPlaceholderUserId(String id) {
  // JavaScript makes two letters of that capital, and Dart one.
  final text = trimText(id).replaceAll('\u0130', 'i\u0307').toLowerCase();
  return _placeholders.contains(text) || normalizeUuid(text) == '00000000-0000-0000-0000-000000000000';
}

final _language = RegExp(r'^[A-Za-z]{2,8}$');
final _tag = RegExp(r'^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$');

/// `fr_CA` as `fr-CA`, or null when it is no language tag, which the server would refuse.
String? languageTag(String locale) {
  if (locale.length > 100) return null;
  final parts = locale.trim().split(RegExp('[.@]')).first.split(RegExp('[-_]')).where((part) => part.isNotEmpty).toList();
  if (parts.isEmpty || !_language.hasMatch(parts.first) || parts.first == 'und') return null;
  final tag = [
    parts.first.toLowerCase(),
    for (final part in parts.skip(1))
      switch (part.length) {
        4 => part[0].toUpperCase() + part.substring(1).toLowerCase(),
        2 => part.toUpperCase(),
        _ => part,
      },
  ].join('-');
  return tag.length <= 35 && _tag.hasMatch(tag) ? tag : null;
}
