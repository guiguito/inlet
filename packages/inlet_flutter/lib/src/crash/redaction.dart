import '../core/text.dart';

/// What a crash report's message looks like when it leaves: takes a message, and gives what is sent of it.
typedef RedactionPolicy = String Function(String message);

const _redacted = '<redacted>';
const _replaced = '<str>';
const _name = '<name>';

class _Named {}

/// FL-043: `--obfuscate` and the compilers of the web write other names in place of ours, others in each build.
final bool areNamesReplaced = '$_Named' != '_Named';

/// The default. A message that Dart, Flutter or a browser writes keeps its constant words, without what it quotes. Any other is
/// `<redacted>`, those that your own code writes among them.
String defaultRedaction(String message) => redactByShape(message, areNamesReplaced: areNamesReplaced);

/// For messages that you write yourself: addresses, paths, URLs and long keys become markers, and the rest stays. It removes the
/// shapes it knows, and cannot promise that nothing else is personal: a person's name matches none.
String redactPatterns(String message) {
  var text = trimText(message);
  for (final (pattern, marker) in _patterns) {
    text = text.replaceAllMapped(pattern, (found) => found.groupCount == 0 ? marker : '${found[1]}$marker');
  }
  return text;
}

/// Only the messages that one of the [safe] patterns finds, whole. The others are `<redacted>`.
RedactionPolicy redactExcept(List<RegExp> safe) {
  final patterns = List.of(safe);
  return (message) {
    final text = trimText(message);
    return text.isEmpty || patterns.any((pattern) => pattern.hasMatch(text)) ? text : _redacted;
  };
}

/// Every message as it is, for an application that knows that its own carry nothing personal.
String keepMessages(String message) => message;

/// CR-117, held to `inlet-sdk` by the examples `patterns`.
final _patterns = [
  (RegExp(r'\b[a-z][a-z0-9+.-]*:\/\/\S+', caseSensitive: false), '<url>'),
  (RegExp(r'[\w.+-]+@[\w-]+(?:\.[\w-]+)+'), '<email>'),
  (RegExp(r'''(^|[\s(<"'])(?:(?:[A-Za-z]:)?(?:[/\\][\w.~%-]+){2,})'''), '<path>'),
  (RegExp(r'\b\d{1,3}(?:\.\d{1,3}){3}\b'), '<ip>'),
  (RegExp(r'\b[A-Za-z0-9_-]{24,}\b'), '<token>'),
];

