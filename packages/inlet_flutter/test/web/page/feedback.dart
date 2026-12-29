import 'dart:async';
import 'dart:ui' as ui;

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

/// A form answered with a picture of the application, in a page. With [later], nothing but what the page before left is sent.
Future<void> feedback(String url, {required bool later, required void Function(Map<String, Object?>) tell}) async {
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    feedback: const FeedbackOptions(databaseId: 'fdb_web'),
    app: () => runApp(const SizedBox()),
  );
  if (later) {
    await Inlet.feedback.getForm();
    await Inlet.flush();
    return tell({'flushed': true});
  }
  final session = (await Inlet.feedback.createSession()).value!;
  session.setAnswer('words', {'value': 'from a page'});
  final recorder = ui.PictureRecorder();
  final canvas = ui.Canvas(recorder);
  for (var i = 0; i < 200; i += 1) {
    canvas.drawCircle(ui.Offset(i * 5.0, i * 3.0), 60, ui.Paint()..color = ui.Color(0xFF000000 | i * 80000));
  }
  final image = await recorder.endRecording().toImage(1200, 800);
  final adding = session.addScreenshot('shot', image);
  image.dispose();
  final added = await adding;
  final result = await session.submit();
  tell({'added': added.error?.code, 'status': result.status.name});
}
