import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

import 'page.dart';
import 'pictures.dart';
import 'private.dart';

/// The published form of a feedback database, drawn with your own widgets: every type of element.
class FormScreen extends StatefulWidget {
  const FormScreen({super.key});

  @override
  State<FormScreen> createState() => _FormScreenState();
}

class _FormScreenState extends State<FormScreen> {
  final _fields = <String, PrivateController>{};
  final _pictures = <String, Uint8List>{};
  final _heading = FocusNode(debugLabel: 'heading');
  FeedbackSession? _session;
  String? _problem;
  String? _outcome;

  @override
  void initState() {
    super.initState();
    unawaited(_begin());
  }

  Future<void> _begin() async {
    final made = await Inlet.feedback.createSession();
    if (!mounted) return made.value?.dispose();
    setState(() {
      _session?.dispose();
      _session = made.value;
      _problem = made.error?.code;
      _outcome = null;
      for (final field in _fields.values) {
        field.dispose();
      }
      _fields.clear();
      _pictures.clear();
    });
    _toHeading();
  }

  // What had the focus is gone with the page before.
  void _toHeading() => WidgetsBinding.instance.addPostFrameCallback((_) {
    if (mounted) _heading.requestFocus();
  });

  @override
  void dispose() {
    _session?.dispose(); // what was submitted still leaves
    for (final field in _fields.values) {
      field.dispose();
    }
    _heading.dispose();
    super.dispose();
  }

  Future<void> _submit(FeedbackSession session) async {
    final result = await session.submit();
    if (!mounted) return;
    setState(() {
      _outcome = switch (result.status) {
        SubmitStatus.accepted || SubmitStatus.duplicate => 'Thank you.',
        SubmitStatus.pending => 'Kept on this device: it leaves when the server answers.',
        SubmitStatus.invalid => null, // the snapshot says what is wrong, on its page
        SubmitStatus.failed => 'It was not sent: ${result.error?.code}',
      };
    });
    if (_outcome != null) _toHeading();
  }

  Future<void> _addPicture(FeedbackSession session, String questionId) async {
    final bytes = await pickAndShow(context);
    if (bytes == null || !mounted) return;
    final added = await session.addScreenshot(questionId, bytes);
    final attachment = added.value;
    if (mounted && attachment != null) setState(() => _pictures[attachment.attachmentId] = bytes);
  }

  List<Widget> _element(FeedbackSession session, FeedbackSnapshot now, FeedbackElement element) {
    final answer = now.answers[element.id];
    final wrong = now.validation[element.id];
    final label = '${element.label}${element.required ? ' (required)' : ''}';
    final question = [
      Text(label, style: Theme.of(context).textTheme.titleSmall),
      if (element.helperText case final helper?) Text(helper),
    ];
    return [
      ...switch (element.type) {
        'title' => [Text(element.text ?? '', style: Theme.of(context).textTheme.headlineSmall)],
        'subtitle' => [Text(element.text ?? '', style: Theme.of(context).textTheme.titleMedium)],
        'body_text' => [Text(element.text ?? '')],
        'choice' when element.selection == 'multi' => [
          ...question,
          for (final option in element.options)
            CheckboxListTile(
              title: Text('${option.emoji ?? ''} ${option.label}'.trim()),
              value: _chosen(answer).contains(option.id),
              onChanged: (on) => session.setAnswer(element.id, {
                'optionIds': [..._chosen(answer).where((id) => id != option.id), if (on == true) option.id],
              }),
            ),
        ],
        'choice' => [
          ...question,
          RadioGroup<String>(
            groupValue: switch (answer) {
              {'optionId': final String id} => id,
              _ => null,
            },
            onChanged: (id) => session.setAnswer(element.id, id == null ? null : {'optionId': id}),
            child: Column(
              children: [
                for (final option in element.options) RadioListTile<String>(value: option.id, title: Text('${option.emoji ?? ''} ${option.label}'.trim())),
              ],
            ),
          ),
        ],
        'text' || 'email' => [
          Field(
            key: ValueKey(element.id), // or the next page shows these words
            label,
            helper: element.helperText,
            TextField(
            controller: _fields[element.id] ??= PrivateController(switch (answer) {
              {'value': final String value} => value,
              _ => '',
            }),
            maxLength: element.maxLength,
            minLines: element.multiline ? 3 : 1,
            maxLines: element.multiline ? 8 : 1,
            keyboardType: element.type == 'email' ? TextInputType.emailAddress : null,
            decoration: InputDecoration(
              hintText: element.placeholder,
              hintMaxLines: 3,
              border: const OutlineInputBorder(),
            ),
            onChanged: (value) => session.setAnswer(element.id, value.isEmpty ? null : {'value': value}),
          )),
        ],
        'screenshot' => [
          ...question,
          for (final (index, attachment) in (now.screenshots[element.id]?.attachments ?? const <FeedbackAttachment>[]).indexed) ...[
            if (_pictures[attachment.attachmentId] case final bytes?) Image.memory(bytes, height: 120, semanticLabel: 'Picture ${index + 1}'),
            TextButton(
              onPressed: () {
                _toHeading(); // the button goes with its picture
                unawaited(session.removeScreenshot(element.id, attachment.attachmentId));
              },
              child: Text('Remove picture ${index + 1}'),
            ),
          ],
          for (final upload in now.screenshots[element.id]?.uploads ?? const <ScreenshotUpload>[])
            LinearProgressIndicator(value: upload.progress, semanticsLabel: 'Uploading a picture'),
          if (now.screenshots[element.id]?.lost case final lost? when lost > 0) Text('$lost to add again.'),
          OutlinedButton(onPressed: () => _addPicture(session, element.id), child: const Text('Add a picture')),
        ],
        _ => const <Widget>[], // a type that this version does not know
      },
      if (wrong != null) Text(wrong.message, style: TextStyle(color: Theme.of(context).colorScheme.error)),
    ];
  }

  static List<String> _chosen(Map<String, Object?>? answer) => switch (answer) {
    {'optionIds': final List<Object?> ids} => [...ids.whereType<String>()],
    _ => const [],
  };

  @override
  Widget build(BuildContext context) {
    final session = _session;
    if (session == null) {
      return Screen(
        title: 'Feedback',
        intro: 'A form of your team',
        children: [
          Text(_problem == null ? 'Asking for the form…' : 'No form: $_problem'),
          OutlinedButton(onPressed: _begin, child: const Text('Try again')),
        ],
      );
    }
    return ValueListenableBuilder(
      valueListenable: session.snapshot,
      builder: (context, now, _) => Screen(
        title: 'Feedback',
        heading: Heading(_outcome ?? 'Page ${now.pageIndex + 1} of ${now.pageCount}', node: _heading),
        children: _outcome != null
            ? [OutlinedButton(onPressed: _begin, child: const Text('Answer again'))]
            : [
                for (final element in now.page.elements) ..._element(session, now, element),
                if (now.error case final error?) Text(error.message, style: TextStyle(color: Theme.of(context).colorScheme.error)),
                if (now.status == FeedbackStatus.submitting) const LinearProgressIndicator(semanticsLabel: 'Sending'),
                if (!now.isFirstPage)
                  OutlinedButton(
                    onPressed: () {
                      session.back();
                      _toHeading();
                    },
                    child: const Text('Back'),
                  ),
                FilledButton(
                  onPressed: () {
                    if (now.isLastPage) {
                      unawaited(_submit(session));
                    } else if (session.next()) {
                      _toHeading();
                    }
                  },
                  child: Text(now.isLastPage ? 'Send' : 'Next'),
                ),
              ],
      ),
    );
  }
}
