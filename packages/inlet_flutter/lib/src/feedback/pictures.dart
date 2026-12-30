// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// A picture made ready to send (FL-081), for feedback and support.
library;

import 'dart:math';
import 'dart:typed_data';
import 'dart:ui' as ui;

/// [image] as a PNG of at most [mostBytes] and [mostPixels], made smaller until it is both. Null when there is none: a disposed
/// image, or one that will not fit however small. The owner keeps [image] and may dispose it as soon as this is called; the
/// encoding is the engine's work, off the main isolate.
Future<Uint8List?> fitPicture(ui.Image image, {required int mostBytes, required int mostPixels}) async {
  final ui.Image mine;
  try {
    mine = image.clone();
  } on Object {
    return null;
  }
  try {
    final w = mine.width, h = mine.height;
    var scale = min(1.0, sqrt(mostPixels / (w * h)));
    while (true) {
      final width = max(1, (w * scale).floor()), height = max(1, (h * scale).floor());
      final png = await _png(mine, width, height);
      if (png == null) return null;
      if (png.length <= mostBytes && width * height <= mostPixels) return png;
      if (width == 1 && height == 1) return null;
      scale *= (sqrt(mostBytes / png.length) * 0.95).clamp(0.1, 0.9);
    }
  } on Object {
    return null;
  } finally {
    mine.dispose();
  }
}

/// The type of the bytes of a picture, by their beginning, or nothing.
String sniffMediaType(Uint8List bytes) {
  bool starts(List<int> head, [int at = 0]) => bytes.length >= at + head.length && Iterable<int>.generate(head.length).every((i) => bytes[at + i] == head[i]);
  if (starts(const [0x89, 0x50, 0x4E, 0x47])) return 'image/png';
  if (starts(const [0xFF, 0xD8, 0xFF])) return 'image/jpeg';
  if (starts(const [0x52, 0x49, 0x46, 0x46]) && starts(const [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return '';
}

Future<Uint8List?> _png(ui.Image source, int width, int height) async {
  var made = source;
  if (width != source.width || height != source.height) {
    final recorder = ui.PictureRecorder();
    ui.Canvas(recorder).drawImageRect(
      source,
      ui.Rect.fromLTWH(0, 0, source.width.toDouble(), source.height.toDouble()),
      ui.Rect.fromLTWH(0, 0, width.toDouble(), height.toDouble()),
      ui.Paint()..filterQuality = ui.FilterQuality.medium,
    );
    final picture = recorder.endRecording();
    try {
      made = await picture.toImage(width, height);
    } finally {
      picture.dispose();
    }
  }
  try {
    return (await made.toByteData(format: ui.ImageByteFormat.png))?.buffer.asUint8List();
  } finally {
    if (made != source) made.dispose();
  }
}
