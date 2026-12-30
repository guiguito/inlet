// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:math';

import 'clock.dart';

/// When a module may send again on its route (FL-030): one for each, so that a `429` stops nothing else.
final class Pacer {
  Pacer(this._clock);

  /// Between two requests of one queue: `await core.wait(Pacer.between)`.
  static const between = Duration(milliseconds: 100);
  static const _longest = 300000;

  final InletClock _clock;
  final _dice = Random();
  int _failures = 0;
  Duration _until = Duration.zero;

  bool get isOpen => left <= Duration.zero;

  Duration get left => _until - _clock.ticks();

  /// No answer, or one that says to try again: 1 s, then twice as long each time, up to five minutes. Up to half less, so that
  /// everybody does not come back at once to a server that does.
  void failed() {
    _failures += 1;
    _wait(min(_longest, 1000 << min(_failures - 1, 20)) * (0.5 + _dice.nextDouble() / 2));
  }

  /// `Retry-After`, of a `429` or a `503`; a minute when it does not say. Up to a tenth more, for the same reason.
  void paused(Duration retryAfter) =>
      _wait((retryAfter > Duration.zero ? retryAfter.inMilliseconds : 60000) * (1 + _dice.nextDouble() / 10));

  void answered() {
    _failures = 0;
    _until = Duration.zero;
  }

  void _wait(double milliseconds) => _until = _clock.ticks() + Duration(milliseconds: milliseconds.round());
}
