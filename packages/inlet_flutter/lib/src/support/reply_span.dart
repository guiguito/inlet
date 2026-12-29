/// The Markdown of a reply as Flutter draws it (FL-088), read as `parseReply` of `@inlet/shared` reads it: paragraphs, bold, italic,
/// lists, quotes, links and code, and nothing else. The examples `markdown` hold both to the same.
library;

import 'package:flutter/widgets.dart';

import '../core/text.dart';

/// What a reply says, to be drawn by a `Text.rich`: its paragraphs, bold, italic, lists, quotes, links and code. What is none of these
/// stays the text that was written, a picture too.
///
/// A link goes to `http`, `https` or `mailto` alone. It is a widget inside the text, which a keyboard and a screen reader reach, and
/// calls [onLink]: open the address outside of the application. Without [onLink] the address is written behind its words.
///
/// The words of a link have the style around the text, not that of the `Text` itself: give both one with `DefaultTextStyle.merge`.
InlineSpan replySpan(String markdown, {void Function(Uri address)? onLink, TextStyle? codeStyle, TextStyle? linkStyle}) =>
    _Drawing(onLink, codeStyle ?? _code, linkStyle ?? _link).span(parseReply(markdown.replaceAll(_directions, '')));

const _code = TextStyle(fontFamily: 'monospace', fontFamilyFallback: ['Menlo', 'Consolas', 'Courier New']);
const _link = TextStyle(decoration: TextDecoration.underline);

/// What turns the direction of all that follows, so that an address may be read backwards. A mark for one letter stays.
final _directions = RegExp('[\u202A-\u202E\u2066-\u2069]');

/// How deep bold, italic and links go inside one another.
const _deepest = 4;
const _longestAddress = 2048;

/// Each is a widget of its own to lay out. Those after are text, with their address.
const _mostLinks = 100;

// --- What is read ---

/// A part of a line.
sealed class ReplyInline {
  const ReplyInline();
}

/// Text, or code.
final class ReplyText extends ReplyInline {
  /// Of a [text].
  const ReplyText(this.text, {this.isCode = false});

  /// As it was written.
  final String text;

  /// Between two single backticks.
  final bool isCode;
}

/// Bold or italic.
final class ReplyMark extends ReplyInline {
  /// Of what it holds.
  const ReplyMark(this.children, {required this.isBold});

  /// What it holds.
  final List<ReplyInline> children;

  /// Otherwise italic.
  final bool isBold;
}

/// A link.
final class ReplyLink extends ReplyInline {
  /// To an [address].
  const ReplyLink(this.children, this.address, this.written);

  /// Its words.
  final List<ReplyInline> children;

  /// Of `http`, `https` or `mailto`.
  final Uri address;

  /// The address, as it was written.
  final String written;
}

/// What a block is.
enum ReplyKind {
  /// Lines of text.
  paragraph,

  /// Its items with a dot.
  list,

  /// Its items with a number, from 1.
  numbered,

  /// What somebody else said.
  quote,

  /// Lines of code.
  code,
}

/// A block: one part, or one for each item of a list.
final class ReplyBlock {
  /// Of a [kind].
  const ReplyBlock(this.kind, this.parts);

  /// What it is.
  final ReplyKind kind;

  /// What it says.
  final List<List<ReplyInline>> parts;
}

/// After the backticks, a language at most: more words written there would be lost.
final _fence = RegExp(r'^ {0,3}(`{3,})[ \t]*(?:([A-Za-z0-9_+#.\-]+)[ \t]*)?$');
final _ticks = RegExp(r'^`+$');
final _quoted = RegExp(r'^ {0,3}> ?');
final _item = RegExp(r'^\s*(?:[-*+]|(\d{1,9})[.)])[ \t]+(?=\S)');
final _lines = RegExp(r'\r\n?|\n');

