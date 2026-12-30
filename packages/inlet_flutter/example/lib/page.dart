import 'dart:async';

import 'package:flutter/material.dart';

/// One screen: a title bar, and its content in a column that scrolls, no wider than a person reads well.
class Screen extends StatelessWidget {
  const Screen({super.key, required this.title, required this.children, this.intro = '', this.heading});

  final String title;
  final List<Widget> children;

  /// What the screen is for, in the heading that has the focus as it is opened.
  final String intro;

  /// Another heading in its place.
  final Widget? heading;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text(title)),
    body: SafeArea(
      child: FocusTraversalGroup(
        policy: ReadingOrderTraversalPolicy(requestFocusCallback: _focusInView),
        child: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 640),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 12,
              children: [heading ?? Heading(intro), ...children],
            ),
          ),
        ),
        ),
      ),
    ),
  );
}

// Tab that wraps from the last control to the first leaves it out of view: Flutter scrolls towards where it was going alone.
void _focusInView(FocusNode node, {ScrollPositionAlignmentPolicy? alignmentPolicy, double? alignment, Duration? duration, Curve? curve}) {
  node.requestFocus();
  final context = node.context;
  if (context == null) return;
  for (final policy in const [ScrollPositionAlignmentPolicy.keepVisibleAtStart, ScrollPositionAlignmentPolicy.keepVisibleAtEnd]) {
    unawaited(Scrollable.ensureVisible(context, alignmentPolicy: policy));
  }
}

/// What a keyboard and a screen reader come to first, and where the focus returns when what had it is gone: a frame shows it.
class Heading extends StatefulWidget {
  const Heading(this.text, {super.key, this.node});

  final String text;

  /// To come back to it.
  final FocusNode? node;

  @override
  State<Heading> createState() => _HeadingState();
}

class _HeadingState extends State<Heading> {
  bool _isFocused = false;

  @override
  Widget build(BuildContext context) => Focus(
    autofocus: true,
    focusNode: widget.node,
    onFocusChange: (focused) {
      setState(() => _isFocused = focused);
      // Also when a screen sends the focus back here. Once it is laid out: the first focus comes before.
      if (!focused) return;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(Scrollable.ensureVisible(context, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart));
      });
    },
    child: Container(
      padding: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        border: Border.all(color: _isFocused ? Theme.of(context).colorScheme.primary : Colors.transparent, width: 2),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Semantics(header: true, child: Text(widget.text, style: Theme.of(context).textTheme.titleMedium)),
    ),
  );
}

/// A field under its name. The name wraps at any text size, where a floating label would be cut, and a screen reader hears the two as
/// one.
class Field extends StatelessWidget {
  const Field(this.label, this.field, {super.key, this.helper});

  final String label;
  final TextField field;
  final String? helper;

  @override
  Widget build(BuildContext context) => MergeSemantics(
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [Text(label), if (helper case final words?) Text(words), field]),
  );
}
