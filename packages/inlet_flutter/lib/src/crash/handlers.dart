// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:ui' show ErrorCallback, PlatformDispatcher;

import 'package:flutter/foundation.dart';

import '../core/core.dart';
import '../core/platform.dart';

/// Hears of the errors that nobody caught, and passes each on to whoever heard of them before (FL-041).
final class Handlers {
  Handlers(this._core, {required void Function(Object error, StackTrace? stack, {required bool isOfDrawing}) hear, required void Function(PageError) hearPage})
    : _hear = hear,
      _hearPage = hearPage {
    _flutterBefore = FlutterError.onError;
    _platformBefore = PlatformDispatcher.instance.onError;
    FlutterError.onError = _ofFlutter;
    PlatformDispatcher.instance.onError = _ofPlatform;
    if (_core.platform.os.platform == 'web') {
      _core.hearUncaught = _ofZone;
      _leavePage = _core.listenToPage(_ofPage);
    }
  }

  /// The page tells again at once what the zone passed on.
  static const _echoWithin = Duration(seconds: 5);

  final InletCore _core;
  final void Function(Object error, StackTrace? stack, {required bool isOfDrawing}) _hear;
  final void Function(PageError) _hearPage;
  FlutterExceptionHandler? _flutterBefore;
  ErrorCallback? _platformBefore;
  void Function()? _leavePage;
  final _echoes = <Duration>[];
  bool _isOver = false;

  void _ofFlutter(FlutterErrorDetails details) {
    if (!_isOver && !details.silent) {
      _core.safely(null, () => _hear(details.exception, details.stack, isOfDrawing: _isOfDrawing(details)));
    }
    _flutterBefore?.call(details);
  }

  bool _ofPlatform(Object error, StackTrace stack) {
    if (!_isOver) _core.safely(null, () => _hear(error, stack, isOfDrawing: false));
    return _platformBefore?.call(error, stack) ?? false;
  }

  void _ofZone(Object error, StackTrace stack) {
    _echoes.add(_core.clock.ticks());
    _hear(error, stack, isOfDrawing: false);
  }

  void _ofPage(PageError error) {
    final now = _core.clock.ticks();
    _echoes.removeWhere((at) => now - at > _echoWithin);
    if (_echoes.isEmpty) {
      _hearPage(error);
    } else {
      _echoes.removeAt(0);
    }
  }

  /// FL-042: while a widget was built, laid out or painted.
  static bool _isOfDrawing(FlutterErrorDetails details) {
    final library = details.library;
    if (library != 'widgets library' && library != 'rendering library') return false;
    final when = details.context?.toDescription() ?? '';
    return const ['building', 'during ', 'attaching to the render tree', 'while rebuilding', 'while finalizing', 'while applying'].any(when.startsWith);
  }

  /// Within the call, since another `init` may follow. A tool that came after this one keeps its place, and is passed on to whoever was
  /// here before.
  void giveBack() {
    _isOver = true;
    _leavePage?.call();
    if (FlutterError.onError == _ofFlutter) FlutterError.onError = _flutterBefore;
    if (PlatformDispatcher.instance.onError == _ofPlatform) PlatformDispatcher.instance.onError = _platformBefore;
  }
}
