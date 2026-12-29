import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

/// An application that goes wrong in a timer, in a future, in a build and at a click, with a person's words. With [app], it makes its
/// binding there, as one does that awaits something.
Future<void> crashes(String url, {required bool hasApp, required void Function(Map<String, Object?>) tell}) async {
  Future<void> run() async {
    WidgetsFlutterBinding.ensureInitialized();
    runApp(Directionality(
      textDirection: TextDirection.ltr,
      child: Stack(fit: StackFit.expand, children: [
        Builder(builder: (_) => throw UnsupportedError('Alice cannot be drawn')),
        GestureDetector(behavior: HitTestBehavior.opaque, onTap: () => throw RangeError('Alice clicked')),
      ]),
    ));
    Timer(const Duration(milliseconds: 300), () => throw StateError('Alice waited'));
    unawaited(Future<void>.delayed(const Duration(milliseconds: 600), () => throw const FormatException('Alice')));
  }

  final dropped = <String>[], messages = <String>[];
  Inlet.crash.dropped.listen((one) => dropped.add('${one.reason.code} ${one.detail}'));
  Inlet.debugMessages.listen((one) => messages.add('$one'));
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    crash: const CrashOptions(databaseId: 'cdb_one'),
    app: hasApp ? run : null,
  );
  if (!hasApp) unawaited(run());
  await Future<void>.delayed(const Duration(seconds: 1));
  tell({'ready': true});
  await Future<void>.delayed(const Duration(seconds: 2));
  tell({'dropped': dropped, 'messages': messages});
}
