import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart' show ValueListenable;

import '../core/client.dart';
import '../core/context.dart';
import '../core/core.dart';
import '../core/json.dart';
import '../core/late_notifier.dart';
import '../core/module.dart';
import '../core/pacer.dart';
import '../core/platform.dart' show PageChannel;
import '../core/text.dart';
import '../feedback/pictures.dart';
import 'outbox.dart';
import 'secret.dart';
import 'types.dart';

export 'types.dart';

part 'conversation.dart';

/// The options of `Inlet.support`.
final class SupportOptions extends ModuleOptions {
  /// Targets the support database with the ID [databaseId], which begins with `sup_`.
  const SupportOptions({
    required super.databaseId,
    this.getUserToken,
    this.attributes = const {},
    this.locale,
    this.identity = true,
    this.beforeSend,
    this.timeout = const Duration(seconds: 20),
    this.keepSecret = true,
  });

  /// Gives a user token of who is signed in, from your own backend, or null when nobody is. Asked only while a user ID is set. One
  /// that throws gives no token yet, and messages wait.
  final Future<String?> Function()? getUserToken;

  /// Sent with the conversations of everybody: at most 20, each a `bool`, a number or up to 256 characters.
  final Map<String, Object?> attributes;

  /// A BCP 47 tag, in place of the person's own language.
  final String? locale;

  /// Whether a message carries the session, the user and, while analytics is on, the installation.
  final bool identity;

  /// Changes a message before it is kept and sent, or drops it with null. When it throws, the message fails and does not leave.
  final SupportBeforeSend? beforeSend;

  /// How long one request may take. An image has six times as long.
  final Duration timeout;

  /// The web alone: false keeps the secret of this browser for the page, for one that shares its origin with pages of others.
  final bool keepSecret;
}

/// What people write to the team, and its answers. See `Inlet.support`.
abstract final class InletSupport {
  /// The conversations of who is there now, told as they change. While something listens, the server is asked for news.
  ValueListenable<SupportSnapshot> get snapshot;

  /// Why something did not happen, as it does not.
  Stream<SupportError> get errors;

  /// Writes a first message, and gives its conversation. [images] are as `Conversation.addImage` takes them, at most five. [email] is
  /// shown to the team as claimed, and gives access to nothing; one that cannot be an address is left out.
  Conversation openConversation({required String text, List<Object> images = const [], String? subject, String? email, String? name});

  /// One that [snapshot] lists.
  Conversation conversation(String id);

  /// Asks now, for the list and for what is listened to, and ends when it is answered or could not be.
  Future<void> refresh();

  /// Merged into those of who is there now, null removing one. They go back to those of the options when the person leaves.
  void setAttributes(Map<String, Object?> attributes);

  /// Deletes the secret of this device and every message that waits, whoever wrote it. What was written without a user token can then
  /// not be read here any more.
  Future<void> forget();

  /// Sends what waits, and ends when all has left or cannot, or [timeout] is over.
  Future<void> flush({Duration timeout});
}

const _capability = 'support';
const _longestText = 10000;
const _longestComment = 1000;
const _mostImages = 5;
const _largestImage = 10 * 1024 * 1024;
const _mostPixels = 25000000;

/// What the server gives a file as. Any other answer is of something in front of it, as a network that asks to sign in.
const _fileTypes = {'image/webp', 'application/octet-stream'};

/// What goes on the wire beside `messageId` and `attachmentIds` (section 9.1). The server refuses any other field.
const _fields = ['text', 'subject', 'email', 'name', 'context', 'attributes', 'userId', 'sessionId', 'installationId'];
const _ofAnOpening = {'subject', 'email', 'name'};

/// Refused messages, and conversations that are not there, kept to be shown as such.
const _mostFailed = 50;

/// An answer has 500 entries, and a conversation a bounded number: a server that always says `more` is broken.
const _mostPages = 100;

/// SU-040, when the server does not say.
const _shownEvery = 5;
const _listEvery = 60;

/// How long "nobody is signed in" from `getUserToken` is believed.
const _nobodyFor = Duration(minutes: 1);
const _list = 'list';

/// Where a `429` pauses, beside a conversation of which it is not known whether it is closed.
const _openings = 'conversations';
const _messages = 'messages';
const _uploads = 'uploads';
const _reads = 'reads';

/// Of one that belongs to nobody who will ever be there.
const _closedOwner = 'closed';

/// In [_Said.wait]: never again, or after a wait that grows.
const _never = Duration(microseconds: -2);
const _later = Duration(microseconds: -1);

final _tokenForm = RegExp(r'^iut_([A-Za-z0-9_-]{1,8000})\.[A-Za-z0-9_-]{1,200}$');
final _codeForm = RegExp(r'^[a-z][a-z0-9_]{0,63}$');
final _attributeKey = RegExp(r'^[A-Za-z][A-Za-z0-9_]{0,39}$');

/// What the server takes for an address (EM-011).
final _address = RegExp(
  r"^[A-Za-z0-9_.!#$%&'*+/=?^`{|}~\-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}\-]{0,61}[\p{L}\p{N}\p{M}])?\.)+(?!\d+$)[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}\-]{0,61}[\p{L}\p{N}\p{M}])?$",
  unicode: true,
);

/// What a request, or what stands before it, ended with.
final class _Said {
  const _Said({this.body, this.bytes, this.token = '', this.secret = ''})
    : reason = null, status = null, code = '', wait = _never, isLeft = false, isQuiet = false;
  const _Said.no(SupportErrorReason this.reason, {this.status, this.code = '', this.wait = _never, this.isQuiet = false, this.isLeft = false})
    : body = null, bytes = null, token = '', secret = '';

  /// The person changed meanwhile, or the module closed: it is nobody's any more.
  static const left = _Said.no(SupportErrorReason.notFound, isLeft: true);

  /// An answer that is none of Inlet's, as from a network that answers for the server: asked again.
  static const malformed = _Said.no(SupportErrorReason.network, wait: _later);

  final Object? body;
  final Uint8List? bytes;

  /// The proof, of what [SupportModule._authorize] gives.
  final String token;
  final String secret;
  final SupportErrorReason? reason;
  final int? status;
  final String code;
  final Duration wait;
  final bool isLeft;

  /// Told already.
  final bool isQuiet;

  bool get isOk => reason == null;
}

final class _Token {
  _Token(this.value, this.since, this.lasts, {this.isRefused = false});

  /// Null: nobody is signed in.
  final String? value;
  final ({Duration ticks, int at}) since;
  final Duration? lasts;

  /// Two that serve nothing were given: none is asked for until something happens.
  final bool isRefused;
}

/// What is held of one conversation.
final class _Held {
  ClientConversation? conversation;
  List<SentEntry> entries = const [];
  String? cursor;
  bool isLoaded = false;
  bool isMissing = false;

  /// The position the person saw, until the server knows.
  int? readTo;

  /// The last it took, as JSON.
  String attributes = '{}';
}

typedef _File = ({Future<Uint8List?> bytes, String mediaType});

/// The module behind [InletSupport].
///
/// One person at a time. [_person] is who is there now, and [_turn] counts how often that changed. Whatever waits for something remembers
/// the turn it began in, and is worth nothing in another: its answer is dropped, its token too, and it touches no secret. A message
/// carries whose it is, and is looked for by that.
///
/// What a person reads and writes, their token and the secret of the device are in no message, stream or name.
final class SupportModule extends InletModule<SupportOptions> implements InletSupport {
  /// By `Inlet` alone.
  SupportModule(super.core) : super(name: 'support', prefix: 'sup_');

  /// Those of this run that are not over: one that closes goes on for two seconds beside the next, and must hear who leaves.
  static final _living = <SupportModule>{};

  late final _secret = DeviceSecret(core.store);
  late final _outbox = Outbox(core);
  late final _notifier = LateNotifier(const SupportSnapshot(), onListened: (isListenedTo) => _listened(null, isListenedTo: isListenedTo));
  final _errors = StreamController<SupportError>.broadcast();
  final _dice = Random();
  final _opening = Completer<bool>();
  bool _isOpened = false;

  /// Who came and left before the store could be read, to be told to what is found there.
  final _early = <String>[];
  bool _isForgetDue = false;

  _Person _person = _Person(_closedOwner);
  int _turn = 0;
  int _forgets = 0;

  /// Every conversation a screen may hold; and those that are listened to, which are held here.
  List<WeakReference<_Conversation>> _given = [];
  final _shown = <_Conversation>{};

  // --- Of the person who is there, and dropped with them ([_reset])
  List<ClientConversation> _conversations = [];
  String? _listCursor;
  bool _isLoaded = false;
  Map<String, _Held> _held = {};
  bool _canWrite = true;
  SupportStatus _status = SupportStatus.idle;
  Map<String, Object> _attributes = {};
  _Token? _token;
  Future<_Said>? _asking;
  List<({Picture picture, _Conversation by})> _composing = [];

  /// Images that a message had to leave without (SU-041).
  List<({SupportImage image, String at})> _leftOut = [];

  /// The bytes of images not uploaded yet, or that may have to be again. In memory alone.
  final _files = <String, _File>{};

