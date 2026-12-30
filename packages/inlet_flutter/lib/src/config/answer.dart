// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// An answer of the server as it is held and kept (RC-120), read by its shape: anybody may have written the device's.
library;

import '../core/json.dart';
import '../core/text.dart';

/// Read-only all the way down, so that what one reader changes no other sees.
Object? frozen(Object? value) => switch (value) {
  Map<Object?, Object?>() => Map<String, Object?>.unmodifiable({for (final MapEntry(:key, :value) in value.entries) '$key': frozen(value)}),
  List<Object?>() => List<Object?>.unmodifiable(value.map(frozen)),
  _ => value,
};

/// Whose an answer is, without the ID in clear on the device.
String? userHash(String? userId) => userId == null ? null : sha256Hex('inlet-config-user:$userId');

/// Equal whatever the order of their keys.
bool sameJson(Object? a, Object? b) {
  if (a is Map<Object?, Object?> && b is Map<Object?, Object?>) {
    return a.length == b.length && a.keys.every((key) => b.containsKey(key) && sameJson(a[key], b[key]));
  }
  if (a is List<Object?> && b is List<Object?>) {
    return a.length == b.length && Iterable<int>.generate(a.length).every((at) => sameJson(a[at], b[at]));
  }
  return a.runtimeType == b.runtimeType && a == b;
}

final class ConfigAnswer {
  ConfigAnswer({
    required this.version,
    required Map<Object?, Object?> values,
    required Map<Object?, Object?> experiments,
    required List<Object?> live,
    required this.etag,
    required this.fetchedAt,
    required this.appVersion,
    required this.appBuild,
    required String? user,
    this.from = const {},
  }) : _user = user,
       values = frozen(values)! as Map<String, Object?>,
       experiments = {
         for (final MapEntry(:key, :value) in experiments.entries)
           if (value is String) '$key': value,
       },
       live = [...live.whereType<String>()];

  final int? version;
  final Map<String, Object?> values;
  final Map<String, String> experiments;
  final List<String> live;
  final String etag;

  /// Milliseconds since 1970.
  final int fetchedAt;
  final String appVersion;
  final String? appBuild;

  /// [userHash] of who it was fetched for.
  String? get user => _user;

  set user(String? user) {
    if (user == _user) return;
    _user = user;
    _text = null;
  }

  String? _user;
  String? _text;

  /// As it is kept, made once: an answer may be 512 KB.
  String get text => _text ??= writeJson(toJson()) ?? 'null';

  /// Of a live parameter taken from a later answer: that answer's version and time.
  final Map<String, (int?, int)> from;

  Map<String, Object?> toJson() => {
    'version': version,
    'values': values,
    'experiments': experiments,
    'live': live,
    'etag': etag,
    'fetchedAt': fetchedAt,
    'app': {'version': appVersion, 'build': appBuild},
    'user': user,
    'from': {for (final MapEntry(:key, :value) in from.entries) key: [value.$1, value.$2]},
  };

  static ConfigAnswer? of(Object? json) {
    if (json case {
      'values': final Map<String, Object?> values,
      'experiments': final Map<String, Object?> experiments,
      'live': final List<Object?> live,
      'etag': final String etag,
      'fetchedAt': final int fetchedAt,
      'app': {'version': final String appVersion},
    }) {
      final version = json['version'];
      final user = json['user'];
      final app = json['app'];
      final build = app is Map<String, Object?> ? app['build'] : null;
      final from = json['from'];
      return ConfigAnswer(
        version: version is int ? version : null,
        values: values,
        experiments: experiments,
        live: live,
        etag: etag,
        fetchedAt: fetchedAt,
        appVersion: appVersion,
        appBuild: build is String ? build : null,
        user: user is String ? user : null,
        from: {
          if (from is Map<String, Object?>)
            for (final MapEntry(:key, :value) in from.entries)
              if (value case [final Object? version, final int at]) key: (version is int ? version : null, at),
        },
      );
    }
    return null;
  }
}
