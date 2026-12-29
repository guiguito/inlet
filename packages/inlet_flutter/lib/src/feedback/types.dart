/// The form and what comes of it, in the words of `inlet-sdk` (FR-190 to FR-200).
library;

import 'dart:async';

/// A published form.
final class PublishedForm {
  /// A form, as the server gives it.
  const PublishedForm({required this.feedbackDatabaseId, required this.formVersionId, required this.formVersion, required this.publishedAt, required this.pages});

  /// Its database.
  final String feedbackDatabaseId;

  /// The ID of this version.
  final String formVersionId;

  /// The number of this version.
  final int formVersion;

  /// When it was published, as ISO 8601.
  final String publishedAt;

  /// At least one.
  final List<FeedbackPage> pages;
}

/// One page of a form.
final class FeedbackPage {
  /// A page.
  const FeedbackPage({required this.id, required this.elements});

  /// Its ID.
  final String id;

  /// In their order.
  final List<FeedbackElement> elements;
}

/// A title, a text, or a question: what [type] says.
final class FeedbackElement {
  /// An element; what its type does not have is at its default.
  const FeedbackElement({
    required this.id,
    required this.type,
    this.text,
    this.label = '',
    this.helperText,
    this.placeholder,
    this.required = false,
    this.selection = 'single',
    this.orientation = 'vertical',
    this.optionKind = 'text',
    this.options = const [],
    this.multiline = false,
    this.maxLength,
    this.maxCount = 5,
    this.acceptedMediaTypes = const ['image/jpeg', 'image/png', 'image/webp'],
    this.maxFileBytes = 10 * 1024 * 1024,
  });

  /// Its ID, which answers are given by.
  final String id;

  /// `title`, `subtitle`, `body_text`, `choice`, `text`, `email` or `screenshot`; draw nothing for another.
  final String type;

  /// Of a title, a subtitle or a body text.
  final String? text;

  /// Of a question.
  final String label;

  /// Under the label.
  final String? helperText;

  /// In an empty field.
  final String? placeholder;

  /// Whether an answer is needed.
  final bool required;

  /// Of a choice: `single` or `multi`.
  final String selection;

  /// Of a choice: `vertical` or `horizontal`.
  final String orientation;

  /// Of a choice: `text` or `emoji`.
  final String optionKind;

  /// Of a choice.
  final List<FeedbackOption> options;

  /// Of a text: whether it takes several lines.
  final bool multiline;

  /// Of a text, in UTF-16 units.
  final int? maxLength;

  /// Of a screenshot question.
  final int maxCount;

  /// Of a screenshot question.
  final List<String> acceptedMediaTypes;

  /// Of a screenshot question, for each picture.
  final int maxFileBytes;

  /// Whether it takes an answer.
  bool get isQuestion => const ['choice', 'text', 'email', 'screenshot'].contains(type);
}

/// One option of a choice.
final class FeedbackOption {
  /// An option.
  const FeedbackOption({required this.id, required this.label, this.emoji});

  /// What an answer names.
  final String id;

  /// What a person reads.
  final String label;

  /// Of an emoji choice.
  final String? emoji;
}

/// What is wrong with one question.
final class FeedbackDetail {
  /// A [code] and a [message], of [questionId] when it is one question's.
  const FeedbackDetail({this.questionId, required this.code, required this.message});

  /// The question, or null.
  final String? questionId;

  /// As the server's.
  final String code;

  /// A sentence; it may name a label of the form.
  final String message;

  @override
  String toString() => 'FeedbackDetail($code)';
}

/// Why something was not done: [code] is the server's where it answered, else `network_unavailable`, `client_closed`,
/// `session_closed`, `session_abandoned`, `unknown_question`, `too_many_attachments`, `unsupported_image_format`,
/// `file_too_large`, `form_version_unknown`, `client_context_too_large`, `submission_already_pending`, `dropped_by_before_send`
/// or `before_send_failed`.
final class FeedbackError {
  /// A [code] and a [message].
  const FeedbackError(this.code, this.message, {this.details = const []});

  /// What happened.
  final String code;

  /// A sentence for a developer.
  final String message;

  /// Question by question, where the server said.
  final List<FeedbackDetail> details;

  @override
  String toString() => 'FeedbackError($code)';
}

/// A value, or why there is none.
final class FeedbackResult<T> {
  /// A success.
  const FeedbackResult.of(T this.value) : error = null;

  /// A failure.
  const FeedbackResult.failed(FeedbackError this.error) : value = null;

  /// Null on failure.
  final T? value;

  /// Null on success.
  final FeedbackError? error;