  /// Counts what this module changed by itself, and when: a read that left before says nothing of it.
  int _writes = 0;
  int _wroteAt = 0;

  /// Keys of our own whose conversation was opened, and what it is now.
  final _opened = <String, String>{};
  Future<void> _rated = Future.value();

  // --- Reading (SU-167)
  final _asks = <String, Future<void>>{};
  final _saying = <String, Future<_Said>>{};

  /// When each is asked for again, by the engine's clock.
  final _due = <String, Duration>{};
  int _shownSeconds = _shownEvery;
  int _listSeconds = _listEvery;
  late Pacer _reading = Pacer(core.clock);

  /// What the server asked for, which nothing shortens.
  late Pacer _readingPause = Pacer(core.clock);

  /// The server refuses to be read: until something happens.
  bool _isStopped = false;
  PageChannel? _channel;

  // --- Sending
  Future<void>? _draining;

  /// How many of an earlier run are taken in one turn, and whether some are still to be.
  static const _atOnce = 4;
  bool _isLoading = false;
  bool _hasFound = false;
  bool _isWoken = false;
  late Pacer _sending = Pacer(core.clock);
  late Pacer _sendingPause = Pacer(core.clock);
  final _pauses = <String, Pacer>{};
  Duration? _missingUntil;

  /// The one timer, and what it is for.
  Duration? _alarm;

  // --- What an application calls ---

  @override
  ValueListenable<SupportSnapshot> get snapshot => _notifier;

  @override
  Stream<SupportError> get errors => _errors.stream;

  @override
  Conversation openConversation({required String text, List<Object> images = const [], String? subject, String? email, String? name}) {
    if (!may('openConversation')) return _Conversation(this, uuidV4(), _Person(_closedOwner));
    final conversation = _Conversation(this, uuidV4(), _person);
    core.safely(null, () {
      _give(conversation);
      for (final image in images) {
        _addImage(conversation, image, 'image', isOpening: true);
      }
      _write(conversation, {'text': text, 'subject': ?subject, 'email': ?email, 'name': ?name}, isOpening: true);
    });
    return conversation;
  }

  @override
  Conversation conversation(String id) {
    if (!may('conversation')) return _Conversation(this, id, _Person(_closedOwner));
    final at = _opened[id] ?? id;
    for (final one in _alive) {
      // The same for each call: one that is made as a widget is built keeps the images that were added.
      if (one.at == at && identical(one.person, _person)) return one;
    }
    final made = _Conversation(this, at, _person);
    core.safely(null, () => _give(made));
    return made;
  }

  @override
  Future<void> refresh() async {
    if (!may('refresh') || core.isMuted) return;
    await core.safelyLater(null, () async {
      await _untilOpened();
      if (!_isActive) return;
      _sendNow();
      await Future.wait([for (final key in [_list, ..._shownKeys]) _ask(key)]);
    });
  }

  @override
  void setAttributes(Map<String, Object?> attributes) {
    if (may('setAttributes')) core.safely(null, () => _attributes = _merged(_attributes, attributes));
  }

  @override
  Future<void> forget() async {
    if (!may('forget')) return;
    core.safely(null, () {
      _isForgetDue = !_isOpened;
      _forgets += 1;
      _secret.forget();
      _outbox.forget();
      // Another object: nothing that is on its way is theirs any more.
      _person = _Person(_person.owner);
      _composing = [];
      _opened.clear();
      _reset();
      _tellTheClosing(null);
    });
    await _untilOpened();
  }

  /// Not for ever: an application that awaits this in `app`, before it makes its binding, would never open.
  Future<void> _untilOpened() => core.within(InletCore.flushTimeout, () => _opening.future);

  // --- The module's life ---

  bool get _isActive => _isOpened && !core.isMuted && !core.isOver;

  @override
  void start() {
    final given = options;
    if (given == null) return;
    _living.add(this);
    _secret.open(ending, isKept: given.keepSecret || core.platform.os.platform != 'web');
    _person = _Person(ownerOf(core.identity.userId));
    _early.insertAll(0, core.usersBefore.map(ownerOf));
    // Nobody yet is not a sign-out: the application may say who it is in a moment.
    if (_person.owner.isNotEmpty) _early.add(_person.owner);
    _tellTheClosing(_person.owner);
    _attributes = _merged(const {}, given.attributes);
    // The words of a person: not for the other pages of an origin that is shared.
    if (given.keepSecret && !core.isMuted) _channel = core.platform.openChannel('$sdkName:$_capability:$ending', (text) => core.safely(null, () => _hearTab(text)));
  }

  @override
  void opened() {
    _isOpened = true;
    if (_isForgetDue) {
      _secret.forget();
      _outbox.forget(isOfEarlierRuns: true);
    } else {
      _early.forEach(_secret.follow);
      // What nobody had written is of the first who signed in since.
      final first = _early.where((owner) => owner.isNotEmpty).firstOrNull;
      if (first != null) _outbox.stamp(first, isOfEarlierRuns: true);
    }
    _early.clear();
    _passWhatIsRaw();
    if (!_opening.isCompleted) _opening.complete(true);
    _changed();
    _kick();
  }

  @override
  void refused() {
    // What was written stays on the device: a later run knows its version.
    if (!_opening.isCompleted) _opening.complete(false);
  }

  @override
  void inFront() => _look();

  @override
  void looked() {
    // One of another conversation may have been claimed meanwhile.
    final (:isFound, :isMore) = _outbox.load(_person.owner, ending, most: _atOnce);
    _hasFound = _hasFound || isFound;
    _isLoading = isMore;
    // Each is written under this run: twenty of them are not for one frame (9.5). None leaves before the last was found, or one that is
    // written now would go before them.
    if (isMore) return core.after(Duration.zero, looked);
    if (!_hasFound) return;
    _hasFound = false;
    _passWhatIsRaw();
    _changed();
    _kick();
  }

  @override
  void hidden() => _kick();

  @override
  void shown(Duration away) {
    _due.clear();
    _sendNow();
    _look();
  }

  @override
  Future<void> sendAll() async {
    if (!_isActive) return;
    while (_isLoading && !core.isOver) {
      await core.wait(Duration.zero);
    }
    _sendNow();
    for (var going = _draining; going != null; going = _draining) {
      await going;
    }
  }

  /// Said to nobody any more; what waits still leaves, for a moment.
  @override
  void stop() {
    _composing = [];
    _notifier
      ..value = const SupportSnapshot()
      ..close();
    for (final one in _alive) {
      one._notifier
        ..value = const ConversationSnapshot()
        ..close();
    }
    _shown.clear();
    _channel?.close();
    _channel = null;
    refused();
  }

  @override
  void closed() {
    _living.remove(this);
    _person = _Person(_closedOwner);
    _reset();
    unawaited(_errors.close());
  }

  /// SU-165: also before it starts, and once it is closed.
  @override
  bool get hearsOfEveryUser => !core.isMuted;

  @override
  void userChanged() {
    final owner = ownerOf(core.identity.userId);
    if (_isOpened || core.store.isOpen) _secret.follow(owner);
    if (!_isOpened) _early.add(owner);
    if (owner.isNotEmpty) _outbox.stamp(owner);
    _tellTheClosing(owner);
    if (options == null || owner == _person.owner) return;
    if (_person.owner.isEmpty) {
      // Signing in: the same person goes on, with what they wrote (SU-033). Anything else is somebody else.
      _person.owner = owner;
    } else {
      _person = _Person(owner);
      _attributes = _merged(const {}, options?.attributes ?? const {});
      _opened.clear();
    }
    _reset();
    if (!isStarted || !_isOpened) return;
    if (_outbox.load(owner, ending).isFound) _passWhatIsRaw();
    _changed();
    _sendNow();
    _look();
  }

  void _tellTheClosing(String? owner) => tellTheClosing(owner, by: this);

  /// One that closes sends nothing more once somebody else than [owner] is there, or, with null, what waits was forgotten: what it had
  /// is on the device.
  static void tellTheClosing(String? owner, {SupportModule? by}) {
    for (final other in _living.toList()) {
      if (other == by || other.isStarted || other._person.owner == owner) continue;
      other._person = _Person(_closedOwner);
      other._reset();
    }
  }

  @override
  void forgetInstallation() => _outbox.forgetInstallation();

  // --- Who is there (SU-164, SU-165) ---

  /// Whose something is, as it is kept: never the ID itself.
  static String ownerOf(String? userId) => userId == null ? '' : _hashOf('user $userId');

  static String _hashOf(String value) => sha256Hex('inlet-support:$value');

  /// What is held of the person before, whoever comes next.
  void _reset() {
    _turn += 1;
    _wrote();
    _conversations = [];
    _listCursor = null;
    _isLoaded = false;
    _held = {};
    _canWrite = true;
    _status = SupportStatus.idle;
    _token = null;
    _asking = null;
    _leftOut = [];
    _composing = [for (final one in _composing) if (_isHere(one.by)) one];
    _outbox.items = [for (final item in _outbox.items) if (item.owner == _person.owner) item];
    final kept = {
      for (final one in _composing) one.picture.id,
      for (final item in _outbox.items) for (final picture in item.pictures) picture.id,
    };
    _files.removeWhere((id, _) => !kept.contains(id));
    _asks.clear();
    _saying.clear();
    _due.clear();
    _reading = Pacer(core.clock);
    _readingPause = Pacer(core.clock);
    _sending = Pacer(core.clock);
    _sendingPause = Pacer(core.clock);
    _pauses.clear();
    _isStopped = false;
    _changed();
  }

