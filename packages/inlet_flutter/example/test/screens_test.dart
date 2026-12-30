import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_example/app.dart';
import 'package:inlet_example/config_screen.dart';
import 'package:inlet_example/connect_screen.dart';
import 'package:inlet_example/consent_screen.dart';
import 'package:inlet_example/errors_screen.dart';
import 'package:inlet_example/form_screen.dart';
import 'package:inlet_example/log_screen.dart';
import 'package:inlet_example/pictures.dart';
import 'package:inlet_example/settings.dart';
import 'package:inlet_example/start.dart';
import 'package:inlet_example/support_screen.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:inlet_flutter/src/core/platform.dart';
import 'package:package_info_plus/package_info_plus.dart';

// The package's own fake device and Inlets in memory.
import '../../test/support/app.dart';
import '../../test/support/feedback_server.dart';
import '../../test/support/support_server.dart';

/// The smallest screen, at twice the text size, is where things are cut.
const _small = Size(360, 640);

/// A real picture: a guideline that looks at the pixels decodes it.
final _png = File('web/icons/Icon-192.png').readAsBytesSync();

/// Nothing a test chooses is kept in the folder of whoever runs it.
class _Settings extends Settings {
  _Settings() : super({'baseUrl': 'https://inlet.example', 'key': 'ipk_x', 'analytics': 'adb_one', 'config': 'cfg_one', 'feedback': 'fdb_one', 'support': 'sup_one', 'crash': 'cdb_one'});

  @override
  void save() {}
}

Map<String, Object?> _everyType() => {
  'feedbackDatabaseId': 'fdb_one', 'formVersionId': 'fv_1', 'formVersion': 1, 'publishedAt': '2026-12-01T00:00:00Z',
  'pages': [
    {'id': 'pg_1', 'elements': [
      {'id': 't', 'type': 'title', 'text': 'Tell us what you think'},
      {'id': 's', 'type': 'subtitle', 'text': 'It takes a minute'},
      {'id': 'b', 'type': 'body_text', 'text': 'Nothing is sent before you press Send.'},
      {'id': 'rate', 'type': 'choice', 'label': 'How was it?', 'required': true, 'selection': 'single', 'optionKind': 'emoji',
        'options': [{'id': 'good', 'label': 'Good', 'emoji': '🙂'}, {'id': 'bad', 'label': 'Bad', 'emoji': '🙁'}]},
      {'id': 'parts', 'type': 'choice', 'label': 'Which parts did you use, of those the team made this year?', 'selection': 'multi',
        'options': [{'id': 'a', 'label': 'The map of the whole world'}, {'id': 'z', 'label': 'Search'}]},
    ]},
    {'id': 'pg_2', 'elements': [
      {'id': 'words', 'type': 'text', 'label': 'Your words', 'helperText': 'As many as you like', 'placeholder': 'Write here', 'maxLength': 200, 'multiline': true},
      {'id': 'mail', 'type': 'email', 'label': 'Your address'},
      {'id': 'shot', 'type': 'screenshot', 'label': 'A picture', 'maxCount': 2, 'maxFileBytes': 1000000, 'acceptedMediaTypes': ['image/png']},
    ]},
  ],
};

/// The example, started as its `main` starts it, on a device in memory beside an Inlet in memory.
final class _Run {
  _Run(this.tester);

  final WidgetTester tester;
  final app = App();
  late final feedback = FeedbackServer(app, form: _everyType());
  late final support = SupportServer(app);

  Future<void> start() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PackageInfo.setMockInitialValues(appName: 'x', packageName: 'com.example.inlet_example', version: '1.0.0', buildNumber: '1', buildSignature: '');
    final (forms, people, config) = (feedback.serve, support.serve, app.platform.answer!);
    app.platform.answer = (HttpAsk ask) {
      final path = ask.url.path;
      if (path == '/v1/health') return jsonAnswer(200, {'capabilities': ['analytics', 'config', 'support']});
      if (path.contains('sup_')) return people(ask);
      if (path.endsWith('/fetch') || path.endsWith('/batch')) return config(ask);
      return forms(ask);
    };
    startInlet(_Settings()..agreed = true);
    await wait();
  }

  /// Lets what the SDK does end: what waits for no time, and its own timers.
  Future<void> wait() async {
    for (var i = 0; i < 3; i += 1) {
      await tester.runAsync(() => app.clock.pass(const Duration(seconds: 2)));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
    }
  }

  Future<void> show(Widget screen, {Brightness brightness = Brightness.light, double scale = 1, Size size = const Size(800, 600)}) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = size;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      theme: ExampleApp.theme(brightness),
      builder: (context, child) => MediaQuery(data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(scale)), child: child!),
      home: screen,
    ));
    await wait();
  }

  Future<void> end() async {
    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(() => Inlet.close().timeout(const Duration(seconds: 1), onTimeout: () {}));
    app.kill();
  }
}

