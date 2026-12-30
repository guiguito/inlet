/// What an application gives and hears that belongs to no module.
library;

/// The version of the application, which every module reports.
final class InletRelease {
  /// The [version], as `2.4.0`, with a [build] when one version has several, and the [id] of the application, as `com.example.shop`.
  const InletRelease(this.version, {this.build, this.id});

  /// What people know the version by.
  final String version;

  /// The build, when one version has several.
  final String? build;

  /// The identifier of the application.
  final String? id;

  @override
  String toString() => 'InletRelease($version${build == null ? '' : '+$build'})';
}

/// What the SDK says of its own work.
final class InletMessage {
  /// A [text], and what caused it.
  const InletMessage(this.text, {this.error});

  /// A sentence for a developer. It never holds a proof of Customer Support, nor what a person wrote.
  final String text;

  /// What a hook of the application threw, or null. It may quote anything.
  final Object? error;

  @override
  String toString() => 'Inlet: $text';
}
