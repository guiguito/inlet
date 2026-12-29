// Mistakes on purpose, and Material as the oldest Flutter has it.
// ignore_for_file: avoid_dynamic_calls, deprecated_member_use, discarded_futures, null_argument_to_non_null_type, unawaited_futures

/// What goes wrong in Dart and in Flutter, provoked, with a person's words in every place that takes a text (FL-044). Run in a
/// release by test/shapes/main.dart, whose texts are kept in dart_shapes.json, and by the unit tests as they are.
library;

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart' show kIsWasm;
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart' show Ticker, TickerCallback;
import 'package:flutter/services.dart';

import 'provoke_io.dart' if (dart.library.js_interop) 'provoke_web.dart' as other;

/// A person's, and in no text of Dart or Flutter.
const person = 'Zoe Quillfeather';
const personsPath = '/Users/quillfeather/Zoe Secret.txt';
const personsDocument = '{"password": quillfeather-hunter2, "name": "$person"}';

/// No part of the above may leave.
final personal = RegExp('quill|zoe|hunter2|secret', caseSensitive: false);

/// A class of an application, which the web and `--obfuscate` rename.
class Customer {
  Customer(this.name);
  final String name;
  late final String address;
  @override
  String toString() => name;
}

class QuillfeatherException implements Exception {
  @override
  String toString() => 'The order of $person failed';
}

enum Door { open, shut }

/// Kept from the compiler, which would find the mistakes itself.
@pragma('vm:never-inline')
@pragma('dart2js:never-inline')
@pragma('wasm:never-inline')
T hide<T>(T value) => DateTime.now().microsecondsSinceEpoch == 0 ? throw StateError('never') : value;

dynamic get _name => hide<Object?>(person);
dynamic get _null => hide<Object?>(null);
dynamic get _customer => hide<Object?>(Customer(person));

/// The first error that [work] ends in, thrown or told to the zone.
Future<Object?> errorOf(FutureOr<Object?> Function() work) async {
  final heard = Completer<Object?>();
  void hear(Object? error) => heard.isCompleted ? null : heard.complete(error);
  runZonedGuarded(() async {
    try {
      await work();
    } on Object catch (error) {
      hear(error);
      return;
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));
    hear(null);
  }, (error, _) => hear(error));
  return heard.future.timeout(const Duration(seconds: 5), onTimeout: () => null);
}