Map<String, Widget Function()> _screens(Settings settings) => {
  'home': () => HomeScreen(settings),
  'connect': () => ConnectScreen(settings),
  'consent': () => ConsentScreen(settings),
  'form': () => const FormScreen(),
  'support': () => const SupportScreen(),
  'config': () => const ConfigScreen(),
  'errors': () => const ErrorsScreen(),
  'log': () => const LogScreen(),
};

/// What Tab stops at. Of a group of radios it stops at one, and the arrows move within it; a tile is one stop.
Set<Element> _stops(WidgetTester tester) {
  final radios = find.byType(RadioListTile<String>).evaluate().toList();
  final tiles = find.byWidgetPredicate((widget) => widget is RadioListTile || widget is CheckboxListTile);
  return {
    ...find.byWidgetPredicate((widget) => widget is ButtonStyleButton || widget is TextField || widget is CheckboxListTile).evaluate(),
    ...find.byWidgetPredicate((widget) => widget is ListTile && widget.onTap != null).evaluate().where((one) => find.ancestor(of: find.byElementPredicate((e) => e == one), matching: tiles).evaluate().isEmpty),
    ...radios.take(1),
  };
}

Finder _button(String label) => find.ancestor(of: find.text(label), matching: find.byWidgetPredicate((widget) => widget is ButtonStyleButton));

Element? get _focused => FocusManager.instance.primaryFocus?.context as Element?;

/// Whether the focus is on [control], or within it.
bool _isOn(Element control) {
  final focused = _focused;
  if (focused == null) return false;
  var found = focused == control;
  focused.visitAncestorElements((one) {
    if (one == control) found = true;
    return !found;
  });
  return found;
}

/// Tab goes through the whole screen: every control is reached, what has the focus is in view, and the focus is never nowhere.
Future<void> _walk(WidgetTester tester, String screen) async {
  final missed = _stops(tester);
  for (var step = 0; step < 60 && missed.isNotEmpty; step += 1) {
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pumpAndSettle();
    final focused = _focused;
    expect(focused, isNotNull, reason: '$screen: focus lost after $step tabs');
    final rect = tester.getRect(find.byElementPredicate((one) => one == focused));
    expect(rect.center.dy, inInclusiveRange(0, tester.view.physicalSize.height), reason: '$screen: what has the focus is out of view');
    missed.removeWhere(_isOn);
  }
  expect(missed.map((one) => one.widget.toStringShort()), isEmpty, reason: '$screen: not reached by Tab');
}

/// The keyboard alone: Tab to [target], then [key].
Future<void> _press(WidgetTester tester, Finder target, [LogicalKeyboardKey key = LogicalKeyboardKey.enter]) async {
  for (var step = 0; step < 60; step += 1) {
    if (_isOn(tester.element(target))) {
      await tester.sendKeyEvent(key);
      await tester.pumpAndSettle();
      return;
    }
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pumpAndSettle();
  }
  fail('$target is not reached by Tab');
}

/// Every text drawn, those of `Words` included, which `find.byType` would pass over.
final _texts = find.byWidgetPredicate((widget) => widget is RichText, skipOffstage: false);

void _expectWhole(WidgetTester tester, String screen) {
  expect(tester.takeException(), isNull, reason: '$screen overflows');
  for (final paragraph in tester.renderObjectList<RenderParagraph>(_texts)) {
    expect(paragraph.didExceedMaxLines, isFalse, reason: '$screen cuts "${paragraph.text.toPlainText()}"');
  }
}

