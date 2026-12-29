import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import '../support/app.dart';
import '../support/harness.dart' show Harness;
import '../support/support_server.dart';

final opened = <Uri>[];
void openLink(Uri address) => opened.add(address);

// --- As in the README, which the first test compares
class ConversationScreen extends StatefulWidget {
  // The key makes another conversation another screen.
  ConversationScreen({required this.id}) : super(key: ValueKey(id));

  final String id;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  late final conversation = Inlet.support.conversation(widget.id);

  @override
  void dispose() {
    conversation.release(); // takes back the pictures that were not sent
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // Not covered by another route, nor in a tab that is not shown.
    final isShown = (ModalRoute.isCurrentOf(context) ?? true) && Visibility.of(context);
    return ValueListenableBuilder(
      valueListenable: isShown ? conversation.snapshot : AlwaysStoppedAnimation(conversation.snapshot.value),
      builder: (context, now, _) {
        if (isShown) conversation.markRead(); // the team sees that the reply was read
        return ListView.builder(
          itemCount: now.entries.length,
          itemBuilder: (context, index) => switch (now.entries[index]) {
            SentEntry(:final markdown?) => Text.rich(replySpan(markdown, onLink: openLink)),
            SentEntry(:final text) => Text(text),
            PendingEntry(:final text, reason: null) => Text('$text (sending)'),
            PendingEntry(:final text) => Text('$text (not sent)'),
          },
        );
      },
    );
  }
}
// ---

void main() {
  test('it is the screen of the README', () {
    final source = File('test/unit/support_screen_test.dart').readAsStringSync().split('// ---');
    final screen = source[1].substring(source[1].indexOf('\n')).trim();
    expect(screen, startsWith('class ConversationScreen'));
    expect(File('README.md').readAsStringSync(), contains(screen));
  });

  testWidgets('the screen asks while it is shown, and not under another route, nor in a tab that is not', (tester) async {
    Harness.show();
    final app = App();
    final server = SupportServer(app);
    Future<int> readsIn(Duration time) async {
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      final before = server.reads;
      await tester.runAsync(() => app.clock.pass(time));
      await tester.pump();
      return server.reads - before;
    }
    const minute = Duration(minutes: 1);
    await tester.runAsync(() {
      app.support(const SupportOptions(databaseId: 'sup_one'));
      return settle();
    });
    Inlet.support.openConversation(text: 'Hello');
    await tester.runAsync(() => app.clock.pass(const Duration(seconds: 1)));
    final id = Inlet.support.snapshot.value.conversations.single.id;
    final navigator = GlobalKey<NavigatorState>();
    final tab = ValueNotifier(0);
    PageRoute<void> page(Widget child) => PageRouteBuilder(pageBuilder: (_, _, _) => child);
    await tester.pumpWidget(Directionality(textDirection: TextDirection.ltr, child: Navigator(
      key: navigator,
      onGenerateRoute: (_) => page(ValueListenableBuilder(
        valueListenable: tab,
        builder: (_, index, _) => IndexedStack(index: index, children: [ConversationScreen(id: id), const SizedBox()]),
      )),
    )));
    expect(await readsIn(minute), greaterThan(8));
    server.reply(id, 'see [this](https://a.example)');
    await readsIn(const Duration(seconds: 6));
    await tester.tap(find.text('this'));
    expect([opened.length, server.conversations.single.read], [1, 2]);
    tab.value = 1;
    expect(await readsIn(minute), 0);
    tab.value = 0;
    expect(await readsIn(minute), greaterThan(8));
    navigator.currentState!.push(page(const SizedBox())).ignore();
    expect(await readsIn(minute), 0);
    navigator.currentState!.pop();
    expect(await readsIn(minute), greaterThan(8));
    await tester.pumpWidget(const SizedBox());
    expect(await readsIn(minute), 0);
  });

  testWidgets('another ID is another conversation, and of many replies those in sight are read', (tester) async {
    Harness.show();
    final app = App();
    final server = SupportServer(app);
    await tester.runAsync(() async {
      app.support(const SupportOptions(databaseId: 'sup_one'));
      await settle();
      Inlet.support
        ..openConversation(text: 'one')
        ..openConversation(text: 'two');
      await app.clock.pass(const Duration(seconds: 3));
    });
    final [two, one] = Inlet.support.snapshot.value.conversations;
    Future<void> show(String id) async {
      await tester.pumpWidget(Directionality(textDirection: TextDirection.ltr, child: ConversationScreen(id: id)));
      await tester.runAsync(() => app.clock.pass(const Duration(seconds: 6)));
      await tester.pump();
    }
    await show(one.id);
    expect(find.text('one'), findsOneWidget);
    for (var i = 0; i < 300; i += 1) {
      server.reply(two.id, 'reply $i');
    }
    await show(two.id);
    expect([find.text('one').evaluate().length, find.text('two').evaluate().length], [0, 1]);
    expect(find.byType(Text).evaluate().length, inInclusiveRange(10, 100));
    await tester.pumpWidget(const SizedBox());
  });
}
