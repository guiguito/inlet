// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// What the server takes of an event (AN-222, section 9.1): `validateEvent` of `@inlet/shared` written again, held to it by the
/// examples `events` (FL-100).
library;

import 'dart:convert';

import '../core/json.dart';
import '../core/text.dart';

const mostExperiments = 5;
const mostParams = 25;
const longestAttribution = 128;
const longestVariant = 40;
const _longestParam = 256;
const _eventBytes = 8 * 1024;
const _platforms = {'web', 'ios', 'android', 'macos', 'windows', 'linux', 'server', 'other'};

/// Keys the patterns allow and no event may carry: the server's JSON reader refuses a whole body that has one.
const reservedKeys = {'__proto__', 'constructor', 'prototype'};

final _name = RegExp(r'^[A-Za-z][A-Za-z0-9_.:-]{0,63}$');
final experimentKey = RegExp(r'^[A-Za-z0-9_.-]{1,40}$');
final _paramKey = RegExp(r'^[A-Za-z_][A-Za-z0-9_.]{0,39}$');
final _time = RegExp(r'^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$');
final _locale = RegExp(r'^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$');
final _country = RegExp(r'^[A-Za-z]{2}$');

const _fields = {
  'eventId', 'timestamp', 'name', 'category', 'installationId', 'userId', 'sessionId', 'attribution', 'experiments',
  'params', 'app', 'platform', 'os', 'runtime', 'locale', 'country', 'ephemeral', 'sdk',
};
const _nested = {
  'app': {'version', 'build', 'id'},
  'os': {'name', 'version'},
  'runtime': {'name', 'version'},
  'sdk': {'name', 'version'},
};
const _optional = [
  'category', 'installationId', 'userId', 'sessionId', 'attribution', 'experiments', 'params', 'platform', 'os', 'runtime',
  'locale', 'country', 'ephemeral',
];
const _optionalNested = {
  'app': ['build', 'id'],
  'os': ['name', 'version'],
  'runtime': ['name', 'version'],
};

/// The event as the server would keep it, or why it would not. [raw] is not changed, and may hold anything.
({Map<String, Object?>? event, String code, String? field, List<Map<String, String>> warnings}) validateEvent(Map<Object?, Object?> raw) {
  try {
    final check = _Check();
    final event = check.accept(raw);
    final text = writeJson(event);
    if (text == null) throw const _Refusal('invalid_event', null);
    if (utf8.encode(text).length > _eventBytes) throw const _Refusal('event_too_large', null);
    return (event: event, code: '', field: null, warnings: check.warnings);
  } on _Refusal catch (refusal) {
    return (event: null, code: refusal.code, field: refusal.field, warnings: const []);
  }
}

final class _Refusal implements Exception {
  const _Refusal(this.code, this.field);
  final String code;
  final String? field;
}

Never _refuse(String? field, [String code = 'invalid_event']) => throw _Refusal(code, field);

final class _Check {
  final warnings = <Map<String, String>>[];

  Map<String, Object?> accept(Map<Object?, Object?> raw) {
    final input = <String, Object?>{for (final MapEntry(:key, :value) in raw.entries) sanitizeText('$key'): value};
    for (final key in input.keys) {
      if (!_fields.contains(key)) _refuse(key, 'unknown_field');
    }
    for (final MapEntry(key: parent, value: allowed) in _nested.entries) {
      if (input[parent] case final Map<Object?, Object?> map) {
        final copy = <String, Object?>{for (final MapEntry(:key, :value) in map.entries) sanitizeText('$key'): value};
        for (final key in copy.keys) {
          if (!allowed.contains(key)) _refuse('$parent.$key', 'unknown_field');
        }
        input[parent] = copy;
      }
    }
    // A null in an optional field is its absence.
    for (final key in _optional) {
      if (input.containsKey(key) && input[key] == null) input.remove(key);
    }
    for (final MapEntry(key: parent, value: names) in _optionalNested.entries) {
      if (input[parent] case final Map<String, Object?> map) {
        for (final name in names) {
          if (map.containsKey(name) && map[name] == null) map.remove(name);
        }
      }
    }

    final event = <String, Object?>{'eventId': _uuid(input, 'eventId')};
    final timestamp = _text(input['timestamp'], 'timestamp', 64);
    if (!_isRfc3339(timestamp)) _refuse('timestamp');
    event['timestamp'] = timestamp;
    final name = _text(input['name'], 'name', 64);
    if (!_name.hasMatch(name)) _refuse('name');
    event['name'] = name;

    if (input.containsKey('category')) _cut(input, event, 'category', 32);
    if (input.containsKey('installationId')) event['installationId'] = _uuid(input, 'installationId');
    if (input.containsKey('userId')) {
      final user = input['userId'];
      if (user is! String) _refuse('userId');
      if (isPlaceholderUserId(sanitizeText(user))) {
        _warn('placeholder_user_id', 'userId');
      } else {
        event['userId'] = _text(user, 'userId', 128);
      }
    }
    if (input.containsKey('sessionId')) event['sessionId'] = _uuid(input, 'sessionId');
    if (input.containsKey('attribution')) _cut(input, event, 'attribution', longestAttribution);
    if (input.containsKey('experiments')) _experiments(input, event);
    if (input.containsKey('params')) _params(input, event);
    _app(input, event);
    _rest(input, event);
    // After placeholders are dropped, an event still says whose it is (AN-012).
    if (!event.containsKey('installationId') && !event.containsKey('userId')) _refuse(null, 'missing_identity');
    return event;
  }

