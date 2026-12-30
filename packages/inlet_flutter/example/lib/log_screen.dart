import 'package:flutter/material.dart';

import 'hooks.dart';
import 'page.dart';
import 'private.dart';

/// What the SDK sends, as `beforeSend` sees it, and what it says. A screen for your own debug builds: it holds what was typed.
class LogScreen extends StatelessWidget {
  const LogScreen({super.key});

  @override
  Widget build(BuildContext context) => Screen(
    title: 'Log',
      intro: 'What is sent and said, newest first',
    children: [
      OutlinedButton(onPressed: () => log.value = const [], child: const Text('Clear')),
      ValueListenableBuilder(
        valueListenable: log,
        builder: (context, lines, _) => Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 8,
          children: [
            if (lines.isEmpty) const Text('Nothing yet.'),
            for (final line in lines.reversed) Words(line.text, style: const TextStyle(fontFamily: 'monospace', fontSize: 12)),
          ],
        ),
      ),
    ],
  );
}
