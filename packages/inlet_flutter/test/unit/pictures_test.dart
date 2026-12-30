import 'dart:async';
import 'dart:math';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/feedback/pictures.dart';

Future<ui.Image> noise(int width, int height) {
  final random = Random(1);
  final pixels = Uint8List.fromList([for (var i = 0; i < width * height * 4; i += 1) i % 4 == 3 ? 255 : random.nextInt(256)]);
  final done = Completer<ui.Image>();
  ui.decodeImageFromPixels(pixels, width, height, ui.PixelFormat.rgba8888, done.complete);
  return done.future;
}

Future<ui.Image> plain(int width, int height) {
  final recorder = ui.PictureRecorder();
  ui.Canvas(recorder).drawColor(const ui.Color(0xFF336699), ui.BlendMode.src);
  final picture = recorder.endRecording();
  return picture.toImage(width, height).whenComplete(picture.dispose);
}

Future<(int, int)> sizeOf(Uint8List png) async {
  final codec = await ui.instantiateImageCodec(png);
  final image = (await codec.getNextFrame()).image;
  final size = (image.width, image.height);
  image.dispose();
  codec.dispose();
  return size;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a picture of 7680 by 4320 fits the pixels', () async {
    final image = await plain(7680, 4320);
    final png = await fitPicture(image, mostBytes: 10 * 1024 * 1024, mostPixels: 25000000);
    final (width, height) = await sizeOf(png!);
    expect(width * height, lessThanOrEqualTo(25000000));
    expect(width * height, greaterThan(24000000));
    expect(width / height, closeTo(16 / 9, 0.01));
    image.dispose();
  });

  test('one of too many bytes is made smaller until it fits, and one that never does is none', () async {
    final image = await noise(400, 400);
    final png = await fitPicture(image, mostBytes: 50000, mostPixels: 25000000);
    expect(png!.length, lessThanOrEqualTo(50000));
    expect((await sizeOf(png)).$1, inInclusiveRange(50, 150));
    expect(await fitPicture(image, mostBytes: 10, mostPixels: 25000000), isNull);
    image.dispose();
  });

  test('the owner disposes it while it is encoded, and nothing of ours is left open', () async {
    final image = await noise(200, 200);
    final fitting = fitPicture(image, mostBytes: 30000, mostPixels: 25000000);
    image.dispose();
    expect(await fitting, isNotNull);
    expect(image.debugGetOpenHandleStackTraces(), isEmpty);
    expect(await fitPicture(image, mostBytes: 30000, mostPixels: 25000000), isNull);
  });
}
