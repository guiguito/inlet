import '../core/module.dart';

/// The options of `Inlet.feedback`.
final class FeedbackOptions extends ModuleOptions {
  /// Targets the feedback database with the ID [databaseId], which begins with `fdb_`.
  const FeedbackOptions({required super.databaseId});
}

/// What people answer to a form of the team. See `Inlet.feedback`.
abstract final class InletFeedback {}

/// The module behind [InletFeedback].
final class FeedbackModule extends InletModule<FeedbackOptions> implements InletFeedback {
  /// By `Inlet` alone.
  FeedbackModule(super.core) : super(name: 'feedback', prefix: 'fdb_');
}
