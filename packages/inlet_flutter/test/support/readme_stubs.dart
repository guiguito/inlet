// What the snippets of the README take for granted: the application's own names, and those of the packages it names, which this
// one does not depend on. `readme_test.dart` copies it beside the snippets.
import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

export 'dart:async';
export 'dart:convert';

class MyApp extends StatelessWidget {
  const MyApp({super.key});

  @override
  Widget build(BuildContext context) => const SizedBox();
}

class Shop extends StatelessWidget {
  const Shop({super.key});

  @override
  Widget build(BuildContext context) => const SizedBox();
}

Future<String?> askMyBackend() async => null;
Future<void> loadSettings() async {}
Future<void> importCart(Object file) async {}
final Object file = Object();
void openLink(Uri address) {}
void answered(bool yes) {}
Future<bool?> keptAnswer() async => null;

class Thread extends StatelessWidget {
  const Thread({super.key, required this.id});

  final String id;

  @override
  Widget build(BuildContext context) => const SizedBox();
}

class ConversationScreen extends StatelessWidget {
  const ConversationScreen({super.key, required this.id});

  final String id;

  @override
  Widget build(BuildContext context) => const SizedBox();
}
void sayThatItDidNotArrive() {}
void work(Object? argument) {}
const Object? argument = null;

const ratingId = 'rating', goodId = 'good', wordsId = 'words', questionId = 'picture';
final screenKey = GlobalKey();

/// Those of a conversation screen.
const now = ConversationSnapshot(canRate: true);
Conversation get conversation => Inlet.support.conversation('cnv_1');
const attachment = ClientAttachment(id: 'att_1', name: 'a picture');

// package:package_info_plus
class PackageInfo {
  const PackageInfo();
  static Future<PackageInfo> fromPlatform() async => const PackageInfo();
  String get version => '1.4.0';
  String get buildNumber => '87';
  String get packageName => 'com.example.shop';
}

// package:image_picker
enum ImageSource { gallery }

class Picked {
  Future<Never> readAsBytes() => Future.error(StateError('No picture in a test.'));
}

class ImagePicker {
  Future<Picked?> pickImage({required ImageSource source, double? maxWidth, int? imageQuality}) async => null;
}

// package:file_picker
enum FileType { image }

class FilePicker {
  static Future<Picked?> pickFile({required FileType type}) async => null;
}

// package:url_launcher
enum LaunchMode { externalApplication }

Future<bool> launchUrl(Uri address, {LaunchMode? mode}) async => true;

// package:http
const http = Http();
const mySession = <String, String>{};

class Http {
  const Http();
  Future<({int statusCode, String body})> post(Uri address, {Map<String, String>? headers}) async => (statusCode: 401, body: '');
}
