import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

@JS('eval')
external JSAny? _eval(String text);

/// What a page adds: errors of JavaScript itself, by a library that an application calls.
final Map<String, FutureOr<Object?> Function()> provocations = {
  'js, undefined': () => _eval('window.shop.cart'),
  'js, not defined': () => _eval('shop'),
  'js, not a function': () => _eval('window.shop("Zoe Quillfeather")'),
  'js, own': () => _eval('throw new Error("Zoe Quillfeather is signed out")'),
  'js, own text': () => _eval('throw "Zoe Quillfeather is signed out"'),
  'js, syntax': () => _eval('Zoe Quillfeather'),
  'js, dom': () => _eval('document.querySelector("Zoe Quillfeather!")'),
  'js, promise': () => (_eval('Promise.reject(new TypeError("Zoe Quillfeather"))')! as JSPromise).toDart,
  'js, promise of undefined': () => (_eval('Promise.reject()')! as JSPromise).toDart,
  'js, fetch': () => (globalContext.callMethod('fetch'.toJS, 'http://127.0.0.1:9/quillfeather'.toJS)! as JSPromise).toDart,
  'js, address': () => _eval('new URL("Zoe Quillfeather")'),
};