  /// The secret is gone: its conversations cannot be read. What waits for one opens another (SU-168).
  void _startOver() {
    _conversations = [];
    _listCursor = null;
    _isLoaded = false;
    _status = SupportStatus.idle;
    _held = {};
    _wrote();
    _changed();
  }

  void _wrote() {
    _writes += 1;
    _wroteAt = core.clock.now();
  }

  /// Which device writes, for [Item.device].
  String get _device {
    final secret = _secret.of(_person.owner);
    return secret.isEmpty ? '' : _hashOf(secret);
  }

  bool _isHere(_Conversation by) => isStarted && by.person.owner == _person.owner;

  void _notHere() => _report(const _Said.no(SupportErrorReason.notFound));

  /// The user ID and the end of a token (FD-036), in milliseconds, read and not verified: only to compare the ID with the one that is
  /// set.
  static ({String user, int ends})? _claimsOf(String token) {
    final payload = _tokenForm.firstMatch(token)?[1];
    if (payload == null) return null;
    try {
      if (readJson(utf8.decode(base64Url.decode(base64Url.normalize(payload)))) case [_, final String user, _, _, final num ends, ...]) {
        return (user: user, ends: (ends * 1000).toInt());
      }
    } on Object {
      // None of ours.
    }
    return null;
  }

  bool get _hasTokens => options?.getUserToken != null && core.identity.userId != null;

  /// Who asks, for one request: a token, or an empty one when nobody is signed in. Not `isOk` while there should be one and is not.
  Future<_Said> _tokenOf(int turn) async {
    if (!_hasTokens) return const _Said();
    final token = _token;
    if (token != null) {
      if (token.isRefused) return const _Said.no(SupportErrorReason.tokenUnavailable, wait: _later, isQuiet: true);
      final lasts = token.lasts;
      if (lasts == null || core.clock.since(token.since) < lasts) return _Said(token: token.value ?? '');
    }
    final said = await (_asking ??= _askForToken(turn));
    return turn == _turn ? said : _Said.left;
  }

  Future<_Said> _askForToken(int turn) async {
    final hook = options?.getUserToken;
    final user = core.identity.userId;
    // Lets [_asking] be held before anything of it ends.
    await null;
    var said = _Said.left;
    for (var attempt = 0; attempt < 2 && hook != null && turn == _turn; attempt += 1) {
      final given = await core.within(_timeout, () => core.askLater('getUserToken', hook));
      if (turn != _turn) return _Said.left;
      final since = core.clock.moment();
      said = const _Said.no(SupportErrorReason.tokenUnavailable, wait: _later);
      // It threw, or never answered.
      if (given == null) break;
      final value = given.given;
      if (value == null) {
        _token = _Token(null, since, _nobodyFor);
        said = const _Said();
        break;
      }
      final claims = _claimsOf(value);
      if (claims != null && claims.user == user) {
        // A minute before its end. One that ends sooner by this clock is a clock that is wrong: used until it is refused.
        final left = Duration(milliseconds: claims.ends - core.clock.now()) - const Duration(minutes: 1);
        _token = _Token(value, since, left > Duration.zero ? left : null);
        said = _Said(token: value);
        break;
      }
      if (attempt == 0) {
        core.say('getUserToken gave a token that is not one of the user ID that is set.');
        _report(said);
      } else {
        _token = _Token(null, since, null, isRefused: true);
      }
      if (turn != _turn) return _Said.left;
    }
    _asking = null;
    return said;
  }

  // --- One request ---

  Duration get _timeout => options?.timeout ?? Client.timeout;

  static String _pathOf(String key) => key == _list ? '/conversations' : '/conversations/${Uri.encodeComponent(key)}';

  /// What stands for the person: checked, and of this turn.
  Future<_Said> _authorize(int turn) async {
    if (!await core.health.lists(_capability)) {
      if (turn != _turn || core.isOver) return _Said.left;
      if (!core.health.isKnown) {
        final left = core.health.left;
        return _Said.no(SupportErrorReason.network, wait: left > Duration.zero ? left : _later);
      }
      final now = core.clock.ticks();
      final until = _missingUntil;
      final isTold = until != null && now < until;
      final wait = core.health.untilNext(_capability);
      if (!isTold) _missingUntil = now + wait;
      return _Said.no(SupportErrorReason.capabilityMissing, wait: wait > Duration.zero ? wait : _later, isQuiet: isTold);
    }
    if (turn != _turn) return _Said.left;
    final proof = await _tokenOf(turn);
    if (turn != _turn || !proof.isOk) return turn == _turn ? proof : _Said.left;
    return _Said(token: proof.token, secret: _secret.of(_person.owner));
  }

  /// One request as the person of [turn], and what the server said. A refusal of the proof is dealt with here: a secret that ended is
  /// dropped, a token is asked for once more. An answer that is `isOk` may come in another turn.
  Future<_Said> _call(int turn, String method, String path, {Body? body, bool isLarge = false}) async {
    var isAgain = false;
    while (true) {
      final proof = await _authorize(turn);
      if (!proof.isOk) return proof;
      // Nothing between here and the request may wait, or it could leave as somebody else's.
      if (turn != _turn || core.isOver) return _Said.left;
      final said = await _exchange(method, path, body, proof, isLarge: isLarge);
      if (said.isOk) {
        // SU-033: both together were a claim. The conversations are the user's now.
        if (proof.token.isNotEmpty && proof.secret.isNotEmpty) _secret.drop(proof.secret);
        if (turn == _turn && _status == SupportStatus.waitingForToken) _setStatus(_isLoaded ? SupportStatus.ready : SupportStatus.loading);
        return said;
      }
      if (turn != _turn || core.isOver) return _Said.left;
      if (said.code == 'participant_invalid' && proof.secret.isNotEmpty) {
        _secret.drop(proof.secret);
        if (proof.token.isNotEmpty) continue;
        _startOver();
        return _Said.no(SupportErrorReason.refused, status: said.status, code: said.code, wait: Duration.zero);
      }
      if (said.code == 'user_token_invalid' && proof.token.isNotEmpty) {
        if (_token?.value == proof.token) _token = isAgain ? _Token(null, core.clock.moment(), null, isRefused: true) : null;
        if (!isAgain) {
          isAgain = true;
          continue;
        }
        return _Said.no(SupportErrorReason.tokenUnavailable, status: said.status, code: said.code, wait: _later);
      }
      if (said.code == 'user_token_required') {
        // That there is none is not believed for a minute more. SU-034: somebody may still sign in.
        _token = null;
        return _Said.no(SupportErrorReason.tokenUnavailable, status: said.status, code: said.code, wait: options?.getUserToken == null ? _never : _later);
      }
      return said;
    }
  }

  /// A refusal of something in front of Inlet comes here as no answer at all (`Client`). But a 413: the same image would be
  /// too large each time, and hold back all that waits behind it.
  Future<_Said> _exchange(String method, String path, Body? body, _Said proof, {required bool isLarge}) async {
    final database = Uri.encodeComponent(options?.databaseId ?? '');
    final answer = await core.client.send(
      method,
      '/v1/support-databases/$database/client$path',
      headers: {
        if (proof.token.isNotEmpty) 'Inlet-User-Token': proof.token,
        if (proof.secret.isNotEmpty) 'Inlet-Participant': proof.secret,
      },
      body: body,
      timeout: _timeout * (isLarge ? 6 : 1),
    );
    final status = answer.status;
    if (status == 0) return _Said.no(answer.reason == 'timeout' ? SupportErrorReason.timeout : SupportErrorReason.network, wait: _later);
    if (answer.isOk) {
      final isAnswer = status == 204 || answer.body is Map<String, Object?> || (isLarge && method == 'GET' && _fileTypes.contains(answer.mediaType));
      return isAnswer ? _Said(body: answer.body, bytes: answer.bytes) : _Said.no(SupportErrorReason.network, status: status, wait: _later);
    }
    final code = switch (answer.body) {
      {'error': {'code': final String code}} when _codeForm.hasMatch(code) => code,
      _ => '',
    };
    final asked = answer.retryAfter;
    if (status == 429) {
      return _Said.no(SupportErrorReason.rateLimited, status: status, code: code, wait: asked > Duration.zero ? asked : const Duration(minutes: 1));
    }
    if (status < 400 || status >= 500) {
      return _Said.no(SupportErrorReason.network, status: status, code: code, wait: status == 503 && asked > Duration.zero ? asked : _later);
    }
    final reason = code == 'support_blocked' ? SupportErrorReason.blocked : status == 404 ? SupportErrorReason.notFound : SupportErrorReason.refused;
    return _Said.no(reason, status: status, code: code);
  }