final Map<String, FutureOr<Object?> Function()> provocations = {
  'int.parse': () => int.parse(hide(person)),
  'int.parse, empty': () => int.parse(hide('')),
  'int.parse, radix': () => int.parse(hide(person), radix: 16),
  'int.parse, at': () => int.parse(hide('12 $person')),
  'double.parse': () => double.parse(hide(person)),
  'num.parse': () => num.parse(hide(person)),
  'BigInt.parse': () => BigInt.parse(hide(person)),
  'bool.parse': () => bool.parse(hide(person)),
  'DateTime.parse': () => DateTime.parse(hide(person)),
  'DateTime out of range': () => DateTime.fromMillisecondsSinceEpoch(hide(9000000000000000)),
  'Uri.parse, address': () => Uri.parse(hide('http://zoe@quill feather:port/')),
  'Uri.parse, port': () => Uri.parse(hide('http://quillfeather.invalid:zoe/')),
  'Uri.parse, scheme': () => Uri.parse(hide('::$person')),
  'Uri.parse, host': () => Uri.parse(hide('http://[quillfeather]/')),
  'Uri.parse, IPv6': () => Uri.parse(hide('http://[1:2:zoe]/')),
  'Uri.parse, empty scheme': () => Uri.parse(hide(':quillfeather')),
  'Uri.decodeComponent': () => Uri.decodeComponent(hide('%zoe$person')),
  'Uri.decodeComponent, cut': () => Uri.decodeComponent(hide('$person%')),
  'Uri.parseIPv4Address': () => Uri.parseIPv4Address(hide(person)),
  'Uri.parseIPv6Address': () => Uri.parseIPv6Address(hide(person)),
  'Uri.origin': () => Uri.parse(hide('quillfeather:/zoe')).origin,
  'Uri.origin, no scheme': () => Uri.parse(hide('quillfeather/zoe')).origin,
  'Uri.toFilePath': () => Uri.parse(hide('http://quillfeather.invalid/zoe')).toFilePath(),
  'Uri.toFilePath, query': () => Uri.parse(hide('file:///quillfeather?zoe')).toFilePath(),
  'UriData.parse': () => UriData.parse(hide(person)),
  'UriData.parse, data': () => UriData.parse(hide('data:quillfeather')).contentAsString(),
  'jsonDecode, document': () => jsonDecode(hide(personsDocument)),
  'jsonDecode, empty': () => jsonDecode(hide('')),
  'jsonDecode, cut': () => jsonDecode(hide('{"name": "$person')),
  'jsonDecode, word': () => jsonDecode(hide(person)),
  'jsonDecode, number': () => jsonDecode(hide('{"quillfeather": -zoe}')),
  'jsonDecode, escape': () => jsonDecode(hide(r'"\quillfeather"')),
  'jsonDecode, unicode': () => jsonDecode(hide(r'"\uzoequill"')),
  'jsonDecode, control': () => jsonDecode(hide('"zoe\u0001quill"')),
  'jsonDecode, more': () => jsonDecode(hide('{} $person')),
  'jsonDecode, comma': () => jsonDecode(hide('["$person",]')),
  'jsonDecode, of bytes': () => utf8.decoder.fuse(json.decoder).convert(utf8.encode(hide(personsDocument))),
  'jsonEncode, object': () => jsonEncode({'name': _customer}),
  'jsonEncode, cycle': () {
    final list = <Object?>[person];
    list.add(list);
    return jsonEncode(list);
  },
  'jsonEncode, toJson throws': () => jsonEncode(_customer, toEncodable: (_) => throw FormatException(person)),
  'utf8.decode': () => utf8.decode(hide(Uint8List.fromList([0x5A, 0xFF, 0x51]))),
  'utf8.decode, cut': () => utf8.decode(hide(Uint8List.fromList([0x5A, 0xE2, 0x82]))),
  'ascii.encode': () => ascii.encode(hide('Zoé $person')),
  'ascii.decode': () => ascii.decode(hide([0x5A, 0xFF])),
  'latin1.encode': () => latin1.encode(hide('$person €')),
  'latin1.decode': () => latin1.decode(hide([0x5A, 0x1FF])),
  'base64.decode': () => base64.decode(hide('$person!')),
  'base64.decode, length': () => base64.decode(hide('zoequ')),
  'base64.decode, padding': () => base64.decode(hide('zoe=quil')),
  'list index': () => hide([person])[hide(3)],
  'list index, empty': () => hide(<String>[])[hide(0)],
  'list index, negative': () => hide([person])[hide(-1)],
  'list assign': () => hide([person])[hide(3)] = person,
  'list sublist': () => hide([person]).sublist(hide(3)),
  'list sublist, turned': () => hide([person, person, person]).sublist(hide(2), hide(1)),
  'list getRange': () => hide([person]).getRange(hide(0), hide(4)).toList(),
  'list removeAt': () => hide([person]).removeAt(hide(5)),
  'list insert': () => hide([person]).insert(hide(5), person),
  'list removeLast': () => hide(<String>[]).removeLast(),
  'list elementAt': () => hide({person}).elementAt(hide(4)),
  'list first': () => hide(<String>[]).first,
  'list last': () => hide(<String>[]).last,
  'list single': () => hide(<String>[]).single,
  'list single, two': () => hide([person, person]).single,
  'list reduce': () => hide(<String>[]).reduce((a, b) => a),
  'list firstWhere': () => hide([person]).firstWhere((one) => one.isEmpty),
  'list fixed': () => hide(List.filled(1, person)).add(person),
  'list fixed, remove': () => hide(List.filled(1, person)).removeAt(0),
  'list fixed, clear': () => hide(List.filled(1, person)).clear(),
  'list unmodifiable': () => hide(List<String>.unmodifiable([person])).add(person),
  'list unmodifiable, assign': () => hide(List<String>.unmodifiable([person]))[0] = person,
  'list const': () => hide(const [person]).add(person),
  'list view': () => hide(UnmodifiableListView([person])).add(person),
  'list length': () => hide([person]).length = hide(-1),
  'list length, null': () => hide([person]).length = hide(3),
  'list filled': () => List.filled(hide(-1), person),
  'list changed': () {
    final list = hide([person, person]);
    for (final one in list) {
      if (list.length > 99) break;
      list.add(one);
    }
    return null;
  },
  'map changed': () {
    final map = hide({person: 1});
    for (final one in map.keys) {
      if (map.length > 99) break;
      map['$one!'] = 2;
    }
    return null;
  },
  'set changed': () {
    final set = hide({person});
    for (final one in set) {
      if (set.length > 99) break;
      set.add('$one!');
    }
    return null;
  },
  'map const': () => hide(const {person: 1})[person] = 2,
  'map unmodifiable': () => hide(Map<String, int>.unmodifiable({person: 1}))[person] = 2,
  'map view, remove': () => hide(UnmodifiableMapView({person: 1})).remove(person),
  'map update': () => hide({person: 1}).update('Zoe', (one) => one),
  'set const': () => hide(const {person}).add('Zoe'),
  'set unmodifiable': () => hide(Set<String>.unmodifiable({person})).add('Zoe'),
  'queue first': () => Queue<String>().removeFirst(),
  'splay tree': () => (SplayTreeMap<dynamic, int>()..[_name] = 1)[Object()],
  'typed list': () => hide(Uint8List(2))[hide(7)],
  'typed list, view': () => hide(Uint8List(2)).buffer.asUint32List(hide(1)),
  'byte data': () => hide(ByteData(2)).getInt32(hide(0)),
  'string index': () => hide(person)[hide(99)],
  'string substring': () => hide(person).substring(hide(99)),
  'string substring, turned': () => hide(person).substring(hide(3), hide(1)),
  'string replaceRange': () => hide(person).replaceRange(hide(90), hide(99), ''),
  'string codeUnitAt': () => hide(person).codeUnitAt(hide(99)),
  'string repeated': () => String.fromCharCode(hide(-1)),
  'string indexOf': () => hide(person).indexOf('q', hide(99)),
  'regexp': () => RegExp(hide('($person')),
  'regexp, repeat': () => RegExp(hide('*$person')),
  'regexp, group': () => RegExp('(Z)').firstMatch(hide(person))!.group(hide(7)),
  'regexp, name': () => RegExp('(?<a>Z)').firstMatch(hide(person))!.namedGroup(hide('quillfeather')),
  'null check': () => hide<String?>(null)!.length,
  'null, method': () => _null.greet(person),
  'null, getter': () => _null.length,
  'null, call': () => _null(),
  'null, index': () => _null[0],
  'null, operator': () => _null + 1,
  'null, setter': () => _null.length = 3,
  'cast': () => _name as int,
  'cast, of a class': () => _customer as int,
  'cast, to a class': () => _name as Customer,
  'cast, null': () => _null as String,
  'cast, list': () => hide<Object?>([person]) as List<int>,
  'cast, in a list': () => hide([person]).cast<int>().first,
  'cast, map': () => hide<Object?>(<String, Object?>{'name': person}) as Map<String, int>,
  'assigned': () {
    final int number = _name; // ignore: argument_type_not_assignable, invalid_assignment
    return number;
  },
  'missing method': () => _name.greet(person),
  'missing method, named': () => _name.greet(who: person),
  'missing method, more': () => _name.greet(person, 1, null, [person], who: person),
  'missing getter': () => _name.quantity,
  'missing setter': () => _name.quantity = person,
  'missing operator': () => _name - person,
  'missing index': () => hide<dynamic>(5)[person],
  'missing method, of a class': () => _customer.greet(person),
  'missing getter, of a class': () => _customer.quantity,
  'missing method, of a map': () => hide<dynamic>({'name': person}).greet(person),
  'missing method, of a list': () => hide<dynamic>([person]).greet(person),
  'not a function': () => _name(person),
  'wrong arguments': () => (hide<dynamic>((String name) => name))(person, person),
  'wrong arguments, of a method': () => _name.substring(),
  'wrong argument': () => _name.substring(person),
  'wrong argument, of a closure': () => (hide<dynamic>((int number) => number))(person),
  'Function.apply': () => Function.apply(hide((String name) => name), [person, person]),
  'argument': () => hide<dynamic>(<int>[1]).add(person),
  'late field': () => Customer(person).address,
  'late field, twice': () => (Customer(person)..address = person).address = person,
  'late local': () {
    late String name;
    if (hide(false)) name = person;
    return name;
  },
  'division': () => hide(1) ~/ hide(0),
  'modulo': () => hide(1) % hide(0),
  'infinity': () => hide(double.infinity).toInt(),
  'NaN': () => hide(double.nan).round(),
  'toStringAsFixed': () => hide(1.0).toStringAsFixed(hide(200)),
  'toRadixString': () => hide(1).toRadixString(hide(99)),
  'shift': () => hide(1) << hide(-1),
  'enum byName': () => Door.values.byName(hide(person)),
  'clamp': () => hide(1).clamp(hide(3), hide(2)),
  // WebAssembly never comes to its end.
  if (!kIsWasm) 'stack overflow': () {
    int deeper(int n) => deeper(n + 1) + hide(1);
    return deeper(0);
  },
  'checkNotNull': () => ArgumentError.checkNotNull(hide<String?>(null), 'quantity'),
  'checkValidIndex': () => RangeError.checkValidIndex(hide(5), hide([person])),
  'checkValidRange': () => RangeError.checkValidRange(hide(5), hide(2), hide(3)),
  'checkValueInInterval': () => RangeError.checkValueInInterval(hide(5), 0, 3, 'quantity'),
  'checkNotNegative': () => RangeError.checkNotNegative(hide(-5), 'quantity'),
  // Of an application's own, with words of a person.
  'own ArgumentError': () => throw ArgumentError('No customer $person'),
  'own ArgumentError, of a value': () => throw ArgumentError.value(person, 'customer', 'Not known as $person'),
  'own ArgumentError, of a name': () => throw ArgumentError.value(5, person),
  'own ArgumentError, notNull': () => throw ArgumentError.notNull(person),
  'own RangeError': () => throw RangeError('$person is too old'),
  'own RangeError, of a value': () => throw RangeError.value(17, person, 'The age of $person'),
  'own RangeError, of a range': () => throw RangeError.range(17, 18, 99, person, 'The age of $person'),
  'own StateError': () => throw StateError('$person is signed out'),
  'own FormatException': () => throw const FormatException('$person is no number', person, 3),
  'own FormatException, of lines': () => throw const FormatException('Invalid number', 'one\n$person\nthree', 5),
  'own Exception': () => throw Exception('$person is signed out'),
  'own Exception, of nothing': () => throw Exception(),
  'own UnsupportedError': () => throw UnsupportedError('$person is not supported'),
  'own UnimplementedError': () => throw UnimplementedError('later, for $person'),
  'own UnimplementedError, of nothing': () => throw UnimplementedError(),
  'own ConcurrentModificationError': () => throw ConcurrentModificationError(person),
  'own TimeoutException': () => throw TimeoutException('$person did not answer', const Duration(seconds: 3)),
  'own AsyncError': () => throw AsyncError(FormatException(person), StackTrace.empty),
  'own class': () => throw QuillfeatherException(),
  'own class without words': () => throw _Bare(),
  'own text': () => throw 'No customer $person', // ignore: only_throw_errors
  'own map': () => throw {'name': person}, // ignore: only_throw_errors
  'assert': () {
    assert(hide(person).isEmpty, 'No customer $person');
    return null;
  },
  'assert without words': () {
    assert(hide(person).isEmpty);
    return null;
  },
  // Of futures and streams.
  'timeout': () => Completer<void>().future.timeout(const Duration(milliseconds: 1)),
  'timeout of a stream': () => StreamController<int>().stream.timeout(const Duration(milliseconds: 1)).first,
  'completer twice': () => Completer<String>()..complete(person)..complete(person),
  'completer, null': () => hide<Completer<Object?>>(Completer<String>()).complete(null),
  'stream listened twice': () {
    final stream = StreamController<String>().stream;
    stream.listen((_) {}); // ignore: cancel_subscriptions
    return stream.listen((_) {});
  },
  'stream closed': () => (StreamController<String>()..close()).add(person),
  'broadcast closed': () => (StreamController<String>.broadcast()..close()).add(person),
  'stream busy': () => (StreamController<String>()..addStream(Stream.value(person))).add(person),
  'stream first': () => const Stream<String>.empty().first,
  'stream single': () => Stream.fromIterable([person, person]).single,
  'stream elementAt': () => Stream.fromIterable([person]).elementAt(5),
  'stream firstWhere': () => Stream.value(person).firstWhere((one) => one.isEmpty),
  'stream iterator': () {
    final iterator = StreamIterator(StreamController<String>().stream);
    unawaited(iterator.moveNext());
    return iterator.moveNext();
  },
  'future of null': () => Future<String>.value(),
  'future error': () => Future<void>.error(FormatException(person)),
  'future wait': () => [Future<void>.error(FormatException(person)), Future<void>.value()].wait,
  // Of Flutter's services and engine.
  'missing plugin': () => const MethodChannel('quillfeather/zoe').invokeMethod<void>('greet', person),
  'platform exception': () => _answered((codec) => codec.encodeErrorEnvelope(code: 'sign_in_failed', message: '$person was refused', details: {'name': person})),
  'platform exception, of a stranger code': () => _answered((codec) => codec.encodeErrorEnvelope(code: person, message: personsPath)),
  'platform exception, without words': () => _answered((codec) => codec.encodeErrorEnvelope(code: 'UNAVAILABLE')),
  'platform exception, of lines': () => _answered((codec) => codec.encodeErrorEnvelope(code: 'channel-error', message: 'one, two\n$person, x)')),
  'platform exception, native stack': () => throw PlatformException(code: 'error', message: 'java.lang.IllegalStateException: $person', details: personsPath, stacktrace: 'at $person'),
  'platform answer of another kind': () => _answered((codec) => codec.encodeSuccessEnvelope(person), asInt: true),
  'platform answer broken': () => _answered((_) => ByteData(1)..setInt8(0, 7)),
  'platform argument': () => const MethodChannel('quillfeather/zoe').invokeMethod<void>('greet', _customer),
  'missing plugin of events': () => const EventChannel('quillfeather/zoe').receiveBroadcastStream(person).first,
  'optional channel': () => const JSONMethodCodec().decodeEnvelope(ByteData.sublistView(utf8.encode('["a"]'))),
  'json envelope': () => const JSONMethodCodec().decodeEnvelope(ByteData.sublistView(utf8.encode('["denied","$person",null]'))),
  'json method': () => const JSONMethodCodec().decodeMethodCall(ByteData.sublistView(utf8.encode('["$person"]'))),
  'asset': () => rootBundle.load('assets/$person.png'),
  'asset, text': () => rootBundle.loadString('assets/$person.txt'),
  'picture': () => ui.instantiateImageCodec(Uint8List.fromList(utf8.encode(person))),
  'picture, by the framework': () => decodeImageFromList(Uint8List.fromList(utf8.encode(person))),
  'picture of size nothing': () => (ui.PictureRecorder()..also(Canvas.new)).endRecording().toImage(hide(0), hide(0)),
  'font': () => (FontLoader(person)..addFont(Future.error(StateError(person)))).load(),
  // Of the framework, without a tree.
  'flutter error': () => throw FlutterError('$person has no address\n$personsPath'),
  'flutter error, of parts': () => throw FlutterError.fromParts([ErrorSummary('No address for $person'), ErrorDescription(personsPath)]),
  'text selection': () => (TextEditingController(text: person)).selection = const TextSelection.collapsed(offset: 99),
  'text value': () => TextEditingValue.fromJSON(const {'text': person, 'selectionBase': 99, 'selectionExtent': 99}),
  'scroll controller': () => ScrollController().jumpTo(hide(5)),
  'scroll controller, position': () => ScrollController().position,
  'page controller': () => PageController().page,
  'tab controller': () => TabController(length: hide(-1), vsync: const TestTicker()),
  'animation disposed': () => (AnimationController(vsync: const TestTicker(), duration: const Duration(seconds: 1))..dispose()).forward(),
  'animation without duration': () => AnimationController(vsync: const TestTicker()).forward(),
  'notifier disposed': () => (ValueNotifier(person)..dispose()).addListener(() {}),
  'notifier disposed twice': () => ValueNotifier(person)..dispose()..dispose(),
  'text controller disposed': () => (TextEditingController(text: person)..dispose()).text = 'Zoe',
  'focus node disposed': () => (FocusNode(debugLabel: person)..dispose()).addListener(() {}),
  'global key': () => GlobalKey<NavigatorState>(debugLabel: person).currentState!.pushNamed(person),
  'color': () => Color(int.parse(hide(person), radix: 16)),
  'duration of nothing': () => Tween<double>().transform(0.5),
  'tween, of texts': () => Tween<dynamic>(begin: person, end: person).transform(0.5),
  'interval': () => const Interval(0.5, 0.1).transform(0.3),
  'image without network': () => _pictureError(const NetworkImage('http://127.0.0.1:9/quillfeather.png')),
  'image that is none': () => _pictureError(MemoryImage(Uint8List.fromList(utf8.encode(person)))),
  'image of an asset': () => _pictureError(const AssetImage('assets/$person.png')),
  'restoration': () => RestorableInt(1).value,
  ...other.provocations,
};

