import 'dart:convert';
import 'dart:io';

/// One case of a rule that every SDK applies alike (FL-100).
typedef Example = ({String name, Object? input, Object? output});

/// The cases of a file that the TypeScript code writes, and `inlet-godot` reads too.
List<Example> examples(String name) {
  final rows = jsonDecode(File('../godot/tests/examples/$name.json').readAsStringSync()) as List<Object?>;
  return [
    for (final row in rows.cast<Map<String, Object?>>())
      (name: row['name']! as String, input: row['in'], output: row['out']),
  ];
}