  /// [go] with a proof, or alone of all windows in making the device that will be one: two at once would each get a secret, and one
  /// would be lost.
  ///
  /// ponytail: a value in the store, which the tabs of a browser do not take in one step. The second then has a secret for its page
  /// alone; Web Locks would close it.
  Future<_Said> _proven(int turn, Future<_Said> Function() go, {bool isLarge = false}) async {
    final proof = await _authorize(turn);
    if (!proof.isOk) return proof;
    if (turn != _turn) return _Said.left;
    if (proof.token.isNotEmpty || proof.secret.isNotEmpty) return go();
    final lock = 'support-lock-$ending';
    final by = '${core.runs.id} $hashCode';
    while (!core.store.create(lock, {'by': by, 'at': core.clock.now(), 'isLarge': isLarge})) {
      final held = core.store.read(lock);
      final age = switch (held?['at']) { final int at => core.clock.now() - at, _ => null };
      // One request long at most: whoever has it for longer was killed, or is asleep.
      if (age == null || age < 0 || age > _timeout.inMilliseconds * (held?['isLarge'] == true ? 6 : 1)) {
        core.store.remove(lock);
        continue;
      }
      await core.wait(Pacer.between);
      if (turn != _turn || core.isOver) return _Said.left;
    }
    try {
      return await go();
    } finally {
      // Another tab sees what is written a moment later, and may have the lock before.
      if (core.platform.os.platform == 'web') await core.wait(const Duration(milliseconds: 50));
      if (core.store.read(lock)?['by'] == by) core.store.remove(lock);
    }
  }

  /// SU-031: the secret of the device that was just made.
  void _keepSecret(Object? secret) {
    if (!DeviceSecret.isOne(secret) || secret is! String) return;
    if (!_secret.keep(secret, _person.owner)) {
      core.say('The secret that is on the device stays there: what is written here is read in this run alone.');
    }
  }

  // --- Writing (SU-163) ---

  SupportErrorReason? _failureOf(Item item) => item.reason ?? (item.pictures.any(_isLost) ? SupportErrorReason.imagesLost : null);

  /// Pictures are in memory alone: after a restart, or once their person left, those not uploaded are gone.
  bool _isLost(Picture picture) => !picture.isLeft && picture.attachmentId == null && !_files.containsKey(picture.id);

  bool _isUploading(Picture picture) => !picture.isLeft && picture.attachmentId == null && _files.containsKey(picture.id);

  SupportImage _imageOf(Picture picture, {bool isAdded = false}) => SupportImage(
    id: picture.id,
    name: picture.name,
    state: picture.isLeft || _isLost(picture)
        ? SupportImageState.failed
        : isAdded
        ? SupportImageState.added
        : picture.attachmentId == null
        ? SupportImageState.uploading
        : SupportImageState.uploaded,
  );

  /// The next to leave. What waits for its route holds back the rest of its conversation, and no other.
  Item? get _next {
    final waiting = <String>{};
    for (final item in _outbox.items) {
      if (_failureOf(item) != null || waiting.contains(item.conversation)) continue;
      if (!item.isRaw && !_isPaused(_routeOf(item))) return item;
      waiting.add(item.conversation);
    }
    return null;
  }

  String? get _nextRead => _isPaused(_reads) ? null : _held.keys.where((key) => _held[key]?.readTo != null).firstOrNull;

  /// Where it goes first. A message to a conversation that is closed counts as an opening (SU-013).
  String _routeOf(Item item) {
    if (item.pictures.any(_isUploading)) return _uploads;
    final known = _known(item.conversation);
    if (!isOpened(item.conversation) || known?.writable == false) return _openings;
    return known == null ? item.conversation : _messages;
  }

  bool _isPaused(String route) => !(_pauses[route]?.isOpen ?? true);

  void _send(_Conversation by, String text) => _isHere(by) ? _write(by, {'text': text}, isOpening: false) : _notHere();

  /// [isOpening]: from `openConversation`, with images of its own.
  void _write(_Conversation by, Map<String, Object?> said, {required bool isOpening}) {
    final held = _held[by.at];
    final at = _outbox.nextTime();
    final waiting = _outbox.items.where((other) => _failureOf(other) == null).length;
    final item = Item(
      key: _outbox.newKey(at, ending),
      messageId: uuidV4(),
      owner: _person.owner,
      conversation: by.at,
      body: {
        ...said,
        if (writeJson(_attributes) != (held?.attributes ?? '{}')) 'attributes': {..._attributes},
        if (options?.identity ?? true) ...{'sessionId': ?core.identity.sessionId(isActivity: true), 'userId': ?core.identity.userId},
      },
      at: at,
      after: held?.entries.lastOrNull?.id ?? (isOpened(by.at) ? null : ''),
    )..isRaw = true;
    // One added by hand was shown as failed before they sent. One given with an opening was not: that message fails.
    item.pictures = [for (final one in _composing) if (identical(one.by, by) && (isOpening || !one.picture.isLeft)) one.picture];
    _composing = [for (final one in _composing) if (!identical(one.by, by)) one];
    _leftOut = [for (final one in _leftOut) if (one.at != by.at) one];
    final wrong = waiting >= Outbox.most
        ? 'too many messages wait'
        : item.pictures.length > _mostImages
        ? 'it has more than $_mostImages images'
        : item.pictures.any((picture) => picture.isLeft)
        ? 'an image of it is refused'
        : _wrongWith(item.body);
    if (wrong != null) {
      _outbox.items.add(item);
      _fail(item, wrong);
    } else if (_isOpened) {
      _pass(item);
    } else {
      _outbox.items.add(item);
      if (!_outbox.add(item)) _fail(item, 'it is no JSON');
    }
    _changed();
    _sendNow();
  }

  static String? _wrongWith(Map<String, Object?> body) => switch (body['text']) {
    final String text when text.length <= _longestText && trimText(text).isNotEmpty => null,
    _ => 'its text is empty or too long',
  };

  /// It cannot leave, and is shown as such.
  void _fail(Item item, String why) {
    item.body = {'text': item.text};
    core.say('A message was not taken: $why.');
    _refuse(item, const _Said.no(SupportErrorReason.refused));
  }

  void _passWhatIsRaw() {
    for (final item in _outbox.items.toList()) {
      if (item.isRaw && item.reason == null) _pass(item);
    }
  }

  /// Through `beforeSend`, once, and to the device: once the version is known. What it leaves in memory is of who is there now.
  void _pass(Item item) {
    final body = {
      ...item.body,
      'context': _context(),
      if (options?.identity ?? true) 'installationId': ?core.identity.installationFor(isConfig: false),
    };
    // As who wrote it: the hook may sign them out.
    final device = _token?.value != null || !_isOpened ? null : _device;
    final hook = options?.beforeSend;
    final forgets = _forgets;
    // A copy: what broke half-way changed nothing of what is shown, and what is queued is what is sent each time.
    final given = hook == null ? (given: body) : core.ask('beforeSend', () => hook(readObject(writeJson(body)) ?? const {}));
    if (forgets != _forgets) return;
    _outbox.items.remove(item);
    if (given != null && given.given == null) {
      core.say('beforeSend dropped a message.');
      _forgetFiles(item);
      return _outbox.settle(item);
    }
    final checked = given == null ? null : _checked(given.given ?? const {});
    if (checked != null) {
      item
        ..body = checked
        ..isRaw = false
        ..device = device;
    }
    // In its place among those that wait: it was written before those that came since.
    final after = _outbox.items.indexWhere((other) => other.at > item.at);
    _outbox.items.insert(after < 0 ? _outbox.items.length : after, item);
    if (checked == null || !_outbox.add(item)) _fail(item, 'beforeSend threw, or gave no message');
    // The hook may have signed them out: it waits on the device then.
    if (item.owner != _person.owner) {
      _outbox.items.remove(item);
      _forgetFiles(item);
    }
  }

  Map<String, Object?> _context() {
    final os = core.platform.os;
    final release = core.release;
    String? short(String? text) => text == null || trimText(text).isEmpty ? null : truncateText(trimText(text), 64);
    return {
      'platform': os.platform,
      'os': osFacts(os),
      'runtime': ?runtimeFacts(os),
      'locale': ?(languageTag(options?.locale ?? '') ?? localeTag),
      'app': {'version': ?short(release?.version), 'build': ?short(release?.build), 'id': ?short(release?.id)},
      'sdk': sdkFacts,
    };
  }

  /// What the server would refuse is said now, also to somebody who is offline. Null when it is no message.
  Map<String, Object?>? _checked(Map<String, Object?> given) {
    final body = readObject(writeJson({for (final field in _fields) field: ?given[field]}));
    if (body == null || _wrongWith(body) != null) return null;
    if (body['email'] case final email?) {
      // SU-035: typed by the person, and it may be half of one. The server would refuse the whole message for it.
      final address = email is String ? trimText(email) : '';
      if (address.length <= 254 && _address.hasMatch(address)) {
        body['email'] = address;
      } else {
        body.remove('email');
        core.say('The address was left out: it cannot be one.');
      }
    }
    for (final (field, most) in const [('subject', 200), ('name', 100)]) {
      if (body[field] case final value?) body[field] = truncateText('$value', most);
    }
    if (body.containsKey('attributes')) body['attributes'] = _merged(const {}, switch (body['attributes']) { final Map<String, Object?> map => map, _ => const {} });
    return body;
  }

