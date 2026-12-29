import 'dart:async';

import 'package:flutter/material.dart';

import 'config_screen.dart';
import 'connect_screen.dart';
import 'consent_screen.dart';
import 'errors_screen.dart';
import 'form_screen.dart';
import 'log_screen.dart';
import 'page.dart';
import 'settings.dart';
import 'support_screen.dart';

class ExampleApp extends StatelessWidget {
  const ExampleApp(this.settings, {super.key, this.asksFirst = false});

  final Settings settings;

  /// Nothing was typed yet, or it was refused.
  final bool asksFirst;

  static ThemeData theme(Brightness brightness) {
    final scheme = ColorScheme.fromSeed(seedColor: const Color(0xFF334155), brightness: brightness);
    // A frame round what has the focus, for who uses a keyboard.
    final frame = WidgetStateProperty.resolveWith<BorderSide?>((states) => states.contains(WidgetState.focused) ? BorderSide(color: scheme.onSurface, width: 3) : null);
    final style = ButtonStyle(side: frame, minimumSize: const WidgetStatePropertyAll(Size(64, 48)));
    return ThemeData(
      colorScheme: scheme,
      focusColor: scheme.primary.withValues(alpha: 0.24),
      filledButtonTheme: FilledButtonThemeData(style: style),
      outlinedButtonTheme: OutlinedButtonThemeData(style: style),
      textButtonTheme: TextButtonThemeData(style: style),
    );
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Inlet',
    theme: theme(Brightness.light),
    darkTheme: theme(Brightness.dark),
    home: asksFirst ? ConnectScreen(settings, isFirst: true) : HomeScreen(settings),
  );
}

class HomeScreen extends StatelessWidget {
  const HomeScreen(this.settings, {super.key});

  final Settings settings;

  @override
  Widget build(BuildContext context) {
    Widget to(String label, Widget Function() screen) => FilledButton.tonal(
      onPressed: () => unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => screen()))),
      child: Text(label),
    );
    return Screen(
      title: 'Inlet',
      intro: 'Every module of inlet_flutter',
      children: [
        to('Consent and events', () => ConsentScreen(settings)),
        to('Feedback form', () => const FormScreen()),
        to('Support', () => const SupportScreen()),
        to('Remote config', () => const ConfigScreen()),
        to('Errors', () => const ErrorsScreen()),
        to('What is sent and said', () => const LogScreen()),
        to('Address, key and databases', () => ConnectScreen(settings)),
      ],
    );
  }
}
