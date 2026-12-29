// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import '../core/store.dart';

/// The secret of this device, which reads what was written here without a user token (SU-165, FL-086), bound to the user who was
/// there, or to nobody. It is of who is there now, or it is not used. It is never said, nor put in a name.
final class DeviceSecret {
  DeviceSecret(this._store);

  /// Followed by the ending of a database. The store writes it past every bound.
  static const _name = 'support-participant';
  static final _form = RegExp(r'^isp_[A-Za-z0-9_-]{1,200}$');
  static final _hash = RegExp(r'^[0-9a-f]{64}$');

  final Store _store;
  String _key = '';

  /// Off, it is of this run alone.
  bool _isKept = true;

  /// Of this run alone, before whatever is on the device.
  _Held? _own;

  void open(String ending, {required bool isKept}) {
    _key = '$_name-$ending';
    _isKept = isKept;
    if (!isKept) _store.remove(_key);
  }

  /// That of [owner], a hash, or of nobody when it is empty. Read again each time: another window may have written it, or forgotten.
  String of(String owner) {
    var held = _own ?? _stored(_key);
    if (owner.isNotEmpty && _own == null && held != null && held.owner.isEmpty) {
      // Written by another window where nobody is, since this person signed in here: theirs, or theirs would take its place.
      follow(owner);
      held = _stored(_key);
    }
    return held != null && held.owner == owner ? held.secret : '';
  }

  static bool isOne(Object? value) => value is String && _form.hasMatch(value);

  /// The one that the server has just made. False when there is one already that stays where it is, so that this is of the run alone.
  bool keep(String secret, String owner) {
    final stored = _stored(_key);
    // Of somebody who is signed in there while nobody is here, or of the same person: neither loses theirs.
    final isBeside = stored == null
        // One that cannot be read, maybe for a moment, is not replaced (SU-165).
        ? _store.has(_key)
        : stored.secret != secret && (owner.isEmpty || owner == stored.owner);
    if (isBeside || !_isKept) {
      _own = (secret: secret, owner: owner);
      return !isBeside;
    }
    _own = null;
    _write(_key, secret, owner);
    return true;
  }

  /// One that ended, unless another took its place.
  void drop(String secret) {
    if (_own?.secret == secret) _own = null;
    if (_stored(_key)?.secret == secret) _store.remove(_key);
  }

  /// Somebody signed in, or out when [owner] is empty: the first binds what is of nobody, and a sign-out ends what is bound. In every
  /// database, since the next person of this device may use another build.
  void follow(String owner) {
    _own = _after(_own, owner);
    for (final key in _store.keys('$_name-')) {
      final stored = _stored(key);
      final next = _after(stored, owner);
      if (next == null) {
        // One that cannot be read goes with a sign-out, since it may be of who leaves, and is never given to who comes.
        if (owner.isEmpty) _store.remove(key);
      } else if (next.owner != stored?.owner) {
        _write(key, next.secret, next.owner);
      }
    }
  }

  static _Held? _after(_Held? held, String owner) {
    if (held == null || held.owner == owner) return held;
    if (owner.isEmpty) return null;
    return held.owner.isEmpty ? (secret: held.secret, owner: owner) : held;
  }

  /// In every database.
  void forget() {
    _own = null;
    _store.keys('$_name-').forEach(_store.remove);
  }

  void _write(String key, String secret, String owner) => _store.write(key, {'secret': secret, 'owner': owner});

  /// As a stranger may have written it: whole, or none.
  _Held? _stored(String key) => switch (_store.read(key)) {
    {'secret': final String secret, 'owner': final String owner} when isOne(secret) && (owner.isEmpty || _hash.hasMatch(owner)) => (
      secret: secret,
      owner: owner,
    ),
    _ => null,
  };
}

typedef _Held = ({String secret, String owner});
