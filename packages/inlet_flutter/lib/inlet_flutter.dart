/// Crash reports, UX analytics, remote config, feedback and customer support for Flutter, sent to your own Inlet server.
library;

export 'src/analytics/analytics.dart' show AnalyticsDrop, AnalyticsDropReason, AnalyticsOptions, InletAnalytics, StandardEvents;
export 'src/config/config.dart'
    show ConfigActivation, ConfigDetails, ConfigError, ConfigErrorReason, ConfigOptions, ConfigSource, ConfigUpdate, InletConfig;
export 'src/core/public.dart' show InletMessage, InletRelease;
export 'src/crash/crash.dart' show CrashOptions, DedupeOptions, DropReason, DroppedReport, InletCrash, SentReport;
export 'src/crash/redaction.dart' show RedactionPolicy, defaultRedaction, keepMessages, redactExcept, redactPatterns;
export 'src/feedback/feedback.dart'
    show
        FeedbackAttachment,
        FeedbackDetail,
        FeedbackElement,
        FeedbackError,
        FeedbackOption,
        FeedbackOptions,
        FeedbackPage,
        FeedbackResult,
        FeedbackSession,
        FeedbackSnapshot,
        FeedbackStatus,
        InletFeedback,
        PublishedForm,
        ScreenshotState,
        ScreenshotUpload,
        SubmitResult,
        SubmitStatus;
export 'src/inlet.dart' show Inlet;
export 'src/support/reply_span.dart' show replySpan;
export 'src/support/support.dart'
    show
        ClientAttachment,
        ClientConversation,
        ClientRating,
        ClientState,
        Conversation,
        ConversationSnapshot,
        Entry,
        EntryStatus,
        InletSupport,
        PendingEntry,
        RatingAnswer,
        SentEntry,
        SupportBeforeSend,
        SupportError,
        SupportErrorReason,
        SupportFile,
        SupportImage,
        SupportImageState,
        SupportOptions,
        SupportResult,
        SupportSnapshot,
        SupportStatus;