/// Those that need a tree: each is drawn alone, and what the framework or a tap tells of it is taken.
final Map<String, Widget Function()> trees = {
  'setState after dispose': () => const _Gone(),
  'no Material': () => TextField(controller: TextEditingController(text: person)),
  'no Directionality': () => const _Bared(Text(person)),
  'no MediaQuery': () => _Bared(Builder(builder: (context) => Text('${MediaQuery.of(context).size}'))),
  'no Scaffold': () => _Built((context) => Scaffold.of(context)),
  'no ScaffoldMessenger': () => _Bared(_Built((context) => ScaffoldMessenger.of(context))),
  'no Navigator': () => _Bared(_Built((context) => Navigator.of(context))),
  'no Overlay': () => _Bared(_Built((context) => Overlay.of(context))),
  'no route': () => _Built((context) => unawaited(Navigator.of(context).pushNamed('/$person')), after: true),
  'no Form': () => _Built((context) => Form.of(context)),
  'no Tab controller': () => _Built((context) => DefaultTabController.of(context)),
  'no localizations': () => _Bared(_Built((context) => MaterialLocalizations.of(context))),
  'no focus scope': () => _Bared(_Built((context) => Focus.of(context))),
  'inherited in initState': () => const _Early(),
  'setState in build': () => const _Eager(),
  'setState with a future': () => const _Slow(),
  'context of a widget that is gone': () => const _Kept(),
  'list in a column': () => Column(children: [ListView(children: const [Text(person)])]),
  'row too wide': () => const Row(children: [SizedBox(width: 9999, child: Text(person))]),
  'expanded elsewhere': () => const Stack(children: [Expanded(child: Text(person))]),
  'same key twice': () => const Column(children: [Text(person, key: ValueKey(person)), Text('b', key: ValueKey(person))]),
  'same global key twice': () => Column(children: [Text(person, key: _shared), Text('b', key: _shared)]),
  'no size': () => const CustomScrollView(slivers: [Text(person)]),
  'size infinite': () => const UnconstrainedBox(child: SizedBox(width: double.infinity, height: 5, child: ColoredBox(color: Color(0xFF000000)))),
  'build that throws': () => Builder(builder: (_) => throw StateError('No address for $person')),
  'build that casts': () => Builder(builder: (_) => Text(_null as String)),
  'build that checks': () => Builder(builder: (_) => Text(hide<String?>(null)!)),
  'layout that throws': () => LayoutBuilder(builder: (_, _) => throw FormatException('No address', person)),
  'paint that throws': () => const CustomPaint(painter: _Painter(), size: Size(10, 10)),
  'paint in excess': () => const CustomPaint(painter: _Restorer(), size: Size(10, 10)),
  'dropdown': () => Material(child: DropdownButton<String>(value: person, items: const [DropdownMenuItem(value: 'a', child: Text('a')), DropdownMenuItem(value: 'a', child: Text('a'))], onChanged: (_) {})),
  'hero twice': () => const Column(children: [Hero(tag: person, child: Text('a')), Hero(tag: person, child: Text('b'))]),
  'image': () => Image.network('http://127.0.0.1:9/quillfeather.png'),
  'image of an asset': () => Image.asset('assets/$person.png'),
  'ticker twice': () => const _Twice(),
  'future builder': () => FutureBuilder(future: Future<String>.error(FormatException(person)), builder: (_, one) => Text(one.requireData)),
  'stream builder': () => StreamBuilder(stream: const Stream<String>.empty(), builder: (_, one) => Text(one.requireData)),
  'intrinsic': () => IntrinsicHeight(child: ListView(children: const [Text(person)])),
  'table': () => Table(children: const [TableRow(children: [Text(person)]), TableRow(children: [Text(person), Text('b')])]),
  'text span': () => const Text.rich(TextSpan(text: person, children: [WidgetSpan(child: Expanded(child: Text(person)))])),
};

