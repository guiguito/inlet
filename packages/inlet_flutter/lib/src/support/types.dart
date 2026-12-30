import 'dart:typed_data';

/// Takes each message before it is queued, as a map, and gives it back, changed or not, or null to drop it.
typedef SupportBeforeSend = Map<String, Object?>? Function(Map<String, Object?> message);

/// How the module stands towards the server.
enum SupportStatus {
  /// Nothing was asked for yet, or there is nobody to ask for.
  idle('idle'),

  /// The first answer is on its way.
  loading('loading'),

  /// What is shown is what the server said last.
  ready('ready'),

  /// Somebody is signed in, and `getUserToken` gave no token for them yet: what they write waits.
  waitingForToken('waiting-for-token'),

  /// The server cannot be reached, or refuses.
  unavailable('unavailable');

  const SupportStatus(this.code);

  /// Its name in `inlet-sdk`.
  final String code;
}

/// Why something did not happen.
enum SupportErrorReason {
  /// No answer, or none of Inlet's.
  network('network'),

  /// No answer in time.
  timeout('timeout'),

  /// Too many at once: it is tried again when the server allows it.
  rateLimited('rate-limited'),

  /// The server, or the module before it, does not take it.
  refused('refused'),

  /// It is not there, or not for the person who is there now.
  notFound('not-found'),

  /// This Inlet does not serve Customer Support.
  capabilityMissing('capability-missing'),

  /// `getUserToken` gave no token of the user who is set.
  tokenUnavailable('token-unavailable'),

  /// The team blocked this person.
  blocked('blocked'),

  /// Of a message alone: its images were in memory, and are gone.
  imagesLost('images-lost');

  const SupportErrorReason(this.code);

  /// Its name in `inlet-sdk`.
  final String code;
}

/// What a person is told of a conversation.
enum ClientState {
  /// It waits for the team.
  open('open'),

  /// The team answered.
  answered('answered'),

  /// The team solved it.
  solved('solved');

  const ClientState(this.code);

  /// Its name in `inlet-sdk`.
  final String code;
}

/// Whether a message is on its way.
enum EntryStatus {
  /// The server has it.
  sent('sent'),

  /// It waits, or is on its way.
  sending('sending'),

  /// It will not be sent.
  failed('failed');

  const EntryStatus(this.code);

  /// Its name in `inlet-sdk`.
  final String code;
}

/// Where an image is.
enum SupportImageState {
  /// Added for the next message, on the device alone until that is sent.
  added('added'),

  /// Its message was sent, and it is on its way or waits.
  uploading('uploading'),

  /// The server has it.
  uploaded('uploaded'),

  /// Refused, or lost.
  failed('failed');

  const SupportImageState(this.code);

  /// Its name.
  final String code;
}

/// What a person answers to "Did this solve your problem?".
enum RatingAnswer {
  /// It did.
  yes('yes'),

  /// It did not: the conversation opens again.
  no('no');

  const RatingAnswer(this.code);

  /// Its name in `inlet-sdk`.
  final String code;
}

/// Equal when all it says is, so that nobody is told of a change that is none. `toString` stays Dart's own, which says nothing of
/// what a person wrote (section 11).
abstract base class _Value {
  const _Value();

  List<Object?> get _all;

  static bool _same(Object? a, Object? b) {
    if (identical(a, b)) return true;
    if (a is! List<Object?> || b is! List<Object?>) return a == b;
    if (a.length != b.length) return false;
    for (var at = 0; at < a.length; at += 1) {
      if (!_same(a[at], b[at])) return false;
    }
    return true;
  }

  @override
  bool operator ==(Object other) => identical(this, other) || (other is _Value && other.runtimeType == runtimeType && _same(_all, other._all));

  @override
  int get hashCode => Object.hashAll([for (final one in _all) one is List<Object?> ? one.length : one]);
}

/// A file of an entry. One without a [width] is no image: offer it as a download, and never open it by itself.
final class ClientAttachment extends _Value {
  /// By the module alone.
  const ClientAttachment({required this.id, required this.name, this.type, this.bytes = 0, this.width, this.height});

  /// What `loadImage` takes.
  final String id;

  /// Its name, as whoever sent it gave it.
  final String name;

  /// What its bytes are, whatever the name says; null when nobody knows.
  final String? type;

  /// How many bytes.
  final int bytes;

  /// In pixels, or null for what is no image.
  final int? width;

  /// In pixels, or null for what is no image.
  final int? height;

  @override
  List<Object?> get _all => [id, name, type, bytes, width, height];
}

/// A message or a reply, as it is shown: a [SentEntry] or a [PendingEntry].
sealed class Entry extends _Value {
  const Entry._(this.text);

  /// What was written, as plain text: draw it with a `Text`.
  final String text;

  /// Whether the server has it.
  EntryStatus get status;

  /// The ID that a message was given here, or null for a reply.
  String? get messageId;
}

/// One that the server has.
final class SentEntry extends Entry {
  /// By the module alone.
  const SentEntry({
    required this.id,
    required this.position,
    required String text,
    this.isReply = false,
    this.at = '',
    this.markdown,
    this.author,
    this.messageId,
    this.attachments = const [],
  }) : super._(text);

  /// The ID that the server gave it.
  final String id;

  /// Its place among what the person sees, from 1.
  final int position;

  /// Whether the team wrote it.
  final bool isReply;

  /// When, as the server writes a time.
  final String at;

  /// Of a reply: what [text] says, with its marks. `replySpan` draws it.
  final String? markdown;

  /// Of a reply: the name its author shows.
  final String? author;

  /// Its images and other files.
  final List<ClientAttachment> attachments;

  @override
  final String? messageId;

  @override
  EntryStatus get status => EntryStatus.sent;