void main() {
  setUp(() {
    FocusManager.instance.highlightStrategy = FocusHighlightStrategy.alwaysTraditional;
    pickPicture = () async => _png;
  });

  for (final brightness in Brightness.values) {
    testWidgets('every screen has names for a screen reader, is gone through with Tab, and can be read ($brightness)', (tester) async {
      final semantics = tester.ensureSemantics();
      final run = _Run(tester);
      await run.start();
      for (final MapEntry(:key, :value) in _screens(_Settings()).entries) {
        await run.show(value(), brightness: brightness);
        await expectLater(tester, meetsGuideline(labeledTapTargetGuideline), reason: key);
        await expectLater(tester, meetsGuideline(androidTapTargetGuideline), reason: key);
        await expectLater(tester, meetsGuideline(textContrastGuideline), reason: key);
        await _walk(tester, key);
        await tester.pumpWidget(const SizedBox());
      }
      await run.end();
      semantics.dispose();
    });
  }

  testWidgets('nothing is cut at twice the text size on 360 pixels', (tester) async {
    final run = _Run(tester);
    await run.start();
    for (final MapEntry(:key, :value) in _screens(_Settings()).entries) {
      await run.show(value(), scale: 2, size: _small);
      _expectWhole(tester, key);
      await tester.pumpWidget(const SizedBox());
    }
    await run.end();
  });

  testWidgets('a form and a conversation by the keyboard alone, small and large, and no word of it in what diagnostics print', (tester) async {
    final run = _Run(tester);
    await run.start();
    final printed = <String>[];
    void look() => printed.add(tester.binding.rootElement!.toStringDeep());

    await run.show(const FormScreen(), scale: 2, size: _small);
    await _press(tester, find.byType(RadioListTile<String>).first, LogicalKeyboardKey.space);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown); // the other answer of the group
    await tester.pumpAndSettle();
    expect(_focused, isNotNull);
    await _press(tester, find.byType(CheckboxListTile).last, LogicalKeyboardKey.space);
    await _press(tester, _button('Next'));
    expect(_focused, isNotNull);
    expect(find.text('Page 2 of 2'), findsOneWidget);
    _expectWhole(tester, 'the second page');
    await tester.enterText(find.byType(TextField).first, 'zebra mountain');
    await tester.enterText(find.byType(TextField).last, 'quagga@example.com');
    await _press(tester, _button('Add a picture'));
    _expectWhole(tester, 'the picture shown before it leaves');
    expect(run.feedback.attachments, 0, reason: 'nothing leaves before the person has seen it');
    await _press(tester, _button('Add'));
    await run.wait();
    expect(run.feedback.attachments, 1);
    expect(_focused, isNotNull);
    await _walk(tester, 'the second page with a picture');
    look();
    await _press(tester, _button('Remove picture 1'));
    await run.wait();
    expect(_focused, isNotNull);
    await _press(tester, _button('Send'));
    await run.wait();
    expect(find.text('Thank you.'), findsOneWidget);
    expect(_focused?.widget.toStringShort(), isNot(contains('Scope')), reason: 'focus lost once sent');
    expect(run.feedback.stored.values.single.toString(), contains('zebra mountain'));
    look();

    await run.show(const SupportScreen());
    await tester.enterText(find.byType(TextField).at(0), 'walrus harbour');
    await tester.enterText(find.byType(TextField).at(1), 'okapi-42');
    await tester.enterText(find.byType(TextField).at(2), 'iut_narwhal.sig');
    look();
    await _press(tester, _button('Send'));
    await run.wait();
    await tester.pumpAndSettle();
    expect(find.text('Add a picture'), findsOneWidget, reason: 'the conversation is open');
    final id = run.support.conversations.single.id;
    run.support.reply(id, 'Try **lemur** [here](https://a.example)');
    await run.wait();
    await run.wait();
    await tester.enterText(find.byType(TextField).last, 'pelican dune');
    await _press(tester, _button('Add a picture'));
    await _press(tester, _button('Add'));
    expect(find.text('Remove picture 1'), findsOneWidget);
    await _walk(tester, 'the conversation');
    await expectLater(tester, meetsGuideline(textContrastGuideline));
    expect([for (final text in tester.widgetList<RichText>(_texts)) text.text.toPlainText()], anyElement(contains('lemur')), reason: 'the reply is shown');
    // The red and yellow of a text that has no style of the application around it.
    for (final text in tester.widgetList<RichText>(_texts)) {
      expect(text.text.style?.debugLabel ?? '', isNot(contains('fallback')));
    }
    look();
    await _press(tester, _button('Remove picture 1'));
    expect(_focused, isNotNull);
    final settings = _Settings()
      ..['key'] = 'ipk_ibis'
      ..['baseUrl'] = 'https://gazelle.example';
    await run.show(ConnectScreen(settings));
    look();
    await run.show(const LogScreen());
    look();
    await run.end();

    final all = printed.join('\n');
    for (final word in ['zebra', 'quagga', 'walrus', 'okapi', 'narwhal', 'lemur', 'pelican', 'ibis', 'gazelle']) {
      expect(all, isNot(contains(word)), reason: 'diagnostics hold a word that was typed');
    }
  });
}