/// FL-044: what Dart, Flutter and browsers say, with what they quote in it named by its kind:
///   x      anything: never stays.
///   args)  the same, up to the parenthesis that closes it.
///   type, name  of the code; `<name>` where names were replaced.
///   api    a name that no compiler replaces, as one of a browser or of an option.
///   arg    a parameter, which is written into the code as a text.
///   code   of a `PlatformException`.    channel  stays when it is one of Flutter's own plugins.
///   n      a number of the code's own, as a bound, a line or a status.  value  one that was given, which may be somebody's: never stays.
///   time   a duration.
///   at     where in a text that was parsed, or nothing.
///   io     what `dart:io` adds: of it, the number that the system gave stays, and why a certificate was refused.
///   file, source   of Flutter itself.
///   skip   what comes before, up to `: `, and is left out.
/// Whatever stands where, each character that leaves is one of these sentences' own or passed the rule of its kind. What follows on
/// further lines is left out. test/support/dart_shapes.json has what releases really said, and tool/obfuscated.mjs asks them again.
///
/// The type is not in it, but for a browser's own: `FormatException: ` was cut off before.
final _sentences = [
  // Calls, casts and values.
  'Null check operator used on a null value',
  // The longer before the shorter, which it ends as.
  for (final first in const ['t', 'T'])
    for (final rest in const [' in type cast', " of '{name}'", ''])
      "${first}ype '{type}' is not a subtype of type '{type}'$rest",
  "{skip}type '{type}' is not a subtype of type '{type}'",
  'Runtime type check failed (details omitted due to --{api})',
  'RangeError (details omitted due to --{api})',
  'IndexError (details omitted due to --{api})',
  'Offset had incorrect alignment (details omitted due to --{api})',
  "The method '{name}' was called on null.",
  "The getter '{name}' was called on null.",
  "The setter '{name}' was called on null.",
  "Class '{type}' has no instance method '{name}'.",
  "Class '{type}' has no instance method '{name}' with matching arguments.",
  "Class '{type}' has no instance getter '{name}'.",
  "Class '{type}' has no instance setter '{name}'.",
  "Closure call with mismatched arguments: function '{name}'",
  "method not found: '{name}'",
  "method not found: '{name}' ({args)}",
  "incorrect number of arguments passed to method named '{name}'",
  "LateInitializationError: Field '{name}' has not been initialized.",
  "LateInitializationError: Field '{name}' has already been initialized.",
  "LateInitializationError: Field '{name}' has been assigned during initialization.",
  "LateInitializationError: Local '{name}' has not been initialized.",
  "LateInitializationError: Local '{name}' has already been initialized.",
  "LateInitializationError: Local '{name}' has been assigned during initialization.",
  'LateInitializationError: Field has not been initialized (details omitted due to --{api})',
  'LateInitializationError: Field has already been initialized (details omitted due to --{api})',
  'LateInitializationError: Local has not been initialized (details omitted due to --{api})',
  'LateInitializationError: Local has already been initialized (details omitted due to --{api})',
  'Stack Overflow',
  'Out of Memory',
  'IntegerDivisionByZeroException',
  "Instance of '{type}'",
  "'package:flutter/{file}': Failed assertion: line {n} pos {n}: '{source}': {x}",
  "'{x}': Failed assertion: line {n} pos {n}: {x}",
  'Assertion failed: {x}',
  'Assertion failed',
  'Deferred library {name} was not loaded.',
  'Concurrent modification during iteration: {x}',
  // Of state.
  for (final what in const [
    'No element', 'Too many elements', 'Too few elements', 'No such element', 'No elements.', 'No more elements', 'No events after a done.',
    'Future already completed', 'Stream has already been listened to.', 'Stream was already listened to', 'Stream is already closed',
    'Cannot add event after closing', 'Cannot add new events after calling close', 'Cannot add event while adding a stream',
    'Cannot add new events while doing an addStream', 'Cannot fire new event. Controller is already firing an event', 'Already waiting for next.',
    'Sink is closed', 'StreamSink is closed', 'StreamSink is bound to a stream', 'StreamSink is already bound to a stream', 'Only one call to add allowed',
    'Client is closed', 'Header already sent', 'Headers already sent', 'Request already sent', 'Snapshot has neither data nor error',
    'LinkedListEntry is already in a LinkedList', 'Cannot use origin without a scheme: {x}', 'Origin is only applicable to schemes http and https: {x}',
  ])
    'Bad state: $what',
  // Of ranges, with a name and without.
  for (final name in const ['', 'RangeError ({arg}): '])
    for (final what in const [
      'Invalid value: Not in inclusive range {n}..{n}: {value}', 'Invalid value: Only valid value is {n}: {value}', 'Invalid value: Valid value range is empty: {value}',
      'Invalid value: Not greater than or equal to {n}: {value}', 'Invalid value: Not less than or equal to {n}: {value}', 'Value not in range: {value}',
      'Index out of range: index should be less than {n}: {value}', 'Index out of range: index must not be negative: {value}',
      'Index out of range: no indices are valid: {value}', 'Index out of range: {value}',
    ])
      '$name$what',
  'Offset ({value}) must be a multiple of BYTES_PER_ELEMENT ({n})',
  // Of arguments.
  for (final what in const [
    '{value}', 'Truncated URI', 'Illegal percent encoding in URI', 'Invalid URL encoding', 'Illegal character in path', 'Both path and pathSegments specified',
    'Both query and queryParameters specified', 'Not a capture group name: {x}', 'Iterables do not have same length.', 'Exponent must not be negative: {value}',
    'Index inside surrogate pair: {value}', 'Length must be a non-negative integer: {value}', 'Offset is outside the bounds of the DataView', 'offset is outside the bounds of the DataView', 'Out of bounds access',
    'byteOffset modulo TypedArray.BYTES_PER_ELEMENT must be 0',
    'start offset of {api} should be a multiple of {n}', 'Invalid internet address {x}', 'No host specified in URI {x}', "Unsupported scheme '{x}' in URI {x}",
    'Invalid port {value}', 'Socket is closed', 'Invalid file mode for this operation', 'Illegal argument in isolate message: {x}', 'Illegal argument in isolate message{x}',
  ])
    'Invalid argument(s): $what',
  'Invalid argument: {value}',
  "Invalid argument: Instance of '{type}'",
  'Invalid argument(s) ({arg}): Must not be null',
  for (final what in const [
    'No enum value with that name', 'Key not in map.', 'Contains invalid characters.', 'Not a capture group name', 'Invalid MIME type', 'Must be a String',
    'Must be a DateTime', 'must be positive or zero', 'must not be zero', "Scheme must be 'data'", 'Data uri must not have authority',
  ])
    'Invalid argument ({arg}): $what: {x}',
  // Of what cannot be done.
  for (final name in const ['', "'{name}': "])
    for (final what in const [
      'Cannot add to a fixed-length list', 'Cannot remove from a fixed-length list', 'Cannot clear a fixed-length list', 'Cannot change the length of a fixed-length list',
      'Cannot add to an unmodifiable list', 'Cannot remove from an unmodifiable list', 'Cannot clear an unmodifiable list', 'Cannot modify an unmodifiable list',
      'Cannot change the length of an unmodifiable list', 'Cannot add to a constant list', 'Cannot remove from a constant list', 'Cannot clear a constant list',
      'Cannot modify a constant list',
    ])
      'Unsupported operation: $name$what',
  for (final what in const [
    'Cannot modify unmodifiable map', 'Cannot modify unmodifiable Map', 'Cannot modify constant Set', 'Cannot change an unmodifiable set', 'Infinity or NaN toInt',
    'Infinity.{api}()', '-Infinity.{api}()', 'NaN.{api}()', 'Result of truncating division is {x}', 'Cannot extract a file path from a {x}',
    'Cannot extract a non-Windows file path from a file URI with an authority', 'Illegal path character {x}',
    'Platform._operatingSystem', '_Namespace', 'Socket constructor', 'ServerSocket.bind', 'RawSocket constructor', 'Process.run', 'Isolate.spawn', '{api}._{api}',
  ])
    'Unsupported operation: $what',
  // Of texts that are read, and written.
  for (final what in const [
    'Invalid radix-{n} number', 'Invalid number', 'Invalid double', 'Could not parse BigInt', 'Invalid boolean', 'Invalid date format', 'Time out of range',
    'Unexpected character', 'Unexpected end of input', 'Unterminated string', 'Missing expected digit', 'Unrecognized string escape', 'Invalid unicode escape',
    'Control character in string', 'Invalid UTF-8 byte', 'Unfinished UTF-8 octet sequence', 'Unexpected extension byte', 'Overlong encoding', 'Out of unicode range',
    'Encoded surrogate', 'Missing extension byte', 'Source contains non-ASCII bytes.', 'Invalid character', 'Invalid length, must be multiple of four',
    'Invalid encoding before padding', 'Invalid base64 data', 'Missing padding character', 'Invalid padding character', 'Invalid port', 'Invalid empty scheme',
    'Scheme not starting with alphabetic character', 'Illegal scheme character', 'Invalid end of authority', 'Missing end `]` to match `[` in host',
    'Illegal IPv6 address, invalid character', 'Illegal IPv6 address, missing part', 'Illegal IPv6 address, too few parts', 'Illegal IPv6 address, too many parts',
    'Illegal IPv6 address, {x}', 'Illegal IPv4 address, invalid character', 'Illegal IPv4 address, {x}', 'Empty IP address', 'Invalid percent escape',
    "Does not start with 'data:'", 'Invalid MIME type', "Expecting '='", 'Invalid HTTP header field value: {x}', "Invalid character in cookie name, code unit: '{value}'",
    'Filter error, bad data', 'Message corrupted', 'Invalid envelope',
  ])
    '$what${what.endsWith('{x}') ? '' : '{at}'}',
  // Of patterns. Here as there, some versions have the text on the same line.
  for (final what in const [
    'Unterminated group', 'Nothing to repeat', 'Invalid group', 'Unterminated character class', 'Incomplete quantifier', "Unmatched ')'", 'Invalid escape',
    r'\ at end of pattern', 'Invalid named reference', 'Lone quantifier brackets', 'numbers out of order in {} quantifier', 'Range out of order in character class',
    'Duplicate capture group name', 'Invalid capture group name', 'Invalid property name',
  ]) ...[what, '$what {x}'],
  'Invalid double {x}',
  'Invalid value in input: {value}',
  'Illegal RegExp pattern ({args)}',
  'Expected method call Map, got {x}',
  'Expected envelope List, got {x}',
  'Cyclic error in JSON stringify',
  'Converting object to an encodable object failed: {x}',
  'Converting object did not return an encodable object: {x}',
  'TimeoutException after {time}: Future not completed',
  'TimeoutException after {time}: No stream event',
  'TimeoutException after {time}: {x}',
  'TimeoutException after {time}',
  // Of dart:io, also as the package http passes it on.
  for (final by in const ['', 'ClientException with SocketException: '])
    for (final what in const [
      'Cannot open file', 'Cannot create file', 'Cannot delete file', 'Cannot close file', 'Cannot check existence', 'Cannot check existence of file',
      "Cannot rename file to '{x}'", "Cannot copy file to '{x}'", 'Cannot retrieve length of file', 'Cannot retrieve access time', 'Cannot retrieve modification time',
      'Cannot set access time', 'Cannot set modification time', 'Cannot resolve symbolic links', 'Cannot read link', 'Cannot create link', 'Cannot delete link',
      'Cannot get target of link', 'Directory listing failed', 'Creation failed', 'Creation of temporary directory failed', 'Deletion failed', 'Rename failed',
      'Exists failed', 'File closed', 'flush failed', 'length failed', 'lock failed', 'unlock failed', 'position failed', 'setPosition failed', 'truncate failed',
      'read failed', 'readByte failed', 'readInto failed', 'writeByte failed', 'writeFrom failed', "Failed to decode data using encoding '{api}'",
      'Connection refused', 'Connection failed', 'Connection timed out', 'HTTP connection timed out after {time}', 'Connection attempt cancelled', "Failed host lookup: '{x}'",
      'Connection reset by peer', 'Broken pipe', 'Software caused connection abort', 'Operation timed out', 'Read failed', 'Write failed', 'Send failed',
      'Socket has been closed', 'Socket is closed', 'Socket is closed for reading', 'Socket is closed for writing', 'Reading from a closed socket', 'Writing to a closed socket',
      'Failed to create server socket', 'No route to host', 'Network is unreachable', 'Network is down', 'Host is down', 'Operation not permitted', 'Permission denied',
      'Connection closed before full header was received', 'Connection closed while receiving data', 'Connection closed before full body was received',
      'Connection closed before response was received', 'Invalid response line', 'Invalid response status code with {value}', 'Invalid header field name, with {value}',
      'Invalid response, invalid HTTP version', 'Content size below specified contentLength.  {n} bytes written but expected {n}.',
      'Content size exceeds specified contentLength. {n} bytes written while expected {n}. [{args)}', 'Data on closed connection', 'Data on failed connection',
      'Request has been aborted', 'Socket closed before request was sent', 'Failed to parse header value', 'Invalid proxy configuration {x}', 'Invalid HTTP date {x}',
      'Redirect limit exceeded', 'Redirect loop detected', 'Redirect did not have a location header', 'Handshake error in client', 'Handshake error in server',
      'Connection terminated during handshake', 'Failure in {api}', "Connection to '{x}' was not upgraded to websocket", "Connection to '{x}' was not upgraded to websocket, HTTP status code: {n}",
      "Unsupported URL scheme '{x}'", 'Protocol error', 'Invalid WebSocket upgrade request', 'No such file or directory',
    ])
      '$by$what${what.endsWith('{x}') ? '' : '{io}'}',
  // Of Flutter.
  'PlatformException({code}, {args)}',
  'MissingPluginException(No implementation found for method {name} on channel {channel})',
  'Unable to load asset: {x}',
  'HTTP request failed, statusCode: {n}, {x}',
  'Invalid image data',
  'Could not determine content type of image from data',
  'Invalid image dimensions.',
  'Codec failed to produce an image, possibly due to invalid image data.',
  'Failed to detect image file format using the file header.',
  'Failed to decode image data.',
  'Promise was rejected with a value of `{api}`.',
  'invalid text selection: {x}',
  'A {type} was used after being disposed.',
  'setState() called after dispose(): {type}#{x}',
  'setState() called in constructor: {type}#{x}',
  'setState() or markNeedsBuild() called during build.',
  'setState() or markNeedsBuild() called when widget tree was locked.',
  'setState() callback argument returned a Future.',
  'This widget has been unmounted, so the State no longer has a context (and should be considered defunct).',
  "Looking up a deactivated widget's ancestor is unsafe.",
  'No {type} widget found.',
  'No MaterialLocalizations found.',
  'No CupertinoLocalizations found.',
  'No {type} widget ancestor found.',
  '{type}.of() was called with a context that does not contain a {type} widget.',
  '{type}.of() called with a context that does not contain a {type}.',
  'Navigator operation requested with a context that does not include a Navigator.',
  'Could not find a generator for route {x}',
  'dependOnInheritedWidgetOfExactType<{type}>() or dependOnInheritedElement() was called before {type}.initState() completed.',
  'Vertical viewport was given unbounded height.',
  'Vertical viewport was given unbounded width.',
  'Horizontal viewport was given unbounded height.',
  'Horizontal viewport was given unbounded width.',
  'RenderFlex children have non-zero flex but incoming height constraints are unbounded.',
  'RenderFlex children have non-zero flex but incoming width constraints are unbounded.',
  'A {type} overflowed by {n} pixels on the {api}.',
  'BoxConstraints forces an infinite width.',
  'BoxConstraints forces an infinite height.',
  'BoxConstraints forces an infinite width and infinite height.',
  'RenderBox was not laid out: {x}',
  'Incorrect use of ParentDataWidget.',
  '{type} does not support returning intrinsic dimensions.',
  'Table contains irregular row lengths.',
  'Duplicate keys found.',
  'Duplicate GlobalKey detected in widget tree.',
  'Multiple widgets used the same GlobalKey.',
  'There are multiple heroes that share the same tag within a subtree.',
  'A {type} expected a child of type {type} but received a child of type {type}.',
  'The {type}#{x}() custom painter called {x}',
  'Cannot lerp between {x}',
  '{type}.{name}() called with no default duration.',
  '{type}.{name}() called after {type}.dispose()',
  '{type} was disposed with an active Ticker.',
  '{type} is a SingleTickerProviderStateMixin but multiple tickers were created.',
  'A dismissed Dismissible widget is still part of the tree.',
  'ScrollController not attached to any scroll views.',
  // Of browsers. The type stays before them: without it, `zoe is null` may be an application's own.
  for (final what in const [
    'Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', 'cancelled', 'Cannot read properties of {api}',
    "Cannot read properties of {api} (reading '{name}')", "Cannot set properties of {api} (setting '{name}')", '{name} is not a function', '{name} is undefined',
    '{name} is null', "undefined is not an object (evaluating '{x}')", "null is not an object (evaluating '{x}')", '{name} is not a constructor',
    "{name} is not a function. (In '{x}', '{x}' is undefined)", "Failed to execute '{api}' on '{api}': {x}", "Failed to construct '{api}': {x}",
    'URL constructor: {x}',
  ])
    'TypeError: $what',
  'ReferenceError: {name} is not defined',
  "ReferenceError: Can't find variable: {name}",
  'RangeError: Maximum call stack size exceeded',
  'RangeError: Maximum call stack size exceeded.',
  'InternalError: too much recursion',
  'Failed to fetch, uri={x}',
  'Load failed, uri={x}',
  'XMLHttpRequest error., uri={x}',
  'Script error.',
  "Failed to execute '{api}' on '{api}': {x}",
  "Failed to construct '{api}': {x}",
  for (final what in const [
    'Unexpected end of JSON input', 'Unexpected identifier {x}', "Failed to execute '{api}' on '{api}': {x}", 'Unexpected token {x}', 'Unterminated string in JSON{x}', 'Bad control character in string literal in JSON{x}',
    'Bad escaped character in JSON{x}', 'Bad Unicode escape in JSON{x}', 'No number after minus sign in JSON{x}', 'Unexpected non-whitespace character after JSON{x}',
    "Expected ',' or '}' after property value in JSON{x}", "Expected ',' or ']' after array element in JSON{x}", "Expected property name or '}' in JSON{x}",
    'Expected double-quoted property name in JSON{x}', "Expected ':' after property name in JSON{x}", 'Exponent part is missing a number in JSON{x}',
    'Unterminated fractional number in JSON{x}',
  ])
    'SyntaxError: $what',
  'SyntaxError: unexpected token: {x}',
  'SyntaxError: JSON.parse: {json} at line {n} column {n} of the JSON data',
  'SyntaxError: JSON Parse error: {webkit}',
];

