// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:ui' show AppExitResponse;

import 'package:flutter/widgets.dart';

/// Flutter's binding, or null while nobody has made one.
WidgetsBinding? bindingHere() {
  try {
    return WidgetsBinding.instance;
  } on Object {
    // It says so by an error, another one in a debug build.
    return null;
  }
}

/// FL-010: a test on a device has a binding of its own, whichever package made it. Its messenger is the part they all have.
bool hasTestBinding() {
  final binding = bindingHere();
  return binding != null && '${binding.defaultBinaryMessenger.runtimeType}' == 'TestDefaultBinaryMessenger';
}

/// What the binding tells of the application, everywhere but on the web.
final class Lifecycle with WidgetsBindingObserver {
  Lifecycle({required this.hidden, required this.shown, required this.resumed, required this.left});

  final void Function() hidden;
  final void Function() shown;
  final void Function() resumed;
  final void Function() left;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.resumed:
        resumed();
      case AppLifecycleState.inactive:
        shown();
      case AppLifecycleState.hidden || AppLifecycleState.paused:
        hidden();
      case AppLifecycleState.detached:
        left();
    }
  }

  /// A computer asks before it quits, and macOS says nothing after.
  @override
  Future<AppExitResponse> didRequestAppExit() async {
    left();
    return AppExitResponse.exit;
  }
}
