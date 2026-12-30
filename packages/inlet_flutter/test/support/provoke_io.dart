import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'provoke.dart' show person, personsDocument, personsPath;

String get _missing => '${Directory.systemTemp.path}/quillfeather/Zoe Secret.txt';

/// A server of this process that says [answer] to whoever connects, and what a client makes of it.
Future<Object?> _told(String answer, {String scheme = 'http'}) async {
  final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((one) {
    one.listen((_) async {
      one.write(answer);
      await one.flush();
      one.destroy();
    }, onError: (_) {});
  });
  final client = HttpClient();
  try {
    final request = await client.getUrl(Uri.parse('$scheme://127.0.0.1:${server.port}/quillfeather?name=zoe'));
    return await utf8.decodeStream(await request.close());
  } finally {
    client.close(force: true);
    await server.close();
  }
}

/// What everything but a page adds. No address is of anybody.
final Map<String, FutureOr<Object?> Function()> provocations = {
  'file read': () => File(_missing).readAsStringSync(),
  'file read, later': () => File(_missing).readAsString(),
  'file write': () => File(_missing).writeAsStringSync(person),
  'file length': () => File(_missing).lengthSync(),
  'file delete': () => File(_missing).deleteSync(),
  'file rename': () => File(_missing).renameSync(personsPath),
  'file copy': () => File(_missing).copySync(personsPath),
  'file of root': () => File('/quillfeather').writeAsStringSync(person),
  'file is a folder': () => File(Directory.systemTemp.path).readAsStringSync(),
  'file of bytes': () {
    final folder = Directory.systemTemp.createTempSync('quillfeather');
    try {
      return (File('${folder.path}/zoe')..writeAsBytesSync([0x5A, 0xFF, 0xFE])).readAsStringSync();
    } finally {
      folder.deleteSync(recursive: true);
    }
  },
  'folder list': () => Directory(_missing).listSync(),
  'folder list, later': () => Directory(_missing).list().toList(),
  'folder create': () => Directory('/quillfeather/zoe').createSync(),
  'folder delete': () => Directory(_missing).deleteSync(),
  'link': () => Link(_missing).targetSync(),
  'process': () => Process.run('quillfeather-zoe', [person]),
  'process, now': () => Process.runSync('quillfeather-zoe', [person]),
  'connection refused': () => Socket.connect('127.0.0.1', 9),
  'connection too late': () => Socket.connect('127.0.0.1', 9, timeout: Duration.zero),
  'host': () => Socket.connect('zoe.quillfeather.invalid', 80),
  'http, refused': () async => (await HttpClient().getUrl(Uri.parse('http://127.0.0.1:9/quillfeather?name=zoe'))).close(),
  'http, host': () async => (await HttpClient().getUrl(Uri.parse('http://zoe.quillfeather.invalid/zoe'))).close(),
  'http, no host': () => HttpClient().getUrl(Uri.parse('quillfeather/zoe')),
  'http, scheme': () => HttpClient().getUrl(Uri.parse('quillfeather://zoe/')),
  'http, cut before headers': () => _told(''),
  'http, cut': () => _told('HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n$person'),
  'http, nonsense': () => _told('$person\r\n\r\n'),
  'http, header': () => _told('HTTP/1.1 200 OK\r\n$person\r\n\r\n'),
  'http, redirects': () => _told('HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://:$person/\r\n\r\n'),
  'http, document': () async => jsonDecode((await _told('HTTP/1.1 200 OK\r\nContent-Length: ${personsDocument.length}\r\n\r\n$personsDocument'))! as String),
  'tls': () => _told(person, scheme: 'https'),
  'header': () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    try {
      (await HttpClient().getUrl(Uri.parse('http://127.0.0.1:${server.port}/'))).headers.set('X-Name', '$person\n');
      return null;
    } finally {
      await server.close(force: true);
    }
  },
  'web socket': () => WebSocket.connect('ws://127.0.0.1:9/quillfeather'),
  'web socket, scheme': () => WebSocket.connect('quillfeather://zoe'),
  'cookie': () => Cookie(person, 'quillfeather;'),
  'http date': () => HttpDate.parse(person),
  'internet address': () => InternetAddress(person),
  'certificate': () => SecurityContext().useCertificateChainBytes(utf8.encode(person)),
  'gzip': () => gzip.decode(utf8.encode(person)),
  'isolate, message': () => ReceivePort().sendPort.send(ReceivePort()),
  'isolate, error': () => Isolate.run(() => int.parse(person)),
  'isolate, not sendable': () {
    final port = ReceivePort();
    return Isolate.run(() => port.first);
  },
};
