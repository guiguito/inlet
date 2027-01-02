# Inlet — Product Requirements

Inlet's requirements are a Foundations page and one page per capability. The Notion pages are
the working documents; these files are their mirrors, kept so the requirements travel with the
code. If the two disagree, Notion is newer, but for what [GAPS.md](GAPS.md#documents) lists: there the mirror is.
Which release is built, and what comes next, is in [ROADMAP.md](ROADMAP.md).

| Page | Covers |
| --- | --- |
| [Foundations](prd/foundations.md) ([Notion](https://app.notion.com/p/3ddd33dfffca813c87daf018eec9aeb4)) | Accounts, roles, projects, typed databases, API keys, notifications, export, deletion, deployment, brand, SDK and MCP conventions (`FR-xxx` platform rows, `FD-xxx`) |
| [Feedback Collection](prd/feedback-collection.md) ([Notion](https://app.notion.com/p/3ddd33dfffca81c98977df8dac6975b0)) | Forms, intents, submissions, screenshots, hosted forms, reviewing responses (`FR-xxx`) |
| [Crash Reports](prd/crash-reports.md) ([Notion](https://app.notion.com/p/3ddd33dfffca81129df2c8a1e4af25cb)) | Crash databases, ingest, grouping, regressions, MCP, `inlet-sdk/crash` (`CR-xxx`) |
| [UX Analytics](prd/ux-analytics.md) ([Notion](https://app.notion.com/p/3ddd33dfffca813bb4ffc83baa908d65)) | Analytics databases, event ingest, Overview, trends, funnels, cohorts, profiles, data health, MCP, `inlet-sdk/analytics` and the shared SDK identity (`AN-xxx`); events stored in ClickHouse, an optional bundled service |
| [Remote Config](prd/remote-config.md) ([Notion](https://app.notion.com/p/3e7d33dfffca8163b374d2ee2bf50dd7)) | Config databases, parameters and conditions, targeting, draft, publish and rollback, the fetch route, splits, MCP, `inlet-sdk/config` (`RC-xxx`) |
| [Email](prd/email.md) ([Notion](https://app.notion.com/p/43fd33dfffca814b8f91fd0552c28418)) | Email databases, contacts, lists and consent, suppressions, segments, transactional messages, the message log, reports, keys and MCP (`EM-001` to `EM-199`). Release 10 shipped, Release 11 built, Release 12 specified |
| [Email Delivery and Providers](prd/email-delivery.md) ([Notion](https://app.notion.com/p/43fd33dfffca81a6becec2a26e5c83c0)) | The provider adapter, Amazon SES and Resend, the queue, events, domains, tracking, reputation (`EM-200` to `EM-299`) |
| [Email Content and Newsletters](prd/email-newsletters.md) ([Notion](https://app.notion.com/p/43fd33dfffca8148831ed8bbab0c9fc4)) | Blocks, merge tags, conditions, templates, languages, newsletters, issues and their public pages (`EM-400` to `EM-499`) |
| [Email Campaigns and Flows](prd/email-campaigns.md) ([Notion](https://app.notion.com/p/43fd33dfffca814c904dcaed8e7f5f55)) | Campaigns in waves, tests, goals, holdouts, flows, and signals from crashes and feedback (`EM-600` to `EM-699`) |
| [Customer Support](prd/customer-support.md) ([Notion](https://app.notion.com/p/440d33dfffca81c289dcf00d6167e9a8)) | Support databases, conversations from the application and by email, the inbox, context, replies, figures, MCP, `inlet-sdk/support` and user tokens (`SU-xxx`). Release 13: the application channel, the inbox, context and links to crashes built; email, figures, ratings and webhooks specified |
| [In-App Messages](prd/in-app-messages.md) ([Notion](https://app.notion.com/p/440d33dfffca81eab829e06f25b1900b)) | In-app databases, prompts and the feed, audiences, triggers, pacing, question prompts, holdouts, MCP and `inlet-sdk/inapp` (`IM-xxx`). Release 14, specified |
| [Experiments](prd/experiments.md) ([Notion](https://app.notion.com/p/440d33dfffca8156b3ecf1bf64fe629b)) | Experiments that measure the splits of Remote Config with the events of UX Analytics: enrolment, metrics, planning, verdicts, decisions, MCP (`EX-xxx`). Release 15, built, not released yet |
| [Godot SDK](prd/godot-sdk.md) ([Notion](https://app.notion.com/p/444d33dfffca812e8ea7d3ef65f16e53)) | `inlet-godot`, the addon that gives a Godot project the client modules of `inlet-sdk`: crash, analytics, config, feedback and support, and what differs and why (`GD-xxx`). Release 16, built, not published |
| [Flutter SDK](prd/flutter-sdk.md) ([Notion](https://app.notion.com/p/445d33dfffca8139a4cbff451c594138)) | `inlet_flutter`, the package that gives a Flutter application the client modules of `inlet-sdk`, on its six platforms and without native code of its own, and what differs and why (`FL-xxx`). Release 17, built, not published |

Foundations and Feedback Collection share one section numbering, so that `FR-xxx` citations in
the source, the tests and [DECISIONS.md](DECISIONS.md) resolve. A gap in the numbering means
that section lives on the other page.
