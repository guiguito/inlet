import 'dart:async';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'page.dart';

/// Values the team changes without a release. Publish `greeting` (text), `shop_open` (boolean) and `max_items` (number) in the config
/// database, then press Refresh.
class ConfigScreen extends StatefulWidget {
  const ConfigScreen({super.key});

  @override
  State<ConfigScreen> createState() => _ConfigScreenState();
}

class _ConfigScreenState extends State<ConfigScreen> {
  String _said = '';

  Future<void> _refresh() async {
    final ok = await Inlet.config.refresh();
    if (mounted) setState(() => _said = ok ? 'Fetched.' : 'Nothing was fetched.');
  }

  Widget _value(String key, Object? value) {
    final details = Inlet.config.getDetails(key);
    return ListTile(title: Text('$key: $value'), subtitle: Text('from ${details.source.code}'));
  }

  @override
  Widget build(BuildContext context) => Screen(
    title: 'Config',
      intro: 'Values the team can change',
    children: [
      // A live parameter changes here as it is published, and the others at the next launch or at "Activate".
      ValueListenableBuilder(
        valueListenable: Inlet.config.values,
        builder: (context, values, _) => Column(
          children: [
            _value('greeting', Inlet.config.getString('greeting')),
            _value('shop_open', Inlet.config.getBoolean('shop_open')),
            _value('max_items', Inlet.config.getInt('max_items', 3)),
          ],
        ),
      ),
      OutlinedButton(onPressed: _refresh, child: const Text('Refresh')),
      OutlinedButton(
        onPressed: () => setState(() => _said = 'Activated: ${Inlet.config.activate().length} changed.'),
        child: const Text('Activate'),
      ),
      if (_said.isNotEmpty) Semantics(liveRegion: true, child: Text(_said)),
    ],
  );
}
