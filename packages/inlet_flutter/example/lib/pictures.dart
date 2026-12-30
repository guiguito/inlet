import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

/// The bytes of a picture of the person's, or null. A test puts its own here.
Future<Uint8List?> Function() pickPicture = () async {
  final picture = await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 2000, imageQuality: 85);
  return picture?.readAsBytes();
};

/// A picture is shown before anything of it leaves: null when the person takes it back.
Future<Uint8List?> pickAndShow(BuildContext context) async {
  final Uint8List? bytes;
  try {
    bytes = await pickPicture();
  } on Object {
    return null; // The person refused the library, or the device has none.
  }
  if (bytes == null || !context.mounted) return null;
  final picture = bytes;
  final send = await showDialog<bool>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('This picture?'),
      scrollable: true,
      content: Image.memory(picture, height: 240, semanticLabel: 'The picture you chose'),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
        FilledButton(autofocus: true, onPressed: () => Navigator.of(context).pop(true), child: const Text('Add')),
      ],
    ),
  );
  return send == true ? picture : null;
}