/// Lines into blocks, in a time that grows with the length alone.
List<ReplyBlock> parseReply(String markdown) {
  final lines = markdown.split(_lines);
  final trimmed = [for (final line in lines) trimText(line)];
  final blocks = <ReplyBlock>[];
  final paragraph = <String>[];
  final quote = <String>[];
  final items = <List<String>>[];
  var isOrdered = false;
  // A blank line leaves a list open: the next line says whether it goes on.
  var hasGap = false;

  // For each line, the longest closing fence after it: found once, so that no opener searches to the end.
  final closers = List.filled(lines.length, 0);
  for (var at = lines.length - 1, longest = 0; at >= 0; at -= 1) {
    closers[at] = longest;
    if (trimmed[at].length > longest && _ticks.hasMatch(trimmed[at])) longest = trimmed[at].length;
  }

  void flush() {
    if (paragraph.isNotEmpty) blocks.add(ReplyBlock(ReplyKind.paragraph, [_inline(paragraph.join('\n'))]));
    if (quote.isNotEmpty) blocks.add(ReplyBlock(ReplyKind.quote, [_inline(trimText(quote.join('\n')))]));
    if (items.isNotEmpty) {
      blocks.add(ReplyBlock(isOrdered ? ReplyKind.numbered : ReplyKind.list, [for (final item in items) _inline(item.join('\n'))]));
    }
    paragraph.clear();
    quote.clear();
    items.clear();
    hasGap = false;
  }

  for (var at = 0; at < lines.length; at += 1) {
    final line = lines[at];
    final text = trimmed[at];
    final opener = _fence.firstMatch(line);
    final ticks = opener?[1] ?? '';
    final item = _item.firstMatch(line);
    final number = item?[1];
    final isListed = items.isNotEmpty;
    // A word after the backticks is the language only of a fence that closes: else it is what was said.
    if (ticks.isNotEmpty && (opener?[2] == null || closers[at] >= ticks.length)) {
      flush();
      final code = <String>[];
      for (at += 1; at < lines.length; at += 1) {
        if (trimmed[at].startsWith(ticks) && _ticks.hasMatch(trimmed[at])) break;
        code.add(lines[at]);
      }
      blocks.add(ReplyBlock(ReplyKind.code, [[ReplyText(code.join('\n'), isCode: true)]]));
    } else if (text.isEmpty) {
      isListed ? hasGap = true : flush();
    } else if (_quoted.matchAsPrefix(line) case final mark?) {
      if (quote.isEmpty) flush();
      quote.add(line.substring(mark.end));
    } else if (item != null && (number == null || number == '${isListed && isOrdered ? items.length + 1 : 1}')) {
      // A numbered line is an item only when it says the number it will be given.
      if (!isListed || isOrdered != (number != null)) flush();
      isOrdered = number != null;
      hasGap = false;
      items.add([trimText(line.substring(item.end))]);
    } else if (isListed && !hasGap && (line.startsWith(' ') || line.startsWith('\t'))) {
      items.last.add(text);
    } else {
      if (paragraph.isEmpty) flush();
      paragraph.add(text);
    }
  }
  flush();
  return blocks;
}

final class _Frame {
  _Frame(this.mark);

  final String mark;
  final children = <ReplyInline>[];
}

/// A mark, or what is between two.
final _token = RegExp(r'\\[!-/:-@\[-`{-~]|`+|\*+|_+|[\[\]\\]|[^\\`*_\[\]]+');
final _parenthesis = RegExp('[()\u0001-\u0020]');

/// Written in full, as `inlet-godot` takes one. A server whose name has a bracket, as in IPv6, is no link.
final _address = RegExp(r'^(?:https?://(?:[^/?#\\\[\]<>^|@]*@)?[^/?#\\\[\]<>^|@%:]+(?::[0-9]{0,5})?(?:[/?#].*)?|mailto:.*)$', caseSensitive: false);
final _space = RegExp(r'\s');
final _word = RegExp(r'[\p{L}\p{N}]', unicode: true);

