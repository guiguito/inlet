import 'package:flutter/material.dart';

import 'app.dart';
import 'settings.dart';
import 'start.dart';

void main() {
  final settings = Settings.load();
  if (settings.isSet) {
    try {
      startInlet(settings, app: () => runApp(ExampleApp(settings)));
      return;
    } on ArgumentError {
      // A debug build refuses a wrong key or ID: the first screen asks again.
    }
  }
  runApp(ExampleApp(settings, asksFirst: true));
}