final _rules = <String, RegExp>{
  // A space only where a type has one.
  'type': RegExp(r'^(?:[\w$?<>(){}\[\]:.]|, | => | Function|required ){1,200}$'),
  'name': RegExp(r'^(?:[A-Za-z_$][\w$]*(?:[.](?:[A-Za-z_$][\w$]*|<anonymous closure>|<fn>))*=?|[^\w\s' "'" r'"]{1,3}|unary-)$'),
  'api': RegExp(r'^[A-Za-z][\w.-]{0,39}$'),
  // As parameters are written, and people are not.
  'arg': RegExp(r'^[a-z_]\w{0,40}$'),
  // Neither a name with a capital alone, nor a long number.
  'code': RegExp(r'^(?![A-Z][a-z]+$)(?!.*\d{5})[A-Za-z_][\w.\-]{0,63}$'),
  'channel': RegExp(r'^(?:(?:dev\.flutter|plugins\.flutter\.(?:io|dev)|dev\.fluttercommunity)[\w./-]{0,100}|flutter/[a-z_]{1,40})$'),
  'n': RegExp(r'^-?(?:\d{1,400}(?:\.\d{1,400})?(?:e[+-]?\d{1,3})?|Infinity)$|^NaN$'),
  'time': RegExp(r'^\d{1,4}:\d\d:\d\d\.\d{6}$'),
  'at': RegExp(r'^(?: \(at (?:line \d{1,9}, )?(?:character|offset) \d{1,9}\))?$'),
  'io': RegExp(r'^$|^(?:, (?:path = |uri ?= ?|address = |host: )| \(OS Error:)'),
  'file': RegExp(r'^[\w./]{1,150}\.dart$'),
  'source': RegExp(r'^[ -~]{1,200}$'),
  'skip': RegExp(r': $'),
  'json': RegExp(r'^[a-z][a-zA-Z ' "'" r',\]}:/-]{1,80}$'),
  'webkit': RegExp(r'^(?:Unterminated string|Unexpected EOF|Expected [' "'" r'\]}:,A-Za-z ]{1,40}|Property name must be a string literal|Unable to parse JSON string|Unexpected (?:comma|token|identifier|number|keyword)\b.*|Invalid .*|Unrecognized token.*)$'),
};
final _short = RegExp(r'^-?\d{1,6}(?:\.\d{1,3})?$|^-?Infinity$|^NaN$');
final _webkitWords = RegExp(r'^(?:Invalid (?:escape character|number|character)|Unrecognized token|Unexpected \w+|[A-Z][^"]*$)');
final _errno = RegExp(r'errno = (-?\d{1,10})\)');
final _certificate = RegExp(r'\n\t?([A-Z][A-Z0-9_]{2,59})(: [a-z][A-Za-z ]{1,60})?\([\w.]{1,40}\.cc:\d{1,5}\)');
final _word = RegExp(r'\w+');
final _lineEnd = RegExp(r'[\r\n]');

