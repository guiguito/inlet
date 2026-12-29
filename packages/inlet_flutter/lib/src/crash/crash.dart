import '../core/module.dart';

/// The options of `Inlet.crash`.
final class CrashOptions extends ModuleOptions {
  /// Targets the crash database with the ID [databaseId], which begins with `cdb_`.
  const CrashOptions({required super.databaseId});
}

/// What goes wrong in the application. See `Inlet.crash`.
abstract final class InletCrash {}

/// The module behind [InletCrash].
final class CrashModule extends InletModule<CrashOptions> implements InletCrash {
  /// By `Inlet` alone.
  CrashModule(super.core) : super(name: 'crash', prefix: 'cdb_');
}