  /// Section 9.1, bounded as Remote Config bounds them: one that the server refuses would take the message with it.
  Map<String, Object> _merged(Map<String, Object> held, Map<String, Object?> given) {
    final next = {...held};
    for (final MapEntry(:key, :value) in given.entries) {
      final fits = value is bool || (value is num && value.isFinite) || (value is String && value.length <= 256);
      if (value == null) {
        next.remove(key);
      } else if (!fits || !_attributeKey.hasMatch(key) || (!next.containsKey(key) && next.length >= 20)) {
        core.say('An attribute was left out: a key is a letter, then up to 39 letters, digits or underscores; a value a bool, a number or up to 256 characters; and there are at most 20.');
      } else {
        next[key] = value;
      }
    }
    return next;
  }

  /// Something happened: no wait but the server's own stands in the way.
  void _sendNow() {
    _isStopped = false;
    core.health.hurry();
    if (_token?.isRefused ?? false) _token = null;
    _sending.answered();
    if (!_reading.isOpen) {
      _reading.answered();
      _due.clear();
    }
    _kick();
  }

  void _kick() {
    if (!_isActive || _isLoading) return;
    _isWoken = true;
    _draining ??= core.safelyLater(null, _drain).whenComplete(() {
      _draining = null;
      // Asked for between its last look and now.
      if (_isWoken) _kick();
    });
  }

  /// One thing after the other, with a rest between two, and one caller at a time.
  Future<void> _drain() async {
    await null;
    while (_isActive) {
      _isWoken = false;
      final item = _next;
      final read = item == null ? _nextRead : null;
      if (item == null && read == null) {
        final waits = [for (final one in _pauses.values) if (!one.isOpen) one.left];
        if (waits.isNotEmpty) _wakeIn(waits.reduce((a, b) => a < b ? a : b));
        return;
      }
      final wait = _sending.left > _sendingPause.left ? _sending.left : _sendingPause.left;
      if (wait > Duration.zero) return _wakeIn(wait);
      final turn = _turn;
      // As it is now: an upload that ends makes it a message.
      final said = item != null ? await _deliver(turn, item) : await _sayRead(turn, read ?? '');
      if (core.isOver) return;
      if (turn == _turn) {
        if (said.isOk) {
          _sending.answered();
        } else if (!said.isLeft) {
          if (said.reason == SupportErrorReason.rateLimited) {
            (_pauses[item == null ? _reads : _routeOf(item)] ??= Pacer(core.clock)).paused(said.wait);
          } else if (said.wait > Duration.zero) {
            _sendingPause.paused(said.wait);
          } else if (said.wait != Duration.zero) {
            _sending.failed();
          }
          _setStatusBy(said);
          _report(said);
        }
      }
      await core.wait(Pacer.between);
    }
  }

  /// One timer for all that waits, for the soonest of it.
  void _wakeIn(Duration time) {
    final at = core.clock.ticks() + time;
    final alarm = _alarm;
    if (alarm != null && alarm <= at) return;
    _alarm = at;
    core.after(time, () {
      // One that was sooner has taken its place.
      if (_alarm != at) return;
      _alarm = null;
      _kick();
      _look();
    });
  }

  /// One attempt at a message. `isOk` when it was answered, whatever the answer; else it is to be tried again.
  Future<_Said> _deliver(int turn, Item item) async {
    if (!_outbox.claim(item)) {
      // Another window has it, or was told to forget.
      _changed();
      return const _Said();
    }
    for (final picture in item.pictures) {
      if (!_isUploading(picture)) continue;
      final uploaded = await _upload(turn, item, picture);
      if (!uploaded.isOk) return uploaded;
      if (turn != _turn) return _Said.left;
    }
    if (_failureOf(item) != null) return const _Said();
    final proof = await _authorize(turn);
    if (!proof.isOk) return proof;
    if (turn != _turn) return _Said.left;
    // The device it leaves with.
    final by = _device;
    // Whoever it was written as cannot prove it any more: their secret went when they left.
    if (proof.token.isEmpty && proof.secret.isEmpty && isOpened(item.conversation)) _move(item.conversation, uuidV4());
    final person = _person;
    final opens = !isOpened(item.conversation);
    final said = await _proven(turn, () async {
      // It may have waited for another window to make the device, and been forgotten there.
      if (!_outbox.claim(item)) return const _Said();
      final ids = [for (final picture in item.pictures) if (!picture.isLeft) ?picture.attachmentId];
      final body = {
        'messageId': item.messageId,
        for (final MapEntry(:key, :value) in item.body.entries)
          if (opens || !_ofAnOpening.contains(key)) key: value,
        if (ids.isNotEmpty) 'attachmentIds': ids,
      };
      final answer = await _call(turn, 'POST', opens ? _pathOf(_list) : '${_pathOf(item.conversation)}/messages', body: Body.json(body));
      if (!answer.isOk) return answer;
      final written = answer.body;
      final conversation = written is Map<String, Object?> ? _conversationOf(written['conversation']) : null;
      final entry = written is Map<String, Object?> ? _entryOf(written['entry']) : null;
      if (written is! Map<String, Object?> || conversation == null || entry == null) return _Said.malformed;
      // Within the lock, since it keeps the secret of the device.
      _delivered(person, item, written, conversation, entry);
      return answer;
    });
    if (said.isOk || said.isLeft || said.wait != _never) return said;
    switch (said.code) {
      case 'attachment_not_found':
        // The hour is over, or the device that had uploaded them is gone.
        for (final picture in item.pictures) {
          picture.attachmentId = null;
        }
        if (item.wasAgain) {
          _refuse(item, said);
        } else {
          item.wasAgain = true;
          _outbox.save(item);
        }
      case 'conversation_not_found' when opens:
        // What it had opened was erased since. Sent as a new one, it would bring that back (SU-142).
        _report(said);
        _forgetFiles(item);
        _outbox.remove(item);
      case 'conversation_not_found' when item.device != null && (item.device == '' || item.device != by):
        // It was of another device: one that is there now, as when two are claimed one after the other, or that is no more (SU-168).
        if (item.device == '' || item.device != _device) _move(item.conversation, uuidV4());
      default:
        _refuse(item, said);
    }
    _changed();
    return const _Said();
  }

  void _forgetFiles(Item item) {
    for (final picture in item.pictures) {
      _files.remove(picture.id);
    }
  }

  /// It will not be sent: it is off the device, its pictures are not needed, and the latest that failed are enough.
  void _refuse(Item item, _Said said) {
    item.reason = said.reason;
    _outbox.settle(item);
    _forgetFiles(item);
    final failed = [for (final one in _outbox.items) if (one.reason != null) one];
    if (failed.length > _mostFailed) _outbox.items.remove(failed.first);
    if (said.reason == SupportErrorReason.blocked) _canWrite = false;
    _report(said);
  }

  /// [person]: who it was sent as, who may have signed in since, and is the same then.
  void _delivered(_Person person, Item item, Map<String, Object?> written, ClientConversation conversation, SentEntry entry) {
    final isForgotten = !core.store.has(item.key);
    if (isForgotten || !identical(person, _person)) {
      // Stored, and not to be sent again. But with a secret that is dropped it could not be read: sent again, it is given another. One
      // that was forgotten meanwhile, here or in another window, is no more.
      if (!isForgotten && DeviceSecret.isOne(written['participantSecret'])) return;
      _outbox.remove(item);
      if (!isForgotten) _move(item.conversation, conversation.id);
      _wrote();
      _due.clear();
      _changed();
      _look();
      return;
    }
    _keepSecret(written['participantSecret']);
    _wrote();
    if (conversation.id != item.conversation) {
      final from = item.conversation;
      _move(from, conversation.id);
      // Merged since. One that is continued stays, and can be read.
      if (written['continues'] is! String) _gone(from);
    }
    final held = _heldOf(conversation.id);
    held.entries = _joined(held.entries, [entry]);
    if (item.body['attributes'] case final sent?) held.attributes = writeJson(sent) ?? '{}';
    // The first of a conversation is all there is to it.
    held.isLoaded = held.isLoaded || entry.position == 1;
    var isLater = false;
    for (final other in _outbox.items) {
      if (other.messageId == item.messageId) {
        isLater = true;
      } else if (other.conversation == conversation.id) {
        // What was written while it was being opened is of this device too, and stands after it, should it fail.
        if (other.device == '') other.device = _device;
        if (isLater) other.after = entry.id;
        _outbox.save(other);
      }
    }
    _put(conversation, isFirst: true);
    _isAnswered();
    _outbox.remove(item);
    _forgetFiles(item);
    final kept = {for (final one in entry.attachments) one.id};
    final missing = [for (final picture in item.pictures) if (picture.isLeft || !kept.contains(picture.attachmentId)) picture];
    if (missing.isNotEmpty) {
      // SU-041: a conversation that is held keeps no image, and the server says nothing else of it.
      for (final picture in missing) {
        _leftOut.add((image: SupportImage(id: picture.id, name: picture.name, state: SupportImageState.failed), at: conversation.id));
      }
      _report(const _Said.no(SupportErrorReason.rateLimited));
    }
    _changed();
    _look();
  }