/// Names of Dart that no compiler replaces.
const _lasting = {'String', 'int', 'double', 'num', 'bool', 'Null', 'Object', 'dynamic'};

/// The texts around the kinds of a sentence, one more than there are kinds.
typedef _Shape = ({List<String> texts, List<String> kinds});
final _kind = RegExp(r'\{([a-z]+\)?)\}');
final List<_Shape> _shapes = [
  for (final sentence in _sentences)
    (texts: sentence.split(_kind), kinds: [for (final found in _kind.allMatches(sentence)) found[1] ?? '']),
];

/// [defaultRedaction], as in a build whose names were replaced or not.
String redactByShape(String message, {required bool areNamesReplaced}) {
  final whole = trimText(message);
  final end = whole.indexOf(_lineEnd);
  final line = end < 0 ? whole : whole.substring(0, end).trimRight();
  if (line.isEmpty) return whole.isEmpty ? '' : _redacted;
  for (final shape in _shapes) {
    final kept = _held(line, shape, whole, areNamesReplaced);
    if (kept != null) return kept;
  }
  return _redacted;
}

/// What stays of the message, or null when it is no such sentence. Each text is looked for once, after the one before, so that it
/// takes a time that grows with the length alone.
String? _held(String line, _Shape shape, String whole, bool areNamesReplaced) {
  final (:texts, :kinds) = shape;
  if (kinds.isEmpty) return line == texts.first ? line : null;
  if (!line.startsWith(texts.first)) return null;
  final kept = StringBuffer(texts.first);
  var at = texts.first.length;
  for (final (number, kind) in kinds.indexed) {
    final next = texts[number + 1];
    final int end;
    if (number == kinds.length - 1) {
      if (!line.endsWith(next)) return null;
      end = line.length - next.length;
    } else {
      // Before another kind it is one word.
      end = next.isEmpty ? _word.matchAsPrefix(line, at)?.end ?? -1 : line.indexOf(next, at);
    }
    if (end < at) return null;
    final value = _ofKind(kind, line.substring(at, end), whole, areNamesReplaced);
    if (value == null) return null;
    kept.write(value);
    kept.write(next);
    at = end + next.length;
  }
  return '$kept';
}

/// Null when the sentence is another.
String? _ofKind(String kind, String value, String whole, bool areNamesReplaced) {
  final fits = _rules[kind]?.hasMatch(value) ?? false;
  switch (kind) {
    case 'x':
      return _replaced;
    case 'args)':
      return '$_replaced)';
    case 'type' || 'name' when areNamesReplaced:
      return _lasting.contains(value) ? value : _name;
    case 'value':
      return _rules['n']?.hasMatch(value) ?? false ? '<n>' : null;
    case 'n':
      // One with many digits may be somebody's all the same.
      return !fits ? null : _short.hasMatch(value) ? value : '<n>';
    case 'io':
      if (!fits) return null;
      final reason = _certificate.firstMatch(whole);
      if (reason != null) return ' (${reason[1]}${reason[2] ?? ''})';
      final number = _errno.allMatches(whole).lastOrNull?[1];
      return number == null ? '' : ' (errno $number)';
    case 'skip':
      return fits ? '' : null;
    case 'webkit':
      return (fits ? _webkitWords.firstMatch(value)?.group(0) : null) ?? _replaced;
    case 'at' || 'time' || 'file' || 'source' || 'json':
      return fits ? value : null;
    default:
      return fits ? value : _replaced;
  }
}
