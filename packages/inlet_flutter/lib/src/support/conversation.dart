part of 'support.dart';

/// One conversation, for the screen that shows it. It holds nothing of it: the module does, and drops it when the person changes.
/// Listening to [snapshot] is what makes it asked for.
abstract final class Conversation {
  /// The ID it has now, for a route or `Inlet.support.conversation`: one of its own until the server has it, and the server's then. Both
  /// lead to it for as long as the application runs.
  String get id;

  /// All there is to draw, told as it changes. While something listens, the server is asked for news.
  ValueListenable<ConversationSnapshot> get snapshot;

  /// Writes a message of at most 10,000 characters. It takes the images added before it, and is in the snapshot at once.
  void send(String text);

  /// Adds an image to the next message, and gives the ID it has in the snapshot: the bytes of a PNG, JPEG or WebP of at most 10 MB, as
  /// `Uint8List`, or a `ui.Image`, which is made to fit; you keep it, and may dispose it at once. Nothing of it leaves before [send].
  String addImage(Object image, {String name = 'image'});

  /// Takes back an image that was not sent.
  void removeImage(String id);

  /// An image or another file of an entry, by the ID in its `attachments`. Asked for at each call, and held nowhere: keep what you show.
  Future<SupportFile> loadImage(String attachmentId);

  /// Takes a failed message away. To send it again, send its text again. One that is still being sent stays.
  void discard(String messageId);

  /// What is shown was read, as the team then sees.
  void markRead();

  /// Whether the solution that the snapshot asks about (`canRate`) helped, with a [comment] of at most 1,000 characters. Left out, what
  /// was written with this same answer stays. It is not kept for later: say so to the person when it is not `isOk`.
  Future<SupportResult> rate(RatingAnswer answer, {String? comment});

  /// Takes back the images that were not sent, for a screen that is left. What was sent still leaves.
  void release();
}

/// Who a conversation was asked for by. The one object of who is there now: signing in changes it in place, leaving replaces it.
final class _Person {
  _Person(this.owner);

  /// The hash of their user ID, empty for nobody.
  String owner;
}

final class _Conversation implements Conversation {
  _Conversation(this._module, this.at, this.person) {
    _notifier = LateNotifier(const ConversationSnapshot(), onListened: (isListenedTo) => _module._listened(this, isListenedTo: isListenedTo));
  }

  final SupportModule _module;

  /// The conversation it is now: opened, merged into another, or continued by one (SU-013, SU-017).
  String at;
  final _Person person;
  late final LateNotifier<ConversationSnapshot> _notifier;

  bool _may(String call) => _module.may('conversation.$call');

  @override
  String get id => at;

  @override
  ValueListenable<ConversationSnapshot> get snapshot => _notifier;

  @override
  void send(String text) {
    if (_may('send')) _module.core.safely(null, () => _module._send(this, text));
  }

  @override
  String addImage(Object image, {String name = 'image'}) =>
      _may('addImage') ? _module.core.safely('', () => _module._addImage(this, image, name, isOpening: false)) : '';

  @override
  void removeImage(String id) {
    if (_may('removeImage')) _module.core.safely(null, () => _module._removeImages(this, id));
  }

  @override
  Future<SupportFile> loadImage(String attachmentId) async {
    const none = SupportFile(reason: SupportErrorReason.notFound);
    return _may('loadImage') ? _module.core.safelyLater(none, () => _module._loadImage(this, attachmentId)) : none;
  }

  @override
  void discard(String messageId) {
    if (_may('discard')) _module.core.safely(null, () => _module._discard(this, messageId));
  }

  @override
  void markRead() {
    if (_may('markRead')) _module.core.safely(null, () => _module._markRead(this));
  }

  @override
  Future<SupportResult> rate(RatingAnswer answer, {String? comment}) async {
    const none = SupportResult(SupportErrorReason.notFound);
    return _may('rate') ? _module.core.safelyLater(none, () => _module._rate(this, answer, comment)) : none;
  }

  @override
  void release() {
    if (_may('release')) _module.core.safely(null, () => _module._removeImages(this, null));
  }
}