final _shared = GlobalKey(debugLabel: person);

Future<Object?> _answered(ByteData Function(MethodCodec codec) answer, {bool asInt = false}) {
  const codec = StandardMethodCodec();
  final channel = MethodChannel('quillfeather/zoe', codec, _Messenger(answer(codec)));
  return asInt ? channel.invokeMethod<int>('greet', person) : channel.invokeMethod<Object?>('greet', person);
}

Future<Object?> _pictureError(ImageProvider picture) {
  final done = Completer<Object?>();
  picture.resolve(ImageConfiguration.empty).addListener(ImageStreamListener((_, _) => done.complete(), onError: (error, _) => done.completeError(error)));
  return done.future;
}

extension<T extends Object> on T {
  void also(void Function(T) then) => then(this);
}

class _Bare implements Exception {}

class _Messenger implements BinaryMessenger {
  _Messenger(this.answer);
  final ByteData answer;
  @override
  Future<ByteData?> send(String channel, ByteData? message) async => answer;
  @override
  void setMessageHandler(String channel, MessageHandler? handler) {}
  @override
  Future<void> handlePlatformMessage(String channel, ByteData? data, ui.PlatformMessageResponseCallback? callback) async {}
}

class TestTicker implements TickerProvider {
  const TestTicker();
  @override
  Ticker createTicker(TickerCallback onTick) => Ticker(onTick);
}

