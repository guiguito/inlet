// The application that tool/obfuscated.mjs builds as a release: it fails as one does, reports it to a real Inlet, and tells the tool
// what an error costs that repeats at every frame (FL-045).
import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/provoke.dart';

class Till {
  @pragma('vm:never-inline')
  @pragma('dart2js:never-inline')
  @pragma('wasm:never-inline')
  void payFor(String name) => throw StateError('No customer $name');

  @pragma('vm:never-inline')
  void refund() => Inlet.crash.captureException(const FormatException('No price'));

  @pragma('vm:never-inline')
  int deeper(int left) => left == 0 ? int.parse(hide(person)) : deeper(left - 1) + hide(1);
}

double _millisecondsOf(void Function() work, {int times = 50}) {
  final watch = Stopwatch()..start();
  for (var i = 0; i < times; i += 1) {
    work();
  }
  return watch.elapsedMicroseconds / 1000 / times;
}

void main() {
  Inlet.init(
    baseUrl: const String.fromEnvironment('INLET'),
    publishableKey: const String.fromEnvironment('KEY'),
    release: const InletRelease('1.0.0', build: '7'),
    crash: const CrashOptions(databaseId: String.fromEnvironment('CRASH')),
    app: () => runApp(const SizedBox()),
  );
  Timer(const Duration(milliseconds: 500), () => Till().refund());
  Timer(const Duration(seconds: 1), () => Till().payFor(person));
  Timer(const Duration(seconds: 2), () {
    try {
      Till().deeper(300);
    } on Object catch (error, stack) {
      Inlet.crash.captureException(error, stackTrace: stack, context: {'cart': 'x' * 12000});
    }
  });
  Timer(const Duration(seconds: 3), () async {
    // As the framework's own, of two hundred frames.
    final again = <(Object, StackTrace)>[];
    for (var i = 0; i < 51; i += 1) {
      try {
        Till().deeper(200);
      } on Object catch (error, stack) {
        again.add((error, stack));
      }
    }
    var at = 0;
    void hear() => FlutterError.onError?.call(FlutterErrorDetails(exception: again[at].$1, stack: again[at++].$2, silent: false));
    final before = FlutterError.presentError;
    FlutterError.presentError = (_) {};
    final first = _millisecondsOf(hear, times: 1);
    final repeated = _millisecondsOf(hear);
    FlutterError.presentError = before;
    await Inlet.flush();
    await platformHere().send(HttpAsk('POST', Uri.parse(const String.fromEnvironment('TOLD')), body: [utf8.encode(jsonEncode({'first': first, 'repeated': repeated}))]));
  });
}
