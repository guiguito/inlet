import '../core/module.dart';

/// The options of `Inlet.analytics`.
final class AnalyticsOptions extends ModuleOptions {
  /// Targets the analytics database with the ID [databaseId], which begins with `adb_`.
  const AnalyticsOptions({required super.databaseId});
}

/// How the application is used. See `Inlet.analytics`.
abstract final class InletAnalytics {}

/// The module behind [InletAnalytics].
final class AnalyticsModule extends InletModule<AnalyticsOptions> implements InletAnalytics {
  /// By `Inlet` alone.
  AnalyticsModule(super.core) : super(name: 'analytics', prefix: 'adb_');
}
