// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import '../core/core.dart';
import '../core/store.dart';
import '../core/text.dart';
import 'types.dart';

/// Whether the server knows this conversation. Any other ID is a key of our own.
bool isOpened(String conversation) => conversation.startsWith('cnv_');

/// An image of a message. Its bytes are in the memory of the module alone.
final class Picture {
  Picture(this.id, this.name);

  final String id;
  final String name;

  /// Once uploaded. Kept, since the message must name the same each time (SU-037).
  String? attachmentId;

  /// Refused: the message goes without it, or failed with it.
  bool isLeft = false;

  Map<String, Object?> toJson() => {'id': id, 'name': name, 'attachmentId': ?attachmentId, 'isLeft': isLeft};

  static Picture? of(Object? json) {
    if (json case {'id': final String id, 'name': final String name}) {
      final attachment = json['attachmentId'];
      return Picture(id, name)
        ..attachmentId = attachment is String ? attachment : null
        ..isLeft = json['isLeft'] == true;
    }
    return null;
  }
}

/// A message that waits for the server's answer (SU-163).
final class Item {
  Item({required this.key, required this.messageId, required this.owner, required this.conversation, required this.body, required this.at, this.after});

  String key;
  final String messageId;

  /// The hash of the user it was written under, empty for nobody.
  String owner;

  /// One of the server's, or a key of our own for one it does not know yet: the first message of that one opens it.
  String conversation;

  /// As the server reads it, the same each time. While [isRaw], as it was written.
  Map<String, Object?> body;
  List<Picture> pictures = [];
  int at;

  /// Written before the version was known (FL-006): `beforeSend` has not seen it.
  bool isRaw = false;

  /// The hash of the device's secret it was written under, empty when there was none; null when there was a token.
  String? device;

  /// The last entry it was written after, empty when there was none, null when that was not known. One that failed stands there.
  String? after;

  /// Its pictures expired, and are uploaded once more.
  bool wasAgain = false;

  /// Final, and of this run alone: it is not on the device any more.
  SupportErrorReason? reason;

  String get text => switch (body['text']) { final String text => text, _ => '' };

  Map<String, Object?> toJson() => {
    'messageId': messageId, 'owner': owner, 'conversation': conversation, 'body': body, 'at': at, 'device': ?device, 'after': ?after,
    'isRaw': isRaw, 'wasAgain': wasAgain, 'pictures': [for (final picture in pictures) picture.toJson()],
  };

  /// As a stranger may have written it: what the server would refuse is left for it to say, and what cannot be one is none.
  static Item? of(String key, Map<String, Object?>? json) {
    if (json case {
      'messageId': final String messageId, 'owner': final String owner, 'conversation': final String conversation,
      'body': final Map<String, Object?> body, 'at': final int at, 'pictures': final List<Object?> pictures,
    } when normalizeUuid(messageId) != null && conversation.isNotEmpty && body['text'] is String) {
      final (device, after) = (json['device'], json['after']);
      return Item(key: key, messageId: messageId, owner: owner, conversation: conversation, body: {...body}, at: at, after: after is String ? after : null)
        ..device = device is String ? device : null
        ..isRaw = json['isRaw'] == true
        ..wasAgain = json['wasAgain'] == true
        ..pictures = [for (final one in pictures) ?Picture.of(one)];
    }
    return null;
  }
}

/// The messages that wait, each a value of its own on the device, under the run that wrote it.
///
/// [items] are those of who is here now, in the order they were written; those of anybody else are on the device alone. A message is
/// sent by the run that has it: what another window writes is left to it, and all that a run which died left is taken by one alone.
///
/// ponytail: what somebody wrote in a window they left is sent once that window is closed, also when they are signed in in another.
final class Outbox {
  Outbox(this._core);

  static const kind = 'message';
  static const most = 20;
  static const _oldest = Duration(days: 7);

  final InletCore _core;
  List<Item> items = [];

  List<String> get _keys => _core.store.keys('$kind-');

  String newKey(int at, String ending) => Store.keyOf(kind, _core.runs.id, uuidV7(at).replaceAll('-', ''), ending);

  /// The time of a new one: after all that wait, whatever the clock says.
  int nextTime() {
    final now = _core.clock.now();
    final last = items.isEmpty ? 0 : items.last.at + 1;
    return last > now ? last : now;
  }

