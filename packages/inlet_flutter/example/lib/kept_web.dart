import 'dart:js_interop';

@JS('localStorage.getItem')
external String? _get(String key);

@JS('localStorage.setItem')
external void _set(String key, String value);

@JS('location.reload')
external void _reload();

const _key = 'inlet_example';

String? read() => _get(_key);

void write(String text) => _set(_key, text);

/// A page cannot end its own process.
void endProcess() {}
const canEndProcess = false;

/// What is typed takes effect at the next load: `Inlet.init` must run before there is a binding, for errors to be heard.
void reload() => _reload();
const canReload = true;