/// Without what an application puts around its widgets.
class _Bared extends StatelessWidget {
  const _Bared(this.child);
  final Widget child;
  @override
  Widget build(BuildContext context) => child;
}

/// Told apart by [bareTree]: drawn without an application around it.
bool isBare(Widget tree) => tree is _Bared;

class _Built extends StatelessWidget {
  const _Built(this.work, {this.after = false});
  final void Function(BuildContext) work;
  final bool after;
  @override
  Widget build(BuildContext context) {
    if (after) {
      Timer.run(() => work(context));
    } else {
      work(context);
    }
    return const SizedBox();
  }
}

class _Gone extends StatefulWidget {
  const _Gone();
  @override
  State<_Gone> createState() => _GoneState();
}

class _GoneState extends State<_Gone> {
  String name = person;
  @override
  void dispose() {
    super.dispose();
    Timer.run(() => setState(() => name = ''));
  }
  @override
  Widget build(BuildContext context) => Text(name);
}

class _Kept extends StatefulWidget {
  const _Kept();
  @override
  State<_Kept> createState() => _KeptState();
}

class _KeptState extends State<_Kept> {
  @override
  void dispose() {
    super.dispose();
    Timer.run(() => Navigator.of(context));
  }
  @override
  Widget build(BuildContext context) => const Text(person);
}

