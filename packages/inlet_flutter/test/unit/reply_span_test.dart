import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/src/support/reply_span.dart';

import '../support/examples.dart';

/// As `inlet-godot` writes what was read, whose examples both follow.
String bbcode(String markdown) => parseReply(markdown).map((block) {
  final shown = [for (final part in block.parts) inline(part)];
  return switch (block.kind) {
    ReplyKind.paragraph || ReplyKind.code => shown.single,
    ReplyKind.quote => '[indent]${shown.single}[/indent]',
    ReplyKind.list => '[indent]${shown.map((one) => '• ${one.replaceAll('\n', '\n  ')}').join('\n')}[/indent]',
    ReplyKind.numbered => '[indent]${shown.indexed.map((one) => '${one.$1 + 1}. ${one.$2.replaceAll('\n', '\n  ')}').join('\n')}[/indent]',
  };
}).join('\n\n');

String escaped(String text) => text.replaceAllMapped(RegExp(r'[\[\]]'), (found) => found[0] == '[' ? '[lb]' : '[rb]');

String inline(List<ReplyInline> parts) => parts.map((part) => switch (part) {
  ReplyText(:final text, isCode: true) => '[code]${escaped(text)}[/code]',
  ReplyText(:final text) => escaped(text),
  ReplyMark(:final children, :final isBold) => isBold ? '[b]${inline(children)}[/b]' : '[i]${inline(children)}[/i]',
  ReplyLink(:final children, :final written) => '[url=${written.replaceAll('[', '%5B').replaceAll(']', '%5D').replaceAll('"', '%22').replaceAll("'", '%27').replaceAll(r'\', '%5C')}]${inline(children)}[/url]',
}).join();

Widget page(String markdown, {void Function(Uri)? onLink, double scale = 1}) => WidgetsApp(
  color: const Color(0xFF000000),
  textStyle: const TextStyle(fontSize: 14, color: Color(0xFF000000)),
  pageRouteBuilder: <T>(settings, builder) => PageRouteBuilder<T>(settings: settings, pageBuilder: (context, _, _) => builder(context)),
  home: MediaQuery(
    data: MediaQueryData(textScaler: TextScaler.linear(scale)),
    child: Align(alignment: Alignment.topLeft, child: Text.rich(replySpan(markdown, onLink: onLink))),
  ),
);

void main() {
  test('it reads as the other SDKs do', () {
    final cases = examples('markdown');
    expect(cases.length, greaterThan(100));
    for (final one in cases) {
      expect(bbcode(one.input! as String), one.output, reason: '${one.name}: ${jsonEncode(one.input)}');
    }
  });

  test('its time grows with the length alone', () {
    const many = 60000;
    for (final what in ['*', '_', '**a ', '[', '](', '`', '`a``', '[a](https://a.example) ', '[a](', '(', r'\', '> ', '- a\n', '```\n', '``` x\n', '1. ', ' ', '***a', '\n', '[**a', '*a* ']) {
      final text = what * (many ~/ what.length);
      final watch = Stopwatch()..start();
      replySpan(text, onLink: (_) {});
      expect(watch.elapsedMilliseconds, lessThan(400), reason: jsonEncode(what));
    }
  });

  testWidgets('it draws no picture, opens no link but http, https and mailto, and lets no text turn around', (tester) async {
    final opened = <Uri>[];
    await tester.pumpWidget(page(
      '![x](https://a.example/x.png) [bad](javascript:alert) [file](file:///etc/passwd) [mail](mailto:a@b.co) **[bold](https://b.example)**\u202Emoc.elgoog',
      onLink: opened.add,
    ));
    expect(find.byType(Image), findsNothing);
    final text = tester.widget<RichText>(find.byType(RichText).first).text.toPlainText();
    expect(text, contains('[bad](javascript:alert)'));
    expect(text, contains('[file](file:///etc/passwd)'));
    expect(text, isNot(contains('\u202E')));
    for (final words in ['x', 'mail', 'bold']) {
      await tester.tap(find.text(words));
    }
    expect(opened.map((one) => '$one'), ['https://a.example/x.png', 'mailto:a@b.co', 'https://b.example']);
    final bold = tester.widget<Text>(find.text('bold')).textSpan! as TextSpan;
    expect([bold.style?.fontWeight, bold.style?.decoration], [FontWeight.bold, TextDecoration.underline]);
  });

  testWidgets('a link takes the keyboard and a screen reader, and is as large as the text around it', (tester) async {
    final semantics = tester.ensureSemantics();
    final opened = <Uri>[];
    await tester.pumpWidget(page('see [this](https://a.example) or [that](https://b.example) now', onLink: opened.add, scale: 2));
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    expect(opened, hasLength(1));
    expect(tester.getSemantics(find.text('this')), isSemantics(isLink: true, hasTapAction: true, isFocusable: true, label: 'this'));
    expect(tester.getSemantics(find.text('that')), isSemantics(isLink: true, label: 'that'));
    final height = tester.getRect(find.text('this')).height;
    await tester.pumpWidget(page('this', scale: 2));
    expect(height, closeTo(tester.getSize(find.byType(RichText).first).height, 1));
    semantics.dispose();
  });

  testWidgets('without onLink an address is written, and past a hundred links too', (tester) async {
    expect(replySpan('[here](https://a.example), [https://b.example](https://b.example), [c@d.e](mailto:c@d.e)').toPlainText(),
        'here (https://a.example), https://b.example, c@d.e');
    expect(replySpan('> a\n> b\n\n1. x\n2. y\n\n`code`').toPlainText(), '> a\n> b\n\n1. x\n2. y\n\ncode');
    await tester.pumpWidget(page('[a](https://a.example) ' * 300, onLink: (_) {}));
    expect(find.byType(FocusableActionDetector), findsNWidgets(100));
  });

}
