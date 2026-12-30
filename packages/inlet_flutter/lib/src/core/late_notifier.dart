// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:async';

import 'package:flutter/foundation.dart';

/// A value that changes at once, and whose listeners are told in a microtask, once for all the changes of a moment (FL-014): never
/// inside the call that changed it, so that a call in `initState` harms nothing.
final class LateNotifier<T> extends ChangeNotifier implements ValueListenable<T> {
  /// [onListened] is told as the first listener comes and as the last one goes.
  LateNotifier(this._value, {void Function(bool isListenedTo)? onListened}) : _onListened = onListened;

  final void Function(bool)? _onListened;
  T _value;
  bool _isTelling = false;
  bool _isClosed = false;

  @override
  T get value => _value;

  set value(T value) {
    if (_isClosed || value == _value) return;
    _value = value;
    if (_isTelling) return;
    _isTelling = true;
    scheduleMicrotask(() {
      _isTelling = false;
      // What a listener throws goes to Flutter's handler, as from any other, and the next one is told all the same.
      if (!_isClosed) notifyListeners();
    });
  }

  bool get isListenedTo => hasListeners;

  @override
  void addListener(VoidCallback listener) {
    final wasListenedTo = hasListeners;
    super.addListener(listener);
    if (!wasListenedTo && !_isClosed) _onListened?.call(true);
  }

  @override
  void removeListener(VoidCallback listener) {
    final wasListenedTo = hasListeners;
    super.removeListener(listener);
    if (wasListenedTo && !hasListeners && !_isClosed) _onListened?.call(false);
  }

  /// Nobody is told anything more. Not `dispose`: a widget that is still there may add and remove listeners.
  void close() => _isClosed = true;

  /// Its value may be what a person wrote (section 11).
  @override
  String toString() => 'LateNotifier<$T>';
}