  // --- Images ---

  String _addImage(_Conversation by, Object source, String name, {required bool isOpening}) {
    final picture = Picture(uuidV4(), truncateText(sanitizeText(name), 200));
    if (!_isHere(by)) {
      _notHere();
      return picture.id;
    }
    final _File? file;
    switch (source) {
      // Cloned within this call: the owner may dispose it at once. A test draws none.
      case ui.Image():
        file = (bytes: core.isMuted ? Future.value() : fitPicture(source, mostBytes: _largestImage, mostPixels: _mostPixels), mediaType: 'image/png');
      case Uint8List() when source.length <= _largestImage && sniffMediaType(source).isNotEmpty:
        file = (bytes: Future.value(Uint8List.fromList(source)), mediaType: sniffMediaType(source));
      default:
        file = null;
    }
    if (file != null) {
      _files[picture.id] = file;
    } else {
      picture.isLeft = true;
      core.say('An image was not taken: it is a ui.Image, or the bytes of a PNG, JPEG or WebP picture of at most 10 MB.');
      _report(const _Said.no(SupportErrorReason.refused));
    }
    _composing.add((picture: picture, by: by));
    _changed();
    return picture.id;
  }

  /// Those with [id], or all.
  void _removeImages(_Conversation by, String? id) {
    _leftOut = [for (final one in _leftOut) if (one.at != by.at || (id != null && one.image.id != id)) one];
    bool isTaken(({Picture picture, _Conversation by}) one) => identical(one.by, by) && (id == null || one.picture.id == id);
    for (final one in _composing.where(isTaken)) {
      _files.remove(one.picture.id);
    }
    _composing = [for (final one in _composing) if (!isTaken(one)) one];
    _changed();
  }

  Future<_Said> _upload(int turn, Item item, Picture picture) async {
    final file = _files[picture.id];
    if (file == null) return const _Said();
    final bytes = await file.bytes;
    if (turn != _turn || core.isOver) return _Said.left;
    final person = _person;
    var said = const _Said.no(SupportErrorReason.refused);
    if (bytes != null) {
      said = await _proven(turn, () async {
        // Forgotten meanwhile, here or in another window.
        if (!_outbox.claim(item)) return _Said.left;
        final body = Body.form(const {}, name: 'file', filename: picture.name, mediaType: file.mediaType, bytes: bytes);
        final answer = await _call(turn, 'POST', '/uploads', body: body, isLarge: true);
        if (answer.isOk && identical(person, _person)) {
          if (answer.body case {'attachment': {'id': final String id}}) {
            _keepSecret(switch (answer.body) { {'participantSecret': final Object? secret} => secret, _ => null });
            picture.attachmentId = id;
          } else {
            return _Said.malformed;
          }
        }
        return answer;
      }, isLarge: true);
    }
    if (said.isLeft) return said;
    if (!said.isOk) {
      final isLimited = said.reason == SupportErrorReason.rateLimited;
      // A person with a token has their own limit alone, and it ends. Without one the text can still be sent (SU-041), and [_delivered]
      // says that the image could not. One that is refused: a message does not leave without what it was to show.
      if (isLimited ? _token?.value != null : said.wait != _never) return said;
      picture.isLeft = true;
      if (!isLimited) _refuse(item, said);
    }
    _outbox.save(item);
    _changed();
    return turn == _turn ? const _Said() : _Said.left;
  }

  /// SU-081: asked for as whoever is there now.
  Future<SupportFile> _loadImage(_Conversation by, String id) async {
    final turn = _turn;
    final entries = _isHere(by) ? _held[by.at]?.entries ?? const <SentEntry>[] : const <SentEntry>[];
    final file = [for (final entry in entries) for (final one in entry.attachments) if (one.id == id) one].firstOrNull;
    final said = file == null ? _Said.left : await _call(turn, 'GET', '/attachments/${Uri.encodeComponent(id)}', isLarge: true);
    final bytes = said.bytes;
    if (turn != _turn || !isStarted || said.isLeft || file == null) {
      _notHere();
      return const SupportFile(reason: SupportErrorReason.notFound);
    }
    if (bytes == null) {
      _report(said);
      return SupportFile(reason: said.reason ?? SupportErrorReason.network);
    }
    // What the server made a picture of is a WebP. Any other is a file, whatever its bytes begin with.
    return SupportFile(bytes: bytes, isImage: file.width != null && sniffMediaType(bytes) == 'image/webp' && _isOfASize(bytes));
  }

  /// Whether a WebP says that it has no more pixels than the platform takes: a few bytes may ask for a gigabyte.
  static bool _isOfASize(Uint8List bytes) {
    if (bytes.length < 30) return false;
    int at(int from, int count) => [for (var i = 0; i < count; i += 1) bytes[from + i] << (8 * i)].fold(0, (sum, one) => sum + one);
    final pixels = switch (String.fromCharCodes(bytes, 12, 16)) {
      'VP8X' => (at(24, 3) + 1) * (at(27, 3) + 1),
      'VP8L' => ((at(21, 2) & 0x3FFF) + 1) * (((at(21, 4) >> 14) & 0x3FFF) + 1),
      _ => (at(26, 2) & 0x3FFF) * (at(28, 2) & 0x3FFF),
    };
    return pixels > 0 && pixels <= _mostPixels;
  }

  void _discard(_Conversation by, String messageId) {
    if (!_isHere(by)) return;
    for (final item in _outbox.items) {
      if (item.messageId != messageId || item.conversation != by.at || _failureOf(item) == null) continue;
      _forgetFiles(item);
      _outbox.remove(item);
      return _changed();
    }
  }

  // --- Read, and rated ---

  void _markRead(_Conversation by) {
    final held = _isHere(by) ? _held[by.at] : null;
    final conversation = held?.conversation;
    final last = held?.entries.lastOrNull?.position;
    if (held == null || conversation == null || conversation.unread == 0 || last == null) return;
    held.readTo = last;
    _wrote();
    _put(ClientConversation(
      id: conversation.id, number: conversation.number, subject: conversation.subject, state: conversation.state, writable: conversation.writable,
      createdAt: conversation.createdAt, continues: conversation.continues, lastEntry: conversation.lastEntry, rating: conversation.rating,
    ));
    _changed();
    _kick();
  }

  /// Until the server knows: the team sees that a reply was read. One request, whoever asks for it meanwhile.
  Future<_Said> _sayRead(int turn, String key) => _saying[key] ??= () async {
    await null;
    final said = await _sayReadNow(turn, key);
    if (turn == _turn) unawaited(_saying.remove(key));
    return said;
  }();

  Future<_Said> _sayReadNow(int turn, String key) async {
    final held = _held[key];
    final readTo = held?.readTo;
    if (held == null || readTo == null) return const _Said();
    final said = await _call(turn, 'POST', '${_pathOf(key)}/read', body: Body.json({'position': readTo}));
    if (turn != _turn) return _Said.left;
    if (!said.isOk && said.wait != _never) return said;
    if (!said.isOk) _report(said);
    if (held.readTo == readTo) held.readTo = null;
    _wrote();
    return const _Said();
  }

  /// SU-125. About the solution that was shown when it was pressed: the server takes it for no other. One leaves after the other, or an
  /// earlier press could win.
  Future<SupportResult> _rate(_Conversation by, RatingAnswer answer, String? comment) async {
    final turn = _turn;
    final key = by.at;
    final asked = _isHere(by) ? _known(key)?.rating : null;
    final before = _rated;
    final done = Completer<void>();
    _rated = done.future;
    try {
      await before;
      final said = await _rateNow(turn, key, asked, answer, comment);
      if (said.isLeft) {
        _notHere();
      } else {
        _report(said);
      }
      return SupportResult(said.reason);
    } finally {
      done.complete();
    }
  }

  Future<_Said> _rateNow(int turn, String key, ClientRating? asked, RatingAnswer answer, String? comment) async {
    if (turn != _turn || !isStarted) return _Said.left;
    if (asked == null || !asked.canRate || (comment?.length ?? 0) > _longestComment) return const _Said.no(SupportErrorReason.refused);
    final said = await _call(turn, 'POST', '${_pathOf(key)}/rating', body: Body.json({'solution': asked.solution, 'answer': answer.code, 'comment': ?comment}));
    if (turn != _turn || !isStarted) return _Said.left;
    if (said.isOk) {
      final rated = switch (said.body) { {'conversation': final Object? one} => _conversationOf(one), _ => null };
      if (rated == null) return _Said.malformed;
      _wrote();
      if (rated.id != key) {
        _move(key, rated.id);
        _gone(key);
      }
      _put(rated);
      _changed();
    } else if (said.code.isNotEmpty) {
      // Another solution came, or it is too late: what is asked now is to be shown.
      _due
        ..remove(key)
        ..remove(_list);
    }
    // One that was solved was not asked for any more.
    _look();
    return said;
  }

