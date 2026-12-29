import 'dart:async';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'kept_io.dart' if (dart.library.js_interop) 'kept_web.dart' as kept;
import 'page.dart';

/// One button for each kind of error. See them in your crash database, or on the "What is sent" screen.
class ErrorsScreen extends StatelessWidget {
  const ErrorsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    Widget button(String label, VoidCallback press) => OutlinedButton(onPressed: press, child: Text(label));
    return Screen(
      title: 'Errors',
      intro: 'Make an error, then look for it',
      children: [
        button('Throw in a button', () => throw StateError('The example threw in a button.')),
        button('Throw in a future', () => unawaited(Future<void>(() => throw StateError('The example threw in a future.')))),
        button('Throw in a timer', () => Timer(Duration.zero, () => throw StateError('The example threw in a timer.'))),
        button('Fail while drawing', () => unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const _BrokenScreen())))),
        button('Catch and report', () {
          try {
            int.parse('not a number');
          } on FormatException catch (error, stackTrace) {
            Inlet.crash.captureException(error, stackTrace: stackTrace, tags: {'step': 'import'});
          }
        }),
        button('Report a message', () => Inlet.crash.captureMessage('The sync took more than a minute.')),
        button('Report a native fault', () => Inlet.crash.captureReport({
          'kind': 'native',
          'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libexample.so'},
        })),
        if (kept.canEndProcess) ...[
          const Text('The next one ends the application at once, as a native crash does. At its next start it reports an unclean exit.'),
          button('End the process', kept.endProcess),
        ],
      ],
    );
  }
}

class _BrokenScreen extends StatelessWidget {
  const _BrokenScreen();

  @override
  Widget build(BuildContext context) => Screen(
    title: 'Broken',
    intro: 'This screen failed while it was drawn',
    children: [Builder(builder: (_) => throw StateError('The example failed while drawing.'))],
  );
}
