import 'dart:async';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'conversation_screen.dart';
import 'hooks.dart' as hooks;
import 'page.dart';
import 'private.dart';

/// The list of conversations, a first message, and signing in.
class SupportScreen extends StatefulWidget {
  const SupportScreen({super.key});

  @override
  State<SupportScreen> createState() => _SupportScreenState();
}

class _SupportScreenState extends State<SupportScreen> {
  final _text = PrivateController();
  final _userId = PrivateController();
  final _token = PrivateController();
  String _who = '';

  @override
  void dispose() {
    _text.dispose();
    _userId.dispose();
    _token.dispose();
    super.dispose();
  }

  void _open(String id) =>
      unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ConversationScreen(id: id))));

  void _write() {
    if (_text.text.trim().isEmpty) return;
    final conversation = Inlet.support.openConversation(text: _text.text);
    _text.clear();
    // Its ID goes on leading to it while the application runs, also before the server has it.
    final id = conversation.snapshot.value.conversation?.id ?? Inlet.support.snapshot.value.conversations.firstOrNull?.id;
    if (id != null) _open(id);
  }

  void _signIn() {
    hooks.userToken = _token.text.trim().isEmpty ? null : _token.text.trim();
    Inlet.setUserId(_userId.text.trim().isEmpty ? null : _userId.text.trim());
    setState(() => _who = _userId.text.trim().isEmpty ? 'Nobody is signed in.' : 'Signed in.');
  }

  void _signOut() {
    hooks.userToken = null;
    _userId.clear();
    _token.clear();
    Inlet.reset();
    setState(() => _who = 'Nobody is signed in.');
  }

  @override
  Widget build(BuildContext context) {
    // A screen that is covered still listens, and so asks: not this one, while a conversation is over it.
    final isShown = ModalRoute.isCurrentOf(context) ?? true;
    return Screen(
      title: 'Support',
      intro: 'Your conversations',
      children: [
        ValueListenableBuilder(
          valueListenable: isShown ? Inlet.support.snapshot : AlwaysStoppedAnimation(Inlet.support.snapshot.value),
          builder: (context, now, _) => Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('${now.unread} unread. ${now.status.code}${now.canWrite ? '' : '. The team no longer takes messages from you.'}'),
              for (final one in now.conversations)
                ListTile(
                  title: Words(one.subject.isNotEmpty ? one.subject : one.lastEntry?.text ?? 'Waiting to be sent'),
                  subtitle: Text('${one.state.code}${one.unread > 0 ? ', ${one.unread} new' : ''}'),
                  onTap: () => _open(one.id),
                ),
            ],
          ),
        ),
        const Heading('A new conversation'),
        Field('Your message', TextField(controller: _text, minLines: 2, maxLines: 6, decoration: const InputDecoration(border: OutlineInputBorder()))),
        FilledButton(onPressed: _write, child: const Text('Send')),
        const Heading('Who you are'),
        const Text('Without signing in you read your conversations on this device alone. The token is one your backend made for your user ID.'),
        Field('Your user ID', TextField(controller: _userId, autocorrect: false, decoration: const InputDecoration(border: OutlineInputBorder()))),
        Field('Your user token, optional', TextField(controller: _token, autocorrect: false, obscureText: true, decoration: const InputDecoration(border: OutlineInputBorder()))),
        OutlinedButton(onPressed: _signIn, child: const Text('Sign in')),
        OutlinedButton(onPressed: _signOut, child: const Text('Sign out')),
        if (_who.isNotEmpty) Semantics(liveRegion: true, child: Text(_who)),
      ],
    );
  }
}
