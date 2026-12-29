// The application that tool/obfuscated.mjs builds as a release: it provokes every error, and gives the words of each to the tool.
// ignore_for_file: deprecated_member_use
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:inlet_flutter/src/core/platform.dart';

import '../support/provoke.dart';

const _address = String.fromEnvironment('TOLD');
final _shown = ValueNotifier<Widget>(const SizedBox());

String _said(Object error) {
  try {
    return '$error';
  } on Object {
    return '';
  }
}

@pragma('vm:never-inline')
@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
void failHere() => throw StateError('No customer $person');

void main() {
  final texts = <String, String>{'trace: of main': '${StackTrace.current}'};
  WidgetsFlutterBinding.ensureInitialized();
  runApp(ValueListenableBuilder(valueListenable: _shown, builder: (_, tree, _) => isBare(tree) ? tree : MaterialApp(home: Scaffold(body: tree))));
  unawaited(() async {
    for (final MapEntry(key: name, value: work) in provocations.entries) {
      Zone.root.print('SHAPE $name');
      final error = await errorOf(work);
      if (error != null) texts[name] = _said(error);
    }
    String now = '';
    void hear(Object error) => texts.putIfAbsent(now, () => _said(error));
    FlutterError.onError = (details) => hear(details.exception);
    PlatformDispatcher.instance.onError = (error, _) {
      hear(error);
      return true;
    };
    for (final MapEntry(key: name, value: tree) in trees.entries) {
      now = 'tree: $name';
      Zone.root.print('SHAPE $now');
      runZonedGuarded(() => _shown.value = tree(), (error, _) => hear(error));
      await Future<void>.delayed(const Duration(milliseconds: 80));
      _shown.value = const SizedBox();
      await Future<void>.delayed(const Duration(milliseconds: 80));
    }
    try {
      failHere();
    } on Object catch (_, stack) {
      texts['trace: thrown'] = '$stack';
    }
    // What a page tells of an error that nobody took.
    final stop = platformHere().listenToPage((error) => texts['page: of a timer'] = '${error.message}\n${error.file} ${error.line} ${error.column}\n${error.stack}');
    if (kIsWeb) Zone.root.run(() => Timer.run(failHere));
    await Future<void>.delayed(const Duration(milliseconds: 200));
    stop();
    await platformHere().send(HttpAsk('POST', Uri.parse(_address), body: [utf8.encode(jsonEncode(texts))]));
  }());
}
