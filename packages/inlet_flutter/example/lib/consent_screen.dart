import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'page.dart';
import 'settings.dart';
import 'start.dart';

/// Ask before counting. The answer is kept by the application, and given again at every start (see `startInlet`).
class ConsentScreen extends StatefulWidget {
  const ConsentScreen(this.settings, {super.key});

  final Settings settings;

  @override
  State<ConsentScreen> createState() => _ConsentScreenState();
}

class _ConsentScreenState extends State<ConsentScreen> {
  String _said = '';

  void _answer(bool yes) {
    widget.settings
      ..agreed = yes
      ..save();
    applyConsent(yes);
    setState(() => _said = yes ? '' : 'The installation and what waited with it are deleted.');
  }

  @override
  Widget build(BuildContext context) {
    final id = Inlet.analytics.getInstallationId();
    return Screen(
      title: 'Consent',
      intro: 'Before anything is counted',
      children: [
        const Text('May this application count how it is used, with a random ID kept on this device?'),
        FilledButton(onPressed: () => _answer(true), child: const Text('Yes, count me')),
        OutlinedButton(onPressed: () => _answer(false), child: const Text('No, and forget me')),
        Semantics(
          liveRegion: true,
          child: Text(id == null ? 'Not counting. $_said' : 'Counting. Installation $id'),
        ),
        const Heading('Events'),
        OutlinedButton(
          onPressed: () {
            Inlet.analytics.track('level_done', category: 'game', params: {'level': 3, 'won': true});
            setState(() => _said = 'Tracked level_done.');
          },
          child: const Text('Track level_done'),
        ),
        OutlinedButton(onPressed: () => Inlet.analytics.screen('shop'), child: const Text('Say the shop is seen')),
        OutlinedButton(onPressed: () => Inlet.analytics.flush(), child: const Text('Send now')),
      ],
    );
  }
}
