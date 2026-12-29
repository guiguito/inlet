import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

/// The conversations of a person in a tab, told as they change. With [writes], one is opened first.
void support(String url, {required bool writes, required void Function(Map<String, Object?>) tell}) {
  Inlet.init(
    baseUrl: url,
    publishableKey: 'ipk_x',
    release: const InletRelease('1.0.0'),
    support: const SupportOptions(databaseId: 'sup_web'),
    app: () => runApp(const SizedBox()),
  );
  final messages = <String>[];
  Inlet.debugMessages.listen((message) => messages.add(message.text));
  if (writes) Inlet.support.openConversation(text: 'from a page');
  final snapshot = Inlet.support.snapshot;
  snapshot.addListener(() {
    final now = snapshot.value;
    if (now.conversations.any((one) => one.number > 0)) tell({'subject': now.conversations.single.subject, 'unread': now.unread, 'status': now.status.code, 'messages': messages});
  });
}
