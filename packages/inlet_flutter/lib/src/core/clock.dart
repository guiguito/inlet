// Nothing of this file is exported: what needs a word has one.
// ignore_for_file: public_member_api_docs

import 'dart:async';

/// The two clocks. A wait is counted by the machine's, which a system clock that is set back does not hold.
base class InletClock {
  final _watch = Stopwatch()..start();

  /// Milliseconds since 1970: dates what is sent and kept.
  int now() => DateTime.now().millisecondsSinceEpoch;

  /// Since some moment; may stand still while the machine sleeps.
  Duration ticks() => _watch.elapsed;

  /// A test moves the time itself.
  Timer timer(Duration after, void Function() then) => Timer(after, then);

  /// This moment, for [since].
  Moment moment() => (ticks: ticks(), at: now());

  /// The longer of the two clocks: one stands still in sleep, and the other may be set back.
  Duration since(Moment then) {
    final passed = ticks() - then.ticks;
    final dated = Duration(milliseconds: now() - then.at);
    return passed > dated ? passed : dated;
  }

  /// Now, or [at], as the server reads a time.
  String iso([int? at]) => DateTime.fromMillisecondsSinceEpoch(at ?? now(), isUtc: true).toIso8601String();
}

typedef Moment = ({Duration ticks, int at});
