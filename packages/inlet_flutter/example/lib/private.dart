import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

// Flutter's diagnostics, which tools and error reports print, hold the words of a `Text` and of a field's controller. What a person
// typed or was sent goes through these two instead.

/// A controller whose `toString` says nothing of its text.
class PrivateController extends TextEditingController {
  PrivateController([String? text]) : super(text: text);

  @override
  String toString() => 'PrivateController';
}

/// A text of a person, drawn as `Text` draws one.
class Words extends StatelessWidget {
  const Words(this.words, {super.key, this.style}) : span = null;

  /// Marked words, as `replySpan` gives them.
  const Words.rich(InlineSpan this.span, {super.key, this.style}) : words = '';

  final String words;
  final InlineSpan? span;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => HiddenRichText(
    TextSpan(text: words, style: DefaultTextStyle.of(context).style.merge(style), children: [?span]),
    MediaQuery.textScalerOf(context),
  );
}

/// A `RichText` that tells diagnostics nothing of what it says.
class HiddenRichText extends RichText {
  HiddenRichText(InlineSpan span, TextScaler scaler, {super.key}) : super(text: span, textScaler: scaler);

  @override
  // ignore: must_call_super
  void debugFillProperties(DiagnosticPropertiesBuilder properties) {}
}