class _Early extends StatefulWidget {
  const _Early();
  @override
  State<_Early> createState() => _EarlyState();
}

class _EarlyState extends State<_Early> {
  @override
  void initState() {
    super.initState();
    Theme.of(context);
  }
  @override
  Widget build(BuildContext context) => const Text(person);
}

class _Eager extends StatelessWidget {
  const _Eager();
  @override
  Widget build(BuildContext context) => StatefulBuilder(builder: (_, set) => Builder(builder: (_) {
    // A release would draw it for ever.
    if (_eager++ < 3) set(() {});
    return const Text(person);
  }));
}

int _eager = 0;

class _Slow extends StatelessWidget {
  const _Slow();
  @override
  Widget build(BuildContext context) => StatefulBuilder(builder: (_, set) {
    Timer.run(() => set(() async => person));
    return const Text(person);
  });
}

class _Twice extends StatefulWidget {
  const _Twice();
  @override
  State<_Twice> createState() => _TwiceState();
}

class _TwiceState extends State<_Twice> with SingleTickerProviderStateMixin {
  @override
  void initState() {
    super.initState();
    AnimationController(vsync: this, debugLabel: person);
    AnimationController(vsync: this, debugLabel: person).forward();
  }
  @override
  Widget build(BuildContext context) => const Text(person);
}

class _Painter extends CustomPainter {
  const _Painter();
  @override
  void paint(Canvas canvas, Size size) => throw RangeError('No colour for $person');
  @override
  bool shouldRepaint(_Painter old) => true;
}

class _Restorer extends CustomPainter {
  const _Restorer();
  @override
  void paint(Canvas canvas, Size size) => canvas.save();
  @override
  bool shouldRepaint(_Restorer old) => true;
}
