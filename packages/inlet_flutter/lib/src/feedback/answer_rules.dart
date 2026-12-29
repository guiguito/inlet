// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

/// FR-195: what `validateAnswers` of `@inlet/shared` decides. The examples `answers` hold both to it (FL-100).
library;

import '../core/text.dart';
import 'types.dart';

const _mostAttachments = 5;
const _longestEmail = 254;
final _email = RegExp(r'^[^\s@,;:<>"()\[\]\\]+@[^\s@.,;:<>"()\[\]\\]+(\.[^\s@.,;:<>"()\[\]\\]+)+$');

/// The answers as the server stores them, and what is wrong with them.
({Map<String, Map<String, Object?>> answers, List<FeedbackDetail> details}) validateAnswers(List<FeedbackPage> pages, Map<String, Object?> input) {
  final questions = {
    for (final page in pages)
      for (final element in page.elements)
        if (element.isQuestion) element.id: element,
  };
  final details = [
    for (final id in input.keys)
      if (!questions.containsKey(id)) FeedbackDetail(questionId: id, code: 'unknown_question', message: 'This form version has no question $id.'),
  ];
  final answers = <String, Map<String, Object?>>{};
  final attachments = <Object?>[];
  for (final MapEntry(key: id, value: question) in questions.entries) {
    FeedbackDetail wrong(String code, String message) => FeedbackDetail(questionId: id, code: code, message: message);
    final found = _answer(question, input.containsKey(id), input[id], wrong);
    switch (found) {
      case FeedbackDetail():
        details.add(found);
      case Map<String, Object?>():
        answers[id] = found;
        if (found['attachmentIds'] case final List<Object?> ids) attachments.addAll(ids);
      case _:
    }
  }
  if (attachments.length > _mostAttachments) {
    details.add(const FeedbackDetail(code: 'too_many_attachments', message: 'A submission may reference at most 5 screenshots.'));
  }
  final seen = <Object?>{};
  for (final attachment in attachments) {
    if (!seen.add(attachment)) {
      details.add(const FeedbackDetail(code: 'attachment_reference_invalid', message: 'A screenshot is referenced more than once.'));
      break;
    }
  }
  return (answers: answers, details: details);
}

/// The stored answer, a [FeedbackDetail] when it is wrong, or null when the question is rightly unanswered.
Object? _answer(FeedbackElement question, bool isThere, Object? raw, FeedbackDetail Function(String code, String message) wrong) {
  final label = question.label;
  FeedbackDetail? missing() => question.required ? wrong('missing_required_answer', '"$label" needs an answer.') : null;
  if (!isThere) return missing();
  final given = raw is Map<String, Object?> ? raw : const <String, Object?>{};
  switch (question.type) {
    case 'choice':
      final single = question.selection == 'single';
      final ids = switch (given) {
        {'optionId': final String id} => id.isEmpty ? const <String>[] : [id],
        {'optionIds': final List<Object?> list} when !given.containsKey('optionId') && list.every((one) => one is String) => list.cast<String>(),
        _ => null,
      };
      if (ids == null) return wrong('invalid_answer', '"$label" expects ${single ? 'an optionId' : 'an optionIds array'}.');
      if (ids.isEmpty) return missing();
      if (single && ids.length > 1) return wrong('invalid_answer', '"$label" accepts one option only.');
      final known = {for (final option in question.options) option.id};
      if (ids.any((id) => !known.contains(id))) return wrong('invalid_option', '"$label" has no such option.');
      if (ids.toSet().length != ids.length) return wrong('invalid_answer', '"$label" lists the same option twice.');
      return {'type': 'choice', 'optionIds': ids};
    case 'text' || 'email':
      final value = given['value'];
      if (value is! String) return wrong('invalid_answer', '"$label" expects a value.');
      final text = trimText(value);
      if (text.isEmpty) return missing();
      if (question.type == 'email') {
        if (text.length > _longestEmail || !_email.hasMatch(text)) return wrong('invalid_email', '"$label" needs a valid email address.');
        return {'type': 'email', 'value': text};
      }
      final most = question.maxLength;
      if (most != null && text.length > most) return wrong('answer_too_long', '"$label" accepts at most $most characters.');
      if (!question.multiline && (text.contains('\n') || text.contains('\r'))) return wrong('invalid_answer', '"$label" accepts a single line.');
      return {'type': 'text', 'value': text};
    default:
      final ids = switch (given['attachmentIds']) {
        final List<Object?> list when list.every((one) => one is String) => list.cast<String>(),
        _ => null,
      };
      if (ids == null) return wrong('invalid_answer', '"$label" expects an attachmentIds array.');
      if (ids.isEmpty) return missing();
      if (ids.length > question.maxCount) {
        return wrong('too_many_attachments', '"$label" accepts at most ${question.maxCount} screenshot${question.maxCount == 1 ? '' : 's'}.');
      }
      return {'type': 'screenshot', 'attachmentIds': ids};
  }
}

/// A form as the server gives it, or null when it is not one: anybody may answer in its place.
PublishedForm? readForm(Object? body) {
  if (body case {'formVersion': final int version, 'pages': final List<Object?> list} when version >= 1 && list.isNotEmpty) {
    final pages = <FeedbackPage>[];
    for (final one in list) {
      if (one case {'elements': final List<Object?> elements}) {
        final read = [for (final element in elements) _element(element)];
        if (read.contains(null)) return null;
        pages.add(FeedbackPage(id: _text(one['id']) ?? '', elements: List.unmodifiable(read.nonNulls)));
      } else {
        return null;
      }
    }
    return PublishedForm(
      feedbackDatabaseId: _text(body['feedbackDatabaseId']) ?? '',
      formVersionId: _text(body['formVersionId']) ?? '',
      formVersion: version,
      publishedAt: _text(body['publishedAt']) ?? '',
      pages: List.unmodifiable(pages),
    );
  }
  return null;
}

String? _text(Object? value) => value is String ? value : null;

int? _whole(Object? value) => value is num && value.isFinite && value >= 0 ? value.toInt() : null;

FeedbackElement? _element(Object? raw) {
  if (raw case {'id': final String id, 'type': final String type}) {
    final types = raw['acceptedMediaTypes'];
    final options = raw['options'];
    return FeedbackElement(
      id: id,
      type: type,
      text: _text(raw['text']),
      label: _text(raw['label']) ?? '',
      helperText: _text(raw['helperText']),
      placeholder: _text(raw['placeholder']),
      required: raw['required'] == true,
      selection: _text(raw['selection']) ?? 'single',
      orientation: _text(raw['orientation']) ?? 'vertical',
      optionKind: _text(raw['optionKind']) ?? 'text',
      options: List.unmodifiable([
        if (options is List<Object?>)
          for (final option in options)
            if (option case {'id': final String id}) FeedbackOption(id: id, label: _text(option['label']) ?? '', emoji: _text(option['emoji'])),
      ]),
      multiline: raw['multiline'] == true,
      maxLength: _whole(raw['maxLength']),
      maxCount: _whole(raw['maxCount']) ?? 5,
      acceptedMediaTypes: List.unmodifiable(types is List<Object?> && types.isNotEmpty ? types.whereType<String>() : const ['image/jpeg', 'image/png', 'image/webp']),
      maxFileBytes: _whole(raw['maxFileBytes']) ?? 10 * 1024 * 1024,
    );
  }
  return null;
}
