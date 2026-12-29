import '../core/module.dart';

/// The options of `Inlet.config`.
final class ConfigOptions extends ModuleOptions {
  /// Targets the config database with the ID [databaseId], which begins with `cfg_`.
  const ConfigOptions({required super.databaseId});
}

/// Values that the team changes without a release. See `Inlet.config`.
abstract final class InletConfig {}

/// The module behind [InletConfig].
final class ConfigModule extends InletModule<ConfigOptions> implements InletConfig {
  /// By `Inlet` alone.
  ConfigModule(super.core) : super(name: 'config', prefix: 'cfg_');
}
