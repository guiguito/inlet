import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';
import 'package:url_launcher/url_launcher.dart';

import 'page.dart';
import 'pictures.dart';
import 'private.dart';

/// Outside of the application.
void openLink(Uri address) => unawaited(launchUrl(address, mode: LaunchMode.externalApplication));

/// One conversation: what was said, pictures, and the rating.
class ConversationScreen extends StatefulWidget {
  const ConversationScreen({super.key, required this.id});

  final String id;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  late final conversation = Inlet.support.conversation(widget.id);
  final _text = PrivateController();
  final _added = <String, Uint8List>{};
  final _loaded = <String, Uint8List>{};
  final _heading = FocusNode(debugLabel: 'heading');
  String _said = '';

  @override
  void dispose() {
    conversation.release(); // takes back the pictures that were not sent
    _text.dispose();
    _heading.dispose();
    super.dispose();
  }

  // What had the focus goes away.
  void _toHeading() => WidgetsBinding.instance.addPostFrameCallback((_) {
    if (mounted) _heading.requestFocus();
  });

  Future<void> _attach() async {
    final bytes = await pickAndShow(context);
    if (bytes == null || !mounted) return;
    setState(() => _added[conversation.addImage(bytes)] = bytes);
  }

  void _send() {
    if (_text.text.trim().isEmpty) return;
    conversation.send(_text.text);
    _text.clear();
    _added.clear();
  }

  Future<void> _show(String attachmentId) async {
    final file = await conversation.loadImage(attachmentId);
    if (!mounted) return;
    final bytes = file.bytes;
    setState(() {
      // A file that is no image may be anything somebody sent: it is never opened by the application.
      if (bytes != null && file.isImage) {
        _loaded[attachmentId] = bytes;
      } else {
        _said = 'That file cannot be shown here.';
      }
    });
    _toHeading();
  }

  Future<void> _rate(RatingAnswer answer) async {
    final result = await conversation.rate(answer);
    if (!mounted) return;
    setState(() => _said = result.isOk ? 'Thank you for your answer.' : 'Your answer did not arrive.');
    _toHeading();
  }

  Widget _entry(Entry entry) {
    final who = entry is SentEntry && entry.isReply ? 'The team' : 'You';
    final words = switch (entry) {
      SentEntry(:final markdown?) => HiddenRichText(TextSpan(style: DefaultTextStyle.of(context).style, children: [replySpan(markdown, onLink: openLink)]), MediaQuery.textScalerOf(context)),
      SentEntry(:final text) => Words(text),
      PendingEntry(:final text) => Words(text),
    };
    return MergeSemantics(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            switch (entry) {
              SentEntry() => who,
              PendingEntry(reason: null) => '$who (sending)',
              PendingEntry(:final reason?) => '$who (not sent: ${reason.code})',
            },
            style: Theme.of(context).textTheme.labelMedium,
          ),
          words,
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    // Not covered by another route, nor in a tab that is not shown.
    final isShown = (ModalRoute.isCurrentOf(context) ?? true) && Visibility.of(context);
    return ValueListenableBuilder(
      valueListenable: isShown ? conversation.snapshot : AlwaysStoppedAnimation(conversation.snapshot.value),
      builder: (context, now, _) {
        if (isShown) conversation.markRead(); // the team sees that the reply was read
        return Screen(
          title: 'Conversation',
          heading: Heading('${now.entries.length} messages. ${now.status.code}', node: _heading),
          children: [
            for (final entry in now.entries) ...[
              _entry(entry),
              if (entry case SentEntry(:final attachments))
                for (final attachment in attachments)
                  if (_loaded[attachment.id] case final bytes?)
                    Image.memory(bytes, height: 160, semanticLabel: 'A picture of the conversation')
                  else
                    OutlinedButton(onPressed: () => _show(attachment.id), child: const Text('Show the file')),
              if (entry case PendingEntry(:final reason?, :final messageId))
                TextButton(
                  onPressed: () {
                    conversation.discard(messageId);
                    _toHeading();
                  },
                  child: Text('Discard (${reason.code})'),
                ),
            ],
            for (final (index, image) in now.images.indexed) ...[
              if (_added[image.id] case final bytes?) Image.memory(bytes, height: 120, semanticLabel: 'Picture ${index + 1}, not sent yet'),
              TextButton(
                onPressed: () {
                  _added.remove(image.id);
                  conversation.removeImage(image.id);
                  _toHeading();
                },
                child: Text('Remove picture ${index + 1}'),
              ),
            ],
            OutlinedButton(onPressed: _attach, child: const Text('Add a picture')),
            Field('Your message', TextField(controller: _text, minLines: 1, maxLines: 6, decoration: const InputDecoration(border: OutlineInputBorder()))),
            FilledButton(onPressed: _send, child: const Text('Send')),
            if (now.canRate) ...[
              const Text('Did this solve your problem?'),
              OutlinedButton(onPressed: () => _rate(RatingAnswer.yes), child: const Text('Yes, it did')),
              OutlinedButton(onPressed: () => _rate(RatingAnswer.no), child: const Text('No, it did not')),
            ],
            if (_said.isNotEmpty) Semantics(liveRegion: true, child: Text(_said)),
          ],
        );
      },
    );
  }
}