  void _experiments(Map<String, Object?> input, Map<String, Object?> event) {
    final all = _object(input, 'experiments');
    if (all.length > mostExperiments) _refuse('experiments');
    final kept = <String, Object?>{};
    for (final MapEntry(:key, :value) in all.entries) {
      final name = sanitizeText('$key');
      final at = 'experiments.$name';
      if (!experimentKey.hasMatch(name) || reservedKeys.contains(name)) _refuse(at);
      kept[name] = _text(value, at, longestVariant, isRequired: false);
    }
    if (kept.isNotEmpty) event['experiments'] = kept;
  }

  void _params(Map<String, Object?> input, Map<String, Object?> event) {
    final all = _object(input, 'params');
    if (all.length > mostParams) _refuse('params');
    final kept = <String, Object?>{};
    for (final MapEntry(:key, :value) in all.entries) {
      final name = sanitizeText('$key');
      final at = 'params.$name';
      if (!_paramKey.hasMatch(name) || reservedKeys.contains(name)) _refuse(at);
      kept[name] = switch (value) {
        final String words => _truncated(sanitizeText(words), at, _longestParam),
        bool() => value,
        num() when value.isFinite => value,
        // FL-061: nothing is turned into text by itself.
        _ => _refuse(at),
      };
    }
    if (kept.isNotEmpty) event['params'] = kept;
  }

  void _app(Map<String, Object?> input, Map<String, Object?> event) {
    final given = _object(input, 'app');
    event['app'] = <String, Object?>{
      'version': _text(given['version'], 'app.version', 64),
      for (final name in ['build', 'id'])
        if (given.containsKey(name)) name: _text(given[name], 'app.$name', 64, isRequired: false),
    };
  }

  void _rest(Map<String, Object?> input, Map<String, Object?> event) {
    final platform = input.containsKey('platform') ? input['platform'] : 'other';
    if (platform is! String || !_platforms.contains(platform)) _refuse('platform');
    event['platform'] = platform;
    for (final parent in ['os', 'runtime']) {
      if (!input.containsKey(parent)) continue;
      final given = _object(input, parent);
      event[parent] = <String, Object?>{
        for (final name in ['name', 'version'])
          if (given.containsKey(name)) name: _text(given[name], '$parent.$name', parent == 'os' && name == 'version' ? 64 : 32, isRequired: false),
      };
    }
    if (input.containsKey('locale')) {
      final locale = _text(input['locale'], 'locale', 35);
      if (!_locale.hasMatch(locale)) _refuse('locale');
      event['locale'] = locale;
    }
    if (input.containsKey('country')) {
      final country = _text(input['country'], 'country', 2);
      if (!_country.hasMatch(country)) _refuse('country');
      event['country'] = country.toUpperCase();
    }
    if (input.containsKey('ephemeral')) {
      final ephemeral = input['ephemeral'];
      if (ephemeral is! bool) _refuse('ephemeral');
      event['ephemeral'] = ephemeral;
    }
    final sdk = _object(input, 'sdk');
    event['sdk'] = <String, Object?>{'name': _text(sdk['name'], 'sdk.name', 64), 'version': _text(sdk['version'], 'sdk.version', 32)};
  }

  String _uuid(Map<String, Object?> input, String key) => normalizeUuid(input[key]) ?? _refuse(key);

  /// A string within its bound, or the refusal of it.
  String _text(Object? value, String at, int most, {bool isRequired = true}) {
    if (value is! String) _refuse(at);
    final words = sanitizeText(value);
    if ((isRequired && words.isEmpty) || words.length > most) _refuse(at);
    return words;
  }

  /// Truncated rather than refused (AN-011); an empty text is no value.
  void _cut(Map<String, Object?> input, Map<String, Object?> event, String key, int most) {
    final value = input[key];
    if (value is! String) _refuse(key);
    final words = _truncated(sanitizeText(value), key, most);
    if (words.isNotEmpty) event[key] = words;
  }

  String _truncated(String words, String at, int most) {
    if (words.length <= most) return words;
    _warn('truncated', at);
    return truncateText(words, most);
  }

  void _warn(String code, String field) => warnings.add({'code': code, 'field': field});

  Map<Object?, Object?> _object(Map<String, Object?> input, String key) {
    final value = input[key];
    return value is Map<Object?, Object?> ? value : _refuse(key);
  }

  static bool _isRfc3339(String value) {
    final found = _time.firstMatch(value);
    if (found == null) return false;
    int part(int at) => int.parse(found[at] ?? '0');
    final (year, month, day) = (part(1), part(2), part(3));
    if (month < 1 || month > 12 || part(4) > 23 || part(5) > 59 || part(6) > 60 || part(7) > 23 || part(8) > 59) return false;
    final leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    return day >= 1 && day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  }
}