  // --- Reading (SU-040, SU-167) ---

  Iterable<_Conversation> get _alive => [for (final one in _given) ?one.target];

  void _give(_Conversation one) {
    _given = [for (final other in _given) if (other.target != null) other, WeakReference(one)];
    one._notifier.value = _view(one);
  }

  /// To [one], or to the list. Told as the first listener comes and the last one goes: also as a widget is built.
  void _listened(_Conversation? one, {required bool isListenedTo}) => core.safely(null, () {
    if (one != null) isListenedTo ? _shown.add(one) : _shown.remove(one);
    if (!isStarted) return;
    if (one != null) one._notifier.value = _view(one);
    if (isListenedTo) _look();
  });

  List<String> get _shownKeys => {for (final one in _shown) if (_isHere(one) && isOpened(one.at)) one.at}.toList();

  /// Whether there may be something to read. The key alone reads nothing.
  bool get _canAsk => _hasTokens || _secret.of(_person.owner).isNotEmpty;

  /// What is asked for by itself: what something listens to, while the application is in front of the person.
  List<String> get _wanted {
    if (!isStarted || !_isActive || !core.isInFront || core.isHidden || _isStopped || (!_notifier.isListenedTo && _shown.isEmpty) || !_canAsk) return const [];
    final isListWanted = _notifier.isListenedTo && (!_isLoaded || _conversations.any((one) => one.state != ClientState.solved));
    return [for (final key in _shownKeys) if (!(_held[key]?.isMissing ?? false)) key, if (isListWanted) _list];
  }

  /// Asks for what is due, and sets the timer for the next. With nobody who listens it sets none.
  void _look() {
    if (isStarted && _isActive && (_isLoaded || _held.isNotEmpty) && !_canAsk) {
      // Another window was told to forget: nothing of it is shown here either.
      _startOver();
    }
    final now = core.clock.ticks();
    Duration? soonest;
    for (final key in _wanted) {
      if (_asks.containsKey(key)) continue;
      final wait = [(_due[key] ?? now) - now, _reading.left, _readingPause.left].reduce((a, b) => a > b ? a : b);
      if (wait <= Duration.zero) {
        unawaited(_ask(key));
      } else if (soonest == null || wait < soonest) {
        soonest = wait;
      }
    }
    if (soonest != null) _wakeIn(soonest);
  }

  /// For the list or a conversation, or joins who does.
  Future<void> _ask(String key) => _asks[key] ??= () async {
    final turn = _turn;
    await null;
    if (turn == _turn) await core.safelyLater(null, () => _read(turn, key));
    if (turn != _turn) return;
    unawaited(_asks.remove(key));
    // The next wait counts from the answer, or from when none came.
    _dueAgain(key, 1);
    _look();
  }();

  /// Up to 10% sooner or later (SU-167).
  void _dueAgain(String key, double times) {
    final seconds = (key == _list ? _listSeconds : _shownSeconds) * times * (0.9 + _dice.nextDouble() * 0.2);
    _due[key] = core.clock.ticks() + Duration(milliseconds: (seconds * 1000).round());
  }

  Future<void> _read(int turn, String key) async {
    if (!isStarted || !_isActive || _isStopped || !_canAsk || !_readingPause.isOpen) return;
    // Not each time a minute has passed and there is still nobody.
    final token = _token;
    if (_status == SupportStatus.idle && (token == null || token.value != null)) _setStatus(SupportStatus.loading);
    var said = await _authorize(turn);
    if (said.isOk && said.token.isEmpty && said.secret.isEmpty) return turn == _turn ? _setStatus(SupportStatus.idle) : null;
    // First, or what is read says that it was not.
    for (final one in _held.keys.toList()) {
      if (said.isOk && turn == _turn && _held[one]?.readTo != null) said = await _sayRead(turn, one);
    }
    if (said.isOk) said = key == _list ? await _readList(turn) : await _readConversation(turn, key);
    if (turn != _turn || said.isLeft) return;
    if (said.isOk) return _reading.answered();
    if (key != _list && said.code == 'conversation_not_found') {
      _gone(key);
      _heldOf(key).isMissing = true;
      // Whoever asks for IDs of their own invention must not fill the memory.
      final missing = [for (final MapEntry(key: one, :value) in _held.entries) if (value.isMissing) one];
      if (missing.length > _mostFailed) _held.remove(missing.first);
      _changed();
    } else {
      _isStopped = said.wait == _never;
      if (said.wait > Duration.zero) _readingPause.paused(said.wait);
      if (said.wait == Duration.zero) {
        // The secret ended: what waits for it opens another conversation now.
        _sendNow();
      } else {
        _reading.failed();
        _isStopped ? _setStatus(SupportStatus.unavailable) : _setStatusBy(said);
      }
    }
    _report(said);
  }

  /// One read, again while this module changed something meanwhile: what it left with is older.
  Future<_Said> _getSince(int turn, String key) async {
    while (true) {
      final writes = _writes;
      final at = core.clock.now();
      final path = _pathWithCursor(key);
      final said = await _call(turn, 'GET', path);
      if (turn != _turn || !isStarted) return _Said.left;
      final body = said.body;
      if (!said.isOk) return said;
      if (body is! Map<String, Object?>) return _Said.malformed;
      if (writes != _writes) continue;
      _channel?.tell(writeJson({'who': _who, 'key': key, 'path': path, 'at': at, 'answer': body}) ?? '');
      return said;
    }
  }

  String _pathWithCursor(String key) {
    final cursor = key == _list ? _listCursor : _held[key]?.cursor;
    return '${_pathOf(key)}${cursor == null ? '' : '?cursor=${Uri.encodeQueryComponent(cursor)}'}';
  }

  /// Tells people and devices apart for the tabs of an origin, in hashes.
  String get _who => '${_person.owner} $_device';

  /// SU-167: another tab was answered. What it asked for is what this one would have, so its turn comes later than that tab's next.
  void _hearTab(String text) {
    if (!isStarted || !_isActive) return;
    if (readObject(text) case {
      'who': final String who, 'key': final String key, 'path': final String path, 'at': final int at, 'answer': final Map<String, Object?> body,
    } when who == _who && _wanted.contains(key) && !_asks.containsKey(key) && at > _wroteAt && path == _pathWithCursor(key)) {
      final isTaken = key == _list ? _takeList(body) : _takeConversation(key, body) != null;
      if (!isTaken) return;
      _reading.answered();
      _dueAgain(key, 1.5);
      _look();
    }
  }

  void _takePolls(Map<String, Object?> body) {
    int whole(Object? value, int otherwise) => value is int && value >= 1 && value <= 86400 ? value : otherwise;
    final polls = body['polls'];
    _shownSeconds = whole(polls is Map<String, Object?> ? polls['shownSeconds'] : null, _shownEvery);
    _listSeconds = whole(polls is Map<String, Object?> ? polls['foregroundSeconds'] : null, _listEvery);
  }

  Future<_Said> _readList(int turn) async {
    final said = await _getSince(turn, _list);
    if (!said.isOk) return said;
    final body = said.body;
    return body is Map<String, Object?> && _takeList(body) ? said : _Said.malformed;
  }

  /// False when it is no list.
  bool _takeList(Map<String, Object?> body) {
    if (body['notModified'] != true) {
      final (all, cursor) = (body['conversations'], body['cursor']);
      if (all is! List<Object?> || cursor is! String) return false;
      final listed = [for (final one in all) ?_conversationOf(one)];
      if (listed.length < all.length) return false;
      _listCursor = cursor;
      _canWrite = body['canWrite'] != false;
      _conversations = listed;
      for (final one in listed) {
        _held[one.id]?.conversation = one;
      }
    }
    _takePolls(body);
    _isLoaded = true;
    _status = SupportStatus.ready;
    _changed();
    return true;
  }

  Future<_Said> _readConversation(int turn, String asked) async {
    var key = asked;
    for (var page = 0; page < _mostPages; page += 1) {
      final said = await _getSince(turn, key);
      if (!said.isOk) return said;
      final body = said.body;
      final taken = body is Map<String, Object?> ? _takeConversation(key, body) : null;
      if (taken == null) return _Said.malformed;
      key = taken.key;
      if (!taken.hasMore) break;
    }
    return const _Said();
  }

  /// Null when it is no conversation.
  ({String key, bool hasMore})? _takeConversation(String asked, Map<String, Object?> body) {
    if (body['notModified'] == true) {
      _takePolls(body);
      return (key: asked, hasMore: false);
    }
    final (all, cursor) = (body['entries'], body['cursor']);
    final conversation = _conversationOf(body['conversation']);
    if (conversation == null || all is! List<Object?> || cursor is! String) return null;
    final entries = [for (final one in all) ?_entryOf(one)];
    if (entries.length < all.length) return null;
    _takePolls(body);
    if (conversation.id != asked) {
      _move(asked, conversation.id);
      _gone(asked);
    }
    final held = _heldOf(conversation.id);
    final isSamePlace = held.cursor == cursor;
    held
      ..entries = _joined(body['restart'] == true ? const [] : held.entries, entries)
      ..cursor = cursor
      ..isLoaded = true;
    _put(conversation);
    _isAnswered();
    _changed();
    return (key: conversation.id, hasMore: body['more'] == true && !isSamePlace);
  }