  /// What an earlier run left, or this one for somebody who is back, [most] at a time. What nobody had written is of who is here now.
  /// Whether anything was found, and whether there may be more.
  ({bool isFound, bool isMore}) load(String owner, String ending, {int most = 1 << 30}) {
    final known = {for (final item in items) item.messageId: item.key};
    final now = _core.clock.now();
    final found = <Item>[];
    var isMore = false;
    for (final key in _keys) {
      if (known.containsValue(key)) continue;
      if (found.length >= most) {
        isMore = true;
        break;
      }
      final item = Item.of(key, _core.store.read(key));
      final isOver = item == null || now - item.at > _oldest.inMilliseconds;
      final isMine = item != null && key.endsWith('-$ending') && (item.owner.isEmpty || item.owner == owner);
      // Asked last: it claims all that a run left.
      if (!(isOver || isMine) || !_core.runs.mayTake(key)) continue;
      // A week is the longest it is kept, for whatever database it was. And a run that died while it took it left both.
      if (isOver || known.containsKey(item.messageId)) {
        _core.store.remove(key);
        continue;
      }
      known[item.messageId] = key;
      final isAnothers = item.owner != owner;
      item.owner = owner;
      _makeOurs(item);
      if (isAnothers) save(item);
      found.add(item);
    }
    if (found.isEmpty) return (isFound: false, isMore: false);
    items = [...items, ...found]..sort((a, b) => a.at != b.at ? a.at.compareTo(b.at) : a.key.compareTo(b.key));
    // Written by a clock that was ahead: their week counts from now, in the order they had.
    var latest = now;
    for (final item in items.reversed) {
      if (item.at > latest) {
        item.at = latest;
        save(item);
      }
      latest = item.at - 1;
    }
    return (isFound: true, isMore: isMore);
  }

  /// All of one conversation is under one run, so that whoever finds it finds it all. Were the process killed between the two, there are
  /// two of one message, and one is dropped as they are found.
  void _makeOurs(Item item) {
    final before = item.key;
    final parts = before.split('-');
    if (parts.length != 4 || parts[1] == _core.runs.id) return;
    final next = Store.keyOf(kind, _core.runs.id, parts[2], parts[3]);
    if (!_core.store.write(next, item.toJson())) return _core.store.remove(next);
    item.key = next;
    _core.store.remove(before);
  }

  /// False when it nests too deep to be kept or sent.
  bool add(Item item) => _core.store.write(item.key, item.toJson()) || _core.store.has(item.key);

  /// Written again after a change. One that another window forgot, or sent, does not come back by that.
  void save(Item item) {
    if (item.reason == null && _core.store.has(item.key)) _core.store.write(item.key, item.toJson());
  }

  /// Whichever object it is by now: its person may have left and come back while it was on its way.
  void remove(Item item) {
    items.removeWhere((one) => one.messageId == item.messageId);
    settle(item);
  }

  /// The server has answered, or it can never leave: off the device.
  void settle(Item item) => _core.store.remove(item.key);

  /// Before it is sent: whether it still waits, and is this run's. One that another window forgot is out of memory.
  bool claim(Item item) {
    if (_core.store.has(item.key) && _core.runs.mayTake(item.key)) return items.contains(item);
    items.remove(item);
    return false;
  }

  /// What waits for a conversation of our own is for what it became, also what is not in memory, as of somebody who left.
  void move(String from, String to) {
    for (final item in items) {
      if (item.conversation != from) continue;
      item.conversation = to;
      if (!isOpened(to)) item.device = '';
      save(item);
    }
    if (isOpened(from)) return;
    for (final key in _keys) {
      final kept = _core.store.read(key);
      if (kept?['conversation'] == from && _core.runs.mayTake(key)) _core.store.write(key, {...?kept, 'conversation': to});
    }
  }

  /// Whoever signs in first takes over what nobody had written (SU-163), in every run and database, so that nobody after them does.
  /// [isOfEarlierRuns]: this one knows already whose its own are.
  void stamp(String owner, {bool isOfEarlierRuns = false}) {
    if (!isOfEarlierRuns) {
      for (final item in items) {
        if (item.owner.isEmpty) item.owner = owner;
      }
    }
    for (final key in _keys) {
      if (isOfEarlierRuns && Store.runOf(key) == _core.runs.id) continue;
      final kept = _core.store.read(key);
      if (kept?['owner'] == '') _core.store.write(key, {...?kept, 'owner': owner});
    }
  }

  /// Everything, of every person, run and database. [isOfEarlierRuns]: this one has forgotten already, and was written to since.
  void forget({bool isOfEarlierRuns = false}) {
    if (!isOfEarlierRuns) items = [];
    for (final key in _keys) {
      if (!isOfEarlierRuns || Store.runOf(key) != _core.runs.id) _core.store.remove(key);
    }
  }

  /// AN-225. Those on the device are the core's to change.
  void forgetInstallation() {
    for (final item in items) {
      item.body.remove('installationId');
    }
  }
}