/// One pass forward, with a stack no deeper than the nesting. The first frame is the text itself.
List<ReplyInline> _inline(String source) {
  final stack = [_Frame('')];
  final closings = _closings(source);
  // Up to where it was read, past the token when a link or code took more.
  var read = 0;

  void add(String text) => stack.last.children.add(ReplyText(text));
  int find(String mark) => stack.lastIndexWhere((frame) => frame.mark == mark);
  // A mark that never closed is what was typed: it and what followed it go back to where it opened.
  void drop(int at) {
    final frame = stack.removeAt(at);
    stack[at - 1].children
      ..add(ReplyText(frame.mark))
      ..addAll(frame.children);
  }

  // What a frame holds, off the stack, what was opened inside it and not closed becoming text.
  List<ReplyInline> take(int at) {
    while (stack.length > at + 1) {
      drop(stack.length - 1);
    }
    return stack.removeLast().children;
  }

  bool hasSome(int at) => stack[at].children.isNotEmpty || stack.length > at + 1;

  bool isSpace(int at) => at < 0 || at >= source.length || _space.hasMatch(source[at]);
  // A half of a pair is no letter, as in JavaScript.
  bool isWord(int at) => at >= 0 && at < source.length && source.codeUnitAt(at) & 0xF800 != 0xD800 && _word.hasMatch(source[at]);

  for (final token in _token.allMatches(source)) {
    if (token.end <= read) continue;
    var at = token.start > read ? token.start : read;
    final text = source.substring(at, token.end);
    switch (text[0]) {
      case r'\':
        add(text[text.length - 1]);
      case '`':
        // A span is between two single ones. A longer run is what was typed.
        final end = text.length == 1 ? source.indexOf('`', at + 1) : -1;
        if (end > 0 && !source.startsWith('`', end + 1)) {
          stack.last.children.add(ReplyText(source.substring(at + 1, end), isCode: true));
          read = end + 1;
        } else {
          add(text);
        }
      // Four or more is a row of them, not a mark.
      case '*' || '_' when text.length < 4:
        final letter = text[0];
        for (var left = text.length; left > 0;) {
          // Of `***`, the italic opened last closes first.
          final isSingle = left == 1 || (stack.last.mark == letter && left != 2);
          final mark = isSingle ? letter : letter * 2;
          final after = at + mark.length;
          final open = find(mark);
          // `_` inside a word is part of it, as in the names code is full of.
          final isOfWords = letter == '_';
          if (open > 0 && !isSpace(at - 1) && !(isOfWords && isWord(after)) && hasSome(open)) {
            final children = take(open);
            stack.last.children.add(ReplyMark(children, isBold: !isSingle));
          } else if (open < 0 && stack.length <= _deepest && !isSpace(after) && !(isOfWords && isWord(at - 1))) {
            stack.add(_Frame(mark));
          } else {
            add(mark);
          }
          at += mark.length;
          left -= mark.length;
        }
      case '[' when stack.length <= _deepest:
        stack.add(_Frame('['));
      case ']' when find('[') > 0:
        final open = find('[');
        final closing = closings[at + 1];
        final written = closing == null || closing - at - 2 > _longestAddress ? '' : source.substring(at + 2, closing);
        final address = _address.hasMatch(written) ? Uri.tryParse(written) : null;
        if (closing != null && address != null && const {'http', 'https', 'mailto'}.contains(address.scheme) && hasSome(open)) {
          final children = take(open);
          // No link inside a link: an earlier bracket that is still open was only a bracket.
          for (var outer = find('['); outer > 0; outer = find('[')) {
            drop(outer);
          }
          stack.last.children.add(ReplyLink(children, address, written));
          read = closing + 1;
        } else {
          // What opened inside it may still close further on.
          drop(open);
          add(']');
        }
      default:
        add(text);
    }
  }
  while (stack.length > 1) {
    drop(stack.length - 1);
  }
  return stack.first.children;
}

/// Where each parenthesis closes: its own may be in pairs, and no space is in an address. Found once for all.
Map<int, int> _closings(String source) {
  final closings = <int, int>{};
  if (!source.contains('](')) return closings;
  final open = <int>[];
  for (final found in _parenthesis.allMatches(source)) {
    switch (found[0]) {
      case '(':
        open.add(found.start);
      case ')':
        if (open.isNotEmpty) closings[open.removeLast()] = found.start;
      default:
        open.clear();
    }
  }
  return closings;
}

// --- What is drawn ---

final class _Drawing {
  _Drawing(this._onLink, this._codeStyle, this._linkStyle);

  final void Function(Uri)? _onLink;
  final TextStyle _codeStyle;
  final TextStyle _linkStyle;
  int _links = 0;

  TextSpan span(List<ReplyBlock> blocks) => TextSpan(children: [
    for (final (index, block) in blocks.indexed) ...[
      if (index > 0) const TextSpan(text: '\n\n'),
      for (final (at, part) in block.parts.indexed) ...[
        if (at > 0) const TextSpan(text: '\n'),
        ..._block(block.kind, at, part),
      ],
    ],
  ]);