  /// Whether [value] is there.
  bool get isOk => error == null;
}

/// How a submission ended, or has not yet.
enum SubmitStatus {
  /// Stored.
  accepted,

  /// It was stored before: a success.
  duplicate,

  /// Kept on the device and sent when it can be.
  pending,

  /// The answers were refused; see the validation of the snapshot.
  invalid,

  /// It will not be sent.
  failed,
}

/// What `FeedbackSession.submit` gives.
final class SubmitResult {
  /// An outcome.
  const SubmitResult(this.status, {this.submissionId, this.formVersion, this.createdAt, this.details = const [], this.error});

  /// Which.
  final SubmitStatus status;

  /// Of an accepted or duplicate one.
  final String? submissionId;

  /// Of an accepted or duplicate one.
  final int? formVersion;

  /// Of an accepted or duplicate one, as ISO 8601.
  final String? createdAt;

  /// Of an invalid one.
  final List<FeedbackDetail> details;

  /// Of a failed one.
  final FeedbackError? error;

  @override
  String toString() => 'SubmitResult(${status.name})';
}

/// Where a session is.
enum FeedbackStatus {
  /// Being answered.
  editing,

  /// A picture is on its way.
  uploading,

  /// Sent, or waiting to be.
  submitting,

  /// Stored.
  submitted,

  /// The last submission or picture did not go.
  failed,

  /// The server no longer had the intent: submit again.
  expired,
}

/// A picture as the server holds it.
final class FeedbackAttachment {
  /// An attachment.
  const FeedbackAttachment({required this.attachmentId, required this.mediaType, this.width = 0, this.height = 0, this.bytes = 0});

  /// What an answer names.
  final String attachmentId;

  /// As stored.
  final String mediaType;

  /// As stored.
  final int width;

  /// As stored.
  final int height;

  /// As stored.
  final int bytes;
}

/// A picture on its way.
final class ScreenshotUpload {
  /// An upload.
  const ScreenshotUpload(this.uploadId, this.progress);

  /// To tell them apart.
  final String uploadId;

  /// 0 to 1; on the web 0, then 1.
  final double progress;
}

/// The pictures of one screenshot question.
final class ScreenshotState {
  /// The state.
  const ScreenshotState({this.attachments = const [], this.uploads = const [], this.remaining = 0, this.lost = 0});

  /// Uploaded.
  final List<FeedbackAttachment> attachments;

  /// On their way.
  final List<ScreenshotUpload> uploads;

  /// How many more may be added.
  final int remaining;

  /// How many to ask for again, their upload having run out.
  final int lost;
}

/// What a screen shows of a session. Each change makes another.
final class FeedbackSnapshot {
  /// A snapshot.
  const FeedbackSnapshot({
    required this.status,
    required this.formVersion,
    required this.pageIndex,
    required this.pageCount,
    required this.page,
    required this.answers,
    required this.validation,
    required this.screenshots,
    this.result,
    this.error,
  });

  /// Where the session is.
  final FeedbackStatus status;

  /// The version this session answers.
  final int formVersion;

  /// From 0.
  final int pageIndex;

  /// At least 1.
  final int pageCount;

  /// The page at [pageIndex].
  final FeedbackPage page;

  /// Whether there is no page before.
  bool get isFirstPage => pageIndex == 0;

  /// Whether there is no page after.
  bool get isLastPage => pageIndex >= pageCount - 1;

  /// Question ID to answer, as `{'optionId': …}`, `{'optionIds': […]}`, `{'value': …}` or `{'attachmentIds': […]}`.
  final Map<String, Map<String, Object?>> answers;

  /// Of this page's questions that are wrong.
  final Map<String, FeedbackDetail> validation;

  /// By question ID.
  final Map<String, ScreenshotState> screenshots;

  /// The success, once submitted.
  final SubmitResult? result;

  /// The last failure.
  final FeedbackError? error;
}

/// What leaves at `submit`, as `beforeSend` sees it.
final class FeedbackPayload {
  /// A payload.
  FeedbackPayload({required this.formVersion, required this.answers, this.clientContext});

  /// The version answered.
  final int formVersion;

  /// As [FeedbackSnapshot.answers].
  final Map<String, Object?> answers;

  /// Yours, at most 16 KiB of JSON.
  final Map<String, Object?>? clientContext;

  @override
  String toString() => 'FeedbackPayload(version $formVersion)';
}

/// Changes a submission, or drops it with null (FR-205).
typedef FeedbackBeforeSend = FutureOr<FeedbackPayload?> Function(FeedbackPayload payload);
