/// 9.5: an application without the package, against which `tool/phone.mjs` measures what it adds.
library;

import 'package:flutter/widgets.dart';

void main() => runApp(
  GestureDetector(onTap: () => debugPrint('tapped'), child: const ColoredBox(color: Color(0xFF204060))),
);
