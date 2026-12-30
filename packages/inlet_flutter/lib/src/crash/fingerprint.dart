// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// What makes two reports the same one, as `@inlet/shared/crash-core` says it (CR-020 to CR-022): the client sends the same one once
/// a day (CR-099), and the server groups by the same rule. The examples `fingerprint` hold both to it (FL-100).
library;

import '../core/text.dart';

const _frames = 5;
const _default = '{{ default }}';

/// In this order.
final _normalizers = [
  (RegExp(r'''"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`'''), '<str>'),
  (RegExp(r'''\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+''', caseSensitive: false), '<url>'),
  (RegExp(r'\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b'), '<email>'),
  (RegExp(r'\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b'), '<ts>'),
  (RegExp(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b', caseSensitive: false), '<uuid>'),
  (RegExp(r'\b(?:\d{1,3}\.){3}\d{1,3}\b'), '<ip>'),
  (RegExp(r'''(?:[A-Za-z]:\\|\\\\)[^\s"'<>|]+|(?:^|(?<=\s|[(=:]))\/[^\s"'<>|]+'''), '<path>'),
  (RegExp(r'\b(?:0x)?[0-9a-f]{8,}\b', caseSensitive: false), '<hex>'),
  (RegExp(r'(?<![\w<])-?\d+(?:\.\d+)?(?![\w>])'), '<n>'),
  (RegExp(r'\s+'), ' '),
];

/// Of an envelope that was held to its bounds.
String fingerprintOf(Map<String, Object?> envelope) =>
    sha256Hex([for (final part in fingerprintParts(envelope)) '${part.length}:$part'].join('\n'));

List<String> fingerprintParts(Map<String, Object?> envelope) => switch (envelope['fingerprint']) {
  final List<Object?> own => [
    for (final part in own.whereType<String>())
      if (trimText(part) == _default) ..._computed(envelope) else 'client:$part',
  ],
  _ => _computed(envelope),
};

List<String> _computed(Map<String, Object?> envelope) => [
  'kind:${envelope['kind']}',
  ...switch (envelope) {
    {'exception': final Map<String, Object?> exception} => [
      'type:${exception['type']}',
      'msg:${normalizeMessage('${exception['message']}')}',
      if (exception['frames'] case final List<Object?> frames)
        for (final frame in frames.whereType<Map<String, Object?>>().where((frame) => frame['inApp'] == true).take(_frames))
          'frame:${frame['function'] ?? '?'}@${_basename('${frame['file'] ?? ''}')}',
    ],
    {'native': final Map<String, Object?> native} => ['fault:${native['fault']}', 'module:${native['module']}'],
    {'exit': final Map<String, Object?> exit} => ['exit:${exit['reason'] ?? ''}|${exit['signal'] ?? ''}|${exit['name'] ?? ''}'],
    _ => const [],
  },
];

/// CR-021. Of a message that was cut already: some of these patterns take a time that grows with its square.
String normalizeMessage(String message) =>
    trimText(_normalizers.fold(message, (text, one) => text.replaceAll(one.$1, one.$2)));

String _basename(String file) => file.split(RegExp('[?#]')).first.split(RegExp(r'[\\/]')).last;
