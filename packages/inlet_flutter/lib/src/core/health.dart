// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'clock.dart';
import 'client.dart';
import 'pacer.dart';

/// What the deployment serves (FL-036): `/v1/health`, asked once for all modules.
final class Health {
  Health(this._clock, this._client, {required void Function(String) say}) : _say = say, _pacer = Pacer(_clock), _pause = Pacer(_clock);

  static const _again = Duration(minutes: 10);

  final InletClock _clock;
  final Client _client;
  final void Function(String) _say;
  final Pacer _pacer;

  /// What the server itself asked for, which nothing shortens.
  final Pacer _pause;
  final _told = <String>{};
  Set<String> _capabilities = {};
  bool _isKnown = false;
  Duration _askedAt = Duration.zero;
  Future<void>? _asking;

  /// Whether it has answered once: what it does not list is then not there, rather than not known.
  bool get isKnown => _isKnown;

  /// The same as [lists] without asking, for a page that closes.
  bool knows(String capability) => _capabilities.contains(capability);

  /// How long the server asked to wait before it is asked again.
  Duration get left => _pause.left;

  /// How long until [lists] would ask again, or zero when it lists [capability] or would ask now.
  Duration untilNext(String capability) {
    if (knows(capability)) return Duration.zero;
    final wait = _isKnown ? _again - (_clock.ticks() - _askedAt) : _pacer.left;
    final longer = wait > _pause.left ? wait : _pause.left;
    return longer > Duration.zero ? longer : Duration.zero;
  }

  /// Something happened, as a person who writes or comes back: what is not known yet is asked for at the next [lists], however
  /// often it could not be.
  void hurry() {
    if (!_isKnown) _pacer.answered();
  }

  /// Whether it serves a capability. No also while it cannot be asked: a module keeps what waits and calls this again at its next
  /// turn, which costs nothing before there is a reason to ask again.
  Future<bool> lists(String capability) async {
    if (!knows(capability) && (_asking != null || (_pacer.isOpen && _pause.isOpen && (!_isKnown || _clock.ticks() - _askedAt >= _again)))) {
      await (_asking ??= _ask().whenComplete(() => _asking = null));
    }
    if (_isKnown && !knows(capability) && _told.add(capability)) {
      _say('This Inlet does not serve $capability, or not yet. What waits is kept, and it is asked again every ten minutes.');
    }
    return knows(capability);
  }

  Future<void> _ask() async {
    final answer = await _client.send('GET', Client.health);
    if (answer.body case {'capabilities': final List<Object?> capabilities} when answer.status == 200) {
      _capabilities = capabilities.whereType<String>().toSet();
      _isKnown = true;
      _askedAt = _clock.ticks();
      _pacer.answered();
    } else {
      _pacer.failed();
      if (answer.retryAfter > Duration.zero) _pause.paused(answer.retryAfter);
    }
  }
}
