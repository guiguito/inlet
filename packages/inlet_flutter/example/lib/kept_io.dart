import 'dart:io';

// A file in the application's own folder, found without a plugin so that it can be read before there is a binding. Your application
// would use `path_provider`, or its own settings.
File get _file {
  final environment = Platform.environment;
  final folder = switch (Platform.operatingSystem) {
    // The system's temporary folder is inside the application's, on the phones.
    'android' => '${Directory.systemTemp.parent.path}/files',
    'ios' => '${Directory.systemTemp.parent.path}/Library',
    'windows' => environment['APPDATA'] ?? Directory.systemTemp.path,
    _ => environment['HOME'] ?? Directory.systemTemp.path,
  };
  return File('$folder/.inlet_example.json');
}

String? read() => _file.existsSync() ? _file.readAsStringSync() : null;

void write(String text) {
  _file.parent.createSync(recursive: true);
  _file.writeAsStringSync(text);
}

/// Ends the process without saying goodbye, as a native crash does.
void endProcess() => exit(1);

const canEndProcess = true;

/// Nothing is to be loaded again outside a browser.
void reload() {}
const canReload = false;
