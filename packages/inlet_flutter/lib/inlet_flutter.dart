/// Crash reports, UX analytics, remote config, feedback and customer support for Flutter, sent to your own Inlet server.
library;

export 'src/analytics/analytics.dart' show AnalyticsDrop, AnalyticsDropReason, AnalyticsOptions, InletAnalytics, StandardEvents;
export 'src/config/config.dart'
    show ConfigActivation, ConfigDetails, ConfigError, ConfigErrorReason, ConfigOptions, ConfigSource, ConfigUpdate, InletConfig;
export 'src/core/public.dart' show InletMessage, InletRelease;
export 'src/crash/crash.dart' show CrashOptions, InletCrash;
export 'src/feedback/feedback.dart' show FeedbackOptions, InletFeedback;
export 'src/inlet.dart' show Inlet;
export 'src/support/support.dart' show InletSupport, SupportOptions;