  @override
  List<Object?> get _all => [id, position, text, isReply, at, markdown, author, messageId, attachments];
}

/// One that waits to be sent, or failed.
final class PendingEntry extends Entry {
  /// By the module alone.
  const PendingEntry({required this.messageId, required String text, this.reason, this.images = const []}) : super._(text);

  @override
  final String messageId;

  /// Why it failed, or null while it is still to be sent.
  final SupportErrorReason? reason;

  /// Those it was written with.
  final List<SupportImage> images;

  @override
  EntryStatus get status => reason == null ? EntryStatus.sending : EntryStatus.failed;

  @override
  List<Object?> get _all => [messageId, text, reason, images];
}

/// An image that a person adds.
final class SupportImage extends _Value {
  /// By the module alone.
  const SupportImage({required this.id, required this.name, required this.state});

  /// What `removeImage` takes.
  final String id;

  /// The name it was given.
  final String name;

  /// Where it is.
  final SupportImageState state;

  @override
  List<Object?> get _all => [id, name, state];
}

/// The last solution of the team that the person is asked about.
final class ClientRating extends _Value {
  /// By the module alone.
  const ClientRating({required this.solution, required this.canRate, this.answer, this.comment});

  /// When it was solved.
  final String solution;

  /// Whether an answer is taken now, a first one or another in its place.
  final bool canRate;

  /// What was answered, or null.
  final RatingAnswer? answer;

  /// What was written with the answer, or null.
  final String? comment;

  @override
  List<Object?> get _all => [solution, canRate, answer, comment];
}

/// A conversation, as the list says it.
final class ClientConversation extends _Value {
  /// By the module alone.
  const ClientConversation({
    required this.id,
    this.number = 0,
    this.subject = '',
    this.state = ClientState.open,
    this.writable = true,
    this.createdAt = '',
    this.unread = 0,
    this.continues,
    this.lastEntry,
    this.rating,
  });

  /// What `Inlet.support.conversation` takes. That of one that waits to be opened goes on leading to it for as long as its person is
  /// there and the application runs.
  final String id;

  /// The number the team knows it by; 0 while it waits to be opened.
  final int number;

  /// What it is about.
  final String subject;

  /// How it stands.
  final ClientState state;

  /// False once a message would open another conversation, or for a person who is blocked.
  final bool writable;

  /// When it was opened, as the server writes a time.
  final String createdAt;

  /// How many replies the person has not read.
  final int unread;

  /// The ID of the conversation this one follows, or null.
  final String? continues;

  /// The last message or reply, or null.
  final SentEntry? lastEntry;

  /// What is asked about its solution, or null.
  final ClientRating? rating;

  @override
  List<Object?> get _all => [id, number, subject, state, writable, createdAt, unread, continues, lastEntry, rating];
}

/// The conversations of who is there now.
final class SupportSnapshot extends _Value {
  /// By the module alone.
  const SupportSnapshot({this.conversations = const [], this.canWrite = true, this.status = SupportStatus.idle});

  /// The last written to first. One that waits to be opened is there too, with the number 0.
  final List<ClientConversation> conversations;

  /// False for a person whom the team blocked.
  final bool canWrite;

  /// How it stands towards the server.
  final SupportStatus status;

  /// How many replies the person has not read, in all.
  int get unread => conversations.fold(0, (sum, one) => sum + one.unread);

  @override
  List<Object?> get _all => [conversations, canWrite, status];
}

/// All there is to draw of one conversation.
final class ConversationSnapshot extends _Value {
  /// By the module alone.
  const ConversationSnapshot({this.conversation, this.entries = const [], this.images = const [], this.canRate = false, this.rating, this.status = SupportStatus.idle});

  /// Null until the server knows it.
  final ClientConversation? conversation;

  /// What was said, with what is still being sent.
  final List<Entry> entries;

  /// Those added for the next message; and, as failed, those that a message had to leave without, until they are removed or another
  /// message is sent.
  final List<SupportImage> images;

  /// Whether to ask "Did this solve your problem?" now, or to let the answer be changed.
  final bool canRate;

  /// What was answered about the last solution, or null.
  final ClientRating? rating;

  /// How it stands towards the server.
  final SupportStatus status;

  @override
  List<Object?> get _all => [conversation, entries, images, canRate, rating, status];
}

/// What `rate` gives.
final class SupportResult {
  /// It arrived when [reason] is null.
  const SupportResult([this.reason]);

  /// Why it did not, or null.
  final SupportErrorReason? reason;

  /// Whether it arrived.
  bool get isOk => reason == null;

  @override
  String toString() => 'SupportResult(${reason?.code ?? 'ok'})';
}

/// What `loadImage` gives.
final class SupportFile {
  /// The [bytes], and whether they are an image; or a [reason].
  const SupportFile({this.bytes, this.isImage = false, this.reason});

  /// What the file holds, or null when it could not be loaded.
  final Uint8List? bytes;

  /// Whether the server took it for a picture, and made this one of it. Draw no other.
  final bool isImage;

  /// Why there are no bytes, or null.
  final SupportErrorReason? reason;

  /// Whether there are bytes.
  bool get isOk => bytes != null;

  @override
  String toString() => 'SupportFile(${reason?.code ?? (isImage ? 'an image' : 'a file')})';
}

/// What `Inlet.support.errors` tells.
final class SupportError {
  /// By the module alone.
  const SupportError(this.reason, {this.status, this.code});

  /// Why something did not happen.
  final SupportErrorReason reason;

  /// The status of the server's answer, or null when there was none.
  final int? status;

  /// The server's own word for it, as `support_blocked`, or null.
  final String? code;

  @override
  String toString() => 'SupportError(${[reason.code, ?status, ?code].join(' ')})';
}
