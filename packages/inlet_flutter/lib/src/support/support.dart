import '../core/module.dart';

/// The options of `Inlet.support`.
final class SupportOptions extends ModuleOptions {
  /// Targets the support database with the ID [databaseId], which begins with `sup_`.
  const SupportOptions({required super.databaseId});
}

/// What people write to the team, and its answers. See `Inlet.support`.
abstract final class InletSupport {}

/// The module behind [InletSupport].
final class SupportModule extends InletModule<SupportOptions> implements InletSupport {
  /// By `Inlet` alone.
  SupportModule(super.core) : super(name: 'support', prefix: 'sup_');
}
