import 'dart:convert';

import 'kept_io.dart' if (dart.library.js_interop) 'kept_web.dart' as kept;

/// What was typed on the first screen, and the person's answer about being counted. In your application the address, the key and
/// the IDs are constants of the code: only the answer is kept.
class Settings {
  Settings([Map<String, Object?> values = const {}]) : _values = {...values};

  static const fields = ['baseUrl', 'key', 'crash', 'analytics', 'config', 'feedback', 'support'];

  final Map<String, Object?> _values;

  String operator [](String field) => switch (_values[field]) {
    final String text => text,
    _ => '',
  };

  void operator []=(String field, String text) => _values[field] = text.trim();

  /// The person's yes or no, null before they chose.
  bool? get agreed => switch (_values['agreed']) {
    final bool yes => yes,
    _ => null,
  };

  set agreed(bool? yes) => _values['agreed'] = yes;

  bool get isSet => this['baseUrl'].isNotEmpty && this['key'].isNotEmpty;

  /// Read in the call, with no binding, so that `Inlet.init` can follow at once: on the web it must make the binding itself.
  static Settings load() {
    try {
      final text = kept.read();
      if (text != null) {
        if (jsonDecode(text) case final Map<String, Object?> values) return Settings(values);
      }
    } on Object {
      // Nothing kept, or nothing that can be read.
    }
    return Settings();
  }

  void save() {
    try {
      kept.write(jsonEncode(_values));
    } on Object {
      // A device that refuses: the next start asks again.
    }
  }
}