  List<InlineSpan> _block(ReplyKind kind, int at, List<ReplyInline> part) {
    final (first, next) = switch (kind) {
      ReplyKind.list => ('• ', '\n  '),
      ReplyKind.numbered => ('${at + 1}. ', '\n  '),
      ReplyKind.quote => ('> ', '\n> '),
      ReplyKind.paragraph || ReplyKind.code => ('', '\n'),
    };
    return [if (first.isNotEmpty) TextSpan(text: first), ..._spans(part, next, const TextStyle(), isInLink: false)];
  }

  /// [style]: what the marks around it make of it, for a link, which does not take it from the text it stands in.
  List<InlineSpan> _spans(List<ReplyInline> parts, String newLine, TextStyle style, {required bool isInLink}) {
    final spans = <InlineSpan>[];
    final words = StringBuffer();
    // Neighbours in one: thousands of marks that are none are one text.
    void flush() {
      if (words.isNotEmpty) spans.add(TextSpan(text: '$words'));
      words.clear();
    }

    for (final part in parts) {
      if (part is ReplyText && !part.isCode) {
        words.write(newLine == '\n' ? part.text : part.text.replaceAll('\n', newLine));
        continue;
      }
      flush();
      switch (part) {
        case ReplyText(:final text):
          spans.add(TextSpan(text: newLine == '\n' ? text : text.replaceAll('\n', newLine), style: _codeStyle));
        case ReplyMark(:final children, :final isBold):
          final mark = isBold ? const TextStyle(fontWeight: FontWeight.bold) : const TextStyle(fontStyle: FontStyle.italic);
          spans.add(TextSpan(style: mark, children: _spans(children, newLine, style.merge(mark), isInLink: isInLink)));
        case ReplyLink(:final children, :final address, :final written):
          final onLink = _onLink;
          _links += 1;
          if (onLink == null || _links > _mostLinks) {
            final label = _plain(children);
            spans.addAll(_spans(children, newLine, style, isInLink: true));
            // The address is where the link goes: said once.
            if (label != written && 'mailto:$label' != written) words.write(' ($written)');
          } else {
            spans.add(WidgetSpan(
              alignment: PlaceholderAlignment.baseline,
              baseline: TextBaseline.alphabetic,
              child: _Link(
                address: address,
                onLink: onLink,
                span: TextSpan(style: style.merge(_linkStyle), children: _spans(children, newLine, style, isInLink: true)),
              ),
            ));
          }
      }
    }
    flush();
    return spans;
  }

  static String _plain(List<ReplyInline> parts) => [
    for (final part in parts)
      switch (part) {
        ReplyText(:final text) => text,
        ReplyMark(:final children) || ReplyLink(:final children) => _plain(children),
      },
  ].join();
}

/// Enter and a tap open it, a keyboard reaches it, and a screen reader says that it is a link.
final class _Link extends StatefulWidget {
  const _Link({required this.address, required this.onLink, required this.span});

  final Uri address;
  final void Function(Uri) onLink;
  final InlineSpan span;

  @override
  State<_Link> createState() => _LinkState();
}

final class _LinkState extends State<_Link> {
  bool _isFocused = false;

  void _open() => widget.onLink(widget.address);

  // A node of its own, or the whole text would be one link to a screen reader.
  @override
  Widget build(BuildContext context) => MergeSemantics(
    child: Semantics(
      link: true,
      linkUrl: widget.address,
      child: FocusableActionDetector(
        mouseCursor: SystemMouseCursors.click,
        onShowFocusHighlight: (isFocused) => setState(() => _isFocused = isFocused),
        actions: {
          ActivateIntent: CallbackAction<ActivateIntent>(onInvoke: (_) => _open()),
          ButtonActivateIntent: CallbackAction<ButtonActivateIntent>(onInvoke: (_) => _open()),
        },
        child: GestureDetector(
          onTap: _open,
          child: DecoratedBox(
            position: DecorationPosition.foreground,
            decoration: BoxDecoration(border: _isFocused ? Border.all(color: DefaultTextStyle.of(context).style.color ?? const Color(0xFF808080)) : null),
            // The text around it is scaled as a whole, and this with it.
            child: Text.rich(widget.span, textScaler: TextScaler.noScaling),
          ),
        ),
      ),
    ),
  );
}
