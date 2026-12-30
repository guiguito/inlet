import 'dart:async';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'app.dart';
import 'kept_io.dart' if (dart.library.js_interop) 'kept_web.dart' as kept;
import 'page.dart';
import 'private.dart';
import 'settings.dart';
import 'start.dart';

/// Where this example sends. Your application has these in its code.
class ConnectScreen extends StatefulWidget {
  const ConnectScreen(this.settings, {super.key, this.isFirst = false});

  final Settings settings;
  final bool isFirst;

  @override
  State<ConnectScreen> createState() => _ConnectScreenState();
}

class _ConnectScreenState extends State<ConnectScreen> {
  static const _labels = {
    'baseUrl': 'Address of your Inlet',
    'key': 'Publishable key (ipk_…)',
    'crash': 'Crash database (cdb_…), optional',
    'analytics': 'Analytics database (adb_…), optional',
    'config': 'Config database (cfg_…), optional',
    'feedback': 'Feedback database (fdb_…), optional',
    'support': 'Support database (sup_…), optional',
  };

  late final _fields = {for (final field in Settings.fields) field: PrivateController(widget.settings[field])};
  String? _problem;

  @override
  void dispose() {
    for (final field in _fields.values) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _start() async {
    for (final MapEntry(:key, :value) in _fields.entries) {
      widget.settings[key] = value.text;
    }
    if (!widget.settings.isSet) return setState(() => _problem = 'The address and the key are needed.');
    final navigator = Navigator.of(context);
    widget.settings.save();
    // In a browser, `init` must run before there is a binding.
    if (kept.canReload) return kept.reload();
    await Inlet.close();
    try {
      startInlet(widget.settings);
    } on ArgumentError catch (error) {
      // Debug builds say what is wrong; the others only print it.
      if (mounted) setState(() => _problem = '${error.message}');
      return;
    }
    unawaited(navigator.pushAndRemoveUntil(MaterialPageRoute<void>(builder: (_) => HomeScreen(widget.settings)), (_) => false));
  }

  @override
  Widget build(BuildContext context) => Screen(
    title: widget.isFirst ? 'Connect' : 'Databases',
    intro: 'Where this example sends',
    children: [
      const Text('Both are on the Integrate tab of each database. What you type is kept on this device.'),
      for (final field in Settings.fields)
        Field(
          _labels[field] ?? field,
          TextField(
            controller: _fields[field],
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: field == 'baseUrl' ? TextInputType.url : TextInputType.text,
            decoration: const InputDecoration(border: OutlineInputBorder()),
          ),
        ),
      if (_problem case final problem?) Text(problem, style: TextStyle(color: Theme.of(context).colorScheme.error)),
      FilledButton(onPressed: _start, child: const Text('Save and start')),
    ],
  );
}