  // --- What is held ---

  _Held _heldOf(String key) => _held[key] ??= _Held();

  ClientConversation? _known(String key) => _held[key]?.conversation ?? _conversations.where((one) => one.id == key).firstOrNull;

  /// [isFirst]: it was just written to, and the list is by that.
  void _put(ClientConversation conversation, {bool isFirst = false}) {
    _held[conversation.id]?.conversation = conversation;
    final at = _conversations.indexWhere((one) => one.id == conversation.id);
    _conversations = [
      if (at < 0 || isFirst) conversation,
      for (final (index, one) in _conversations.indexed)
        if (index != at) one else if (!isFirst) conversation,
    ];
  }

  void _gone(String key) {
    _held.remove(key);
    _conversations = [for (final one in _conversations) if (one.id != key) one];
  }

  /// What waits for [from], and whoever shows it, goes on with [to].
  void _move(String from, String to) {
    if (from == to) return;
    for (final one in _alive) {
      if (one.at == from) one.at = to;
    }
    _opened.updateAll((_, now) => now == from ? to : now);
    if (!isOpened(from)) _opened[from] = to;
    _outbox.move(from, to);
  }

  static List<SentEntry> _joined(List<SentEntry> entries, List<SentEntry> more) {
    final known = {for (final one in entries) one.id};
    final all = [...entries, for (final one in more) if (known.add(one.id)) one];
    for (var at = 1; at < all.length; at += 1) {
      if (all[at].position < all[at - 1].position) return all..sort((a, b) => a.position.compareTo(b.position));
    }
    return all;
  }

  static String _textOf(Object? value) => value is String ? value : '';
  static String? _textOrNull(Object? value) => value is String ? value : null;
  static int _wholeOf(Object? value) => value is int && value > 0 ? value : 0;

  /// One of the server's as an application reads it, or null when it is none.
  static ClientConversation? _conversationOf(Object? value) {
    if (value case {'id': final String id, 'state': final String state} when isOpened(id)) {
      final rating = value['rating'];
      return ClientConversation(
        id: id,
        number: _wholeOf(value['number']),
        subject: _textOf(value['subject']),
        state: ClientState.values.where((one) => one.code == state).firstOrNull ?? ClientState.open,
        writable: value['writable'] != false,
        createdAt: _textOf(value['createdAt']),
        unread: _wholeOf(value['unread']),
        continues: _textOrNull(value['continues']),
        lastEntry: _entryOf(value['lastEntry']),
        rating: rating is Map<String, Object?> && rating['solution'] is String
            ? ClientRating(
                solution: _textOf(rating['solution']),
                canRate: rating['canRate'] == true,
                answer: RatingAnswer.values.where((one) => one.code == rating['answer']).firstOrNull,
                comment: _textOrNull(rating['comment']),
              )
            : null,
      );
    }
    return null;
  }

  static SentEntry? _entryOf(Object? value) {
    if (value case {'id': final String id, 'position': final int position}) {
      final files = value['attachments'];
      return SentEntry(
        id: id,
        position: position,
        text: _textOf(value['text']),
        isReply: value['kind'] == 'reply',
        at: _textOf(value['at']),
        markdown: _textOrNull(value['markdown']),
        author: _textOrNull(value['author']),
        messageId: _textOrNull(value['messageId']),
        attachments: List.unmodifiable([
          if (files is List<Object?>)
            for (final file in files)
              if (file case {'id': final String id})
                ClientAttachment(
                  id: id,
                  name: _textOf(file['name']),
                  type: _textOrNull(file['type']),
                  bytes: _wholeOf(file['bytes']),
                  width: file['width'] is int && file['height'] is int ? _wholeOf(file['width']) : null,
                  height: file['width'] is int && file['height'] is int ? _wholeOf(file['height']) : null,
                ),
        ]),
      );
    }
    return null;
  }

  // --- What is shown ---

  /// What a person reads is another from now on, and whoever listens is told in a microtask.
  void _changed() {
    if (!isStarted) return;
    _notifier.value = SupportSnapshot(conversations: List.unmodifiable([..._waiting, ..._conversations]), canWrite: _canWrite, status: _status);
    for (final one in _alive) {
      one._notifier.value = _view(one);
    }
  }

  /// Conversations that the server does not know yet, the last first.
  Iterable<ClientConversation> get _waiting {
    final found = <String, ClientConversation>{};
    for (final item in _outbox.items) {
      if (isOpened(item.conversation) || found.containsKey(item.conversation)) continue;
      final subject = _textOf(item.body['subject']);
      found[item.conversation] = ClientConversation(
        id: item.conversation,
        subject: subject.isEmpty ? _subjectOf(item.text) : subject,
        createdAt: core.clock.iso(item.at),
      );
    }
    return found.values.toList().reversed;
  }

  /// SU-010: the first line's first 80 characters, none of them cut in two.
  static String _subjectOf(String text) {
    final trimmed = trimText(text);
    final end = trimmed.indexOf(RegExp(r'[\r\n]'));
    final line = trimText(end < 0 ? trimmed : trimmed.substring(0, end));
    return trimText(String.fromCharCodes(line.runes.take(80)));
  }

  ConversationSnapshot _view(_Conversation by) {
    if (!_isHere(by)) return ConversationSnapshot(status: _status);
    final conversation = _known(by.at);
    final held = _held[by.at];
    final rating = conversation?.rating;
    return ConversationSnapshot(
      conversation: conversation,
      entries: List.unmodifiable(_entries(by.at, held?.entries ?? const [])),
      images: List.unmodifiable([
        for (final one in _composing) if (identical(one.by, by)) _imageOf(one.picture, isAdded: true),
        for (final one in _leftOut) if (one.at == by.at) one.image,
      ]),
      canRate: rating?.canRate ?? false,
      rating: rating?.answer == null ? null : rating,
      status: _statusOf(by, held),
    );
  }

  /// What was said, with what still waits. One that failed stands where it was written, and never before one written earlier. The others
  /// come last.
  List<Entry> _entries(String key, List<SentEntry> sent) {
    final mine = [for (final item in _outbox.items) if (item.conversation == key) item];
    if (mine.isEmpty) return sent;
    final shown = <Entry>[...sent];
    final arrived = {for (final entry in sent) ?entry.messageId};
    var at = 0;
    var put = 0;
    for (final item in mine) {
      // Or a read found it already, while its own answer was lost.
      if (arrived.contains(item.messageId)) continue;
      final reason = _failureOf(item);
      final after = item.after == '' ? 0 : sent.indexWhere((entry) => entry.id == item.after) + 1;
      final place = reason == null || (after == 0 && item.after != '') ? shown.length : after + put;
      at = min(max(at, place), shown.length);
      shown.insert(at, PendingEntry(
        messageId: item.messageId,
        text: item.text,
        reason: reason,
        images: List.unmodifiable([for (final picture in item.pictures) _imageOf(picture)]),
      ));
      at += 1;
      put += 1;
    }
    return shown;
  }

  SupportStatus _statusOf(_Conversation by, _Held? held) {
    if (held?.isMissing ?? false) return SupportStatus.unavailable;
    if (_status == SupportStatus.waitingForToken || _status == SupportStatus.unavailable || !isOpened(by.at)) return _status;
    if (held?.isLoaded ?? false) return SupportStatus.ready;
    return by._notifier.isListenedTo ? SupportStatus.loading : SupportStatus.idle;
  }

  // --- Telling the application ---

  /// What a failure to send or to read says of the whole.
  void _setStatusBy(_Said said) {
    if (said.wait == Duration.zero) return;
    if (said.reason == SupportErrorReason.tokenUnavailable) {
      _setStatus(SupportStatus.waitingForToken);
    } else if (said.reason == SupportErrorReason.capabilityMissing || (!_isLoaded && _status != SupportStatus.waitingForToken)) {
      _setStatus(SupportStatus.unavailable);
    }
  }

  /// Of one conversation: it says of the list no more than that the server is there.
  void _isAnswered() {
    if (_status == SupportStatus.idle) return;
    _status = _isLoaded ? SupportStatus.ready : _asks.containsKey(_list) ? SupportStatus.loading : SupportStatus.idle;
  }

  void _setStatus(SupportStatus status) {
    if (_status == status) return;
    _status = status;
    _changed();
  }

  /// Never what was written, nor what stood for a proof: a reason, a status and a word of the server's.
  void _report(_Said said) {
    final reason = said.reason;
    if (reason == null || said.isQuiet || !isStarted) return;
    final error = SupportError(reason, status: said.status, code: said.code.isEmpty ? null : said.code);
    core.say('Customer support: ${[reason.code, ?said.status, ?error.code].join(' ')}.');
    if (!_errors.isClosed) _errors.add(error);
  }
}
