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

@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
void _importCart() => Inlet.crash.captureException(const FormatException('No cart'));

@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
String _exportCart() => Inlet.crash.captureException(const FormatException('No cart')).trim();

@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
int _pay(int? price) => price ?? (throw StateError('No price'));

// Not all that `_pay` is: of two functions with the same code, WebAssembly's compiler keeps one.
@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
int _refund(int? price) => -(price ?? (throw StateError('No price')));

/// The same words in two places, twice: captured without a trace, and thrown as an expression where nobody catches.
Future<void> places(String url, {required void Function(Map<String, Object?>) tell}) async {
  final price = int.tryParse(url);
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    crash: const CrashOptions(databaseId: 'cdb_one'),
    app: () {
      runApp(const SizedBox());
      _importCart();
      _exportCart();
      Timer(const Duration(milliseconds: 100), () => _pay(price));
      Timer(const Duration(milliseconds: 200), () => _refund(price));
    },
  );
  await Future<void>.delayed(const Duration(seconds: 2));
  tell({'ready': true});
}
