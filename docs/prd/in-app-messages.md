# Inlet — In-App Messages PRD

## Document Status
**Status:** Specified, not built. Release 14 (section 15).
**Product:** Inlet — In-App Messages capability
**Language:** English
**Foundations:** Accounts, roles, keys, notification plumbing, export, deletion, deployment, brand, SDK packaging, the shared SDK identity (FD-016), the project's erasure (FD-033) and MCP conventions are on the Foundations PRD and are not repeated here.
**Sources:** the product owner's request of December 24, 2026 (section 14), the competitor research in Appendix A, and the Inlet codebase and PRDs, Remote Config first, whose targeting and fetch path this capability reuses.
**Notion page:** https://app.notion.com/p/440d33dfffca81eab829e06f25b1900b
**Repository mirror:** `docs/prd/in-app-messages.md`
**Last revised:** December 24, 2026

> **Positioning in one line.** Say the right thing inside the application, once, to the people it concerns. Inlet decides who sees an announcement, a question or an incident notice, and when; your application draws it. It is not Braze or Intercom: no push, no journeys, no editor that paints over your interface, and no record of who saw what unless your users agreed to analytics.

## 1. Summary
In-App Messages is Inlet's seventh capability. A team creates an **in-app database** in a project and writes **messages** in it. A message has content in one or more languages, an audience, a moment, a frequency, and a start and an end. It is a **prompt**, which appears once at the right moment, or a **feed item**, which waits in a "What's new" list the person opens.

An application embeds `inlet-sdk/inapp` and draws what the module hands it, with its own components. The server decides who a message is for, with the attributes and operators of Remote Config, and with what Inlet knows: the people a crash hit, those who sent feedback, those who did or did not use a feature. The device decides when, because only it knows that the person just finished an export.

The server stores no list of who saw a message. It counts showings, dismissals and actions without identity, and keeps frequency on the device. Where the application also runs the analytics module with its user's consent, the same moments become events there, so that a message can be judged by what people did next, against a group that did not see it.

## 2. Problem
A team that has something to say has three bad ways to say it. Email reaches the people who gave an address and read it, days later, away from the product. A release takes days, and hard-codes the announcement. A remote-config parameter with a JSON banner works once: then somebody writes the "seen it" logic, the end date, the language fallback, the priority between two banners and the count, and writes them again in each application.

The tools that do this are SaaS, priced by monthly active user, and most draw their own interface over the application. Those with a mode without interface keep it to one platform. None knows that this person's crash was fixed in the version they just installed.

Inlet already evaluates targeting on the server for every installation, collects feedback through a form the application draws, and knows who hit which crash. What is missing is the message.

## 3. Goals and Non-Goals
### 3.1 Goals
- Let a team publish a message to the installations or users it chooses, without a release, and stop it within the refresh interval.
- Reach people who never gave an address.
- Show at most one prompt at a time and few of them, whatever the number of messages and of people writing them.
- Target by what Inlet already knows — context, crashes, feedback, usage — and never by a profile built for the purpose.
- Ask a question at the right moment through the forms of Feedback Collection, and store the answer there.
- Judge a message by a goal and a holdout, not by its showings.
- Let the application draw everything, in any framework, on every runtime of the SDK.
- Cost the server no more than a config fetch does.
- Make every reading and state-changing feature available through MCP, with publication in human hands unless an Admin decides otherwise.

### 3.2 Non-Goals
- Push notifications, SMS, and email, which is Email's.
- Rendered components, themes and an HTML editor (Foundations FD-010). The documentation holds examples to copy.
- Product tours, tooltips anchored to an element, and checklists.
- Journeys. A message has one moment; a sequence of messages is a flow of Email, or several messages with audiences.
- One-to-one messages: that is a conversation (Customer Support SU-073).
- Frequency and read state shared between the devices of one person. A list of who saw what would have to be kept on the server; recorded in section 14.
- Tests of two versions of a message. Release 15 gives results to any experiment, and section 14 says how a message joins.
- An audience by the age of the installation, which the server does not know without analytics: an application can send it as an attribute, and the documentation shows how.
- Personal data in content. A message is readable by anyone who holds the publishable key (IM-026).
- A public changelog page. Recorded in section 14.
- Translation. The team, or its agent, writes each language.

## 4. Concepts
- **In-App Database:** A database of type `inapp` inside a project (Foundations FD-001), with an ID prefixed `iam_`. Holds the messages, images and pacing settings of one product, which may ship several apps.
- **Message:** Something the team wants to say in the application, with an ID prefixed `iap_`: content, audience, moment, frequency, schedule.
- **Prompt:** A message that appears by itself when its moment comes, one at a time. **Feed Item:** a message listed in the feed until it ends.
- **Style:** What the application should make of a prompt: `banner`, `modal`, `fullscreen`, or a name the team and the application agree on. A hint, not a rendering.
- **Edition:** The content of a message in one language.
- **Action:** What a button of a message does: open a link, open a form, open support, do something the application names, or dismiss.
- **Audience:** Who a message is for: rules on the context, evaluated by the server.
- **Signal Rule:** A rule of the audience that reads another capability of the project.
- **Trigger:** The moment a prompt waits for: the launch, its own arrival in a running application, or a named event.
- **Frequency:** How often one prompt may appear to one person on one device.
- **Pacing:** The database's rule for all prompts together.
- **Holdout:** A share of the audience to whom the message is not shown, for comparison. A prompt is **withheld** from a person when it would have appeared and the holdout kept it back.
- **On Hold:** Said of a message sent to nobody because its audience, its form or its reason cannot be trusted for now (IM-024).
- **Goal:** The product event a message hopes for, within a window.
- **Test Device:** An installation, user or test ID that receives drafts.
- **Key Publishing:** The switch that lets a secret key publish.

## 5. Primary User Journeys
### 5.1 Integrate
1. A Creator creates an in-app database. Integrate shows a snippet per runtime.
2. The developer initialises the module and draws two components: one for the current prompt, one for the feed. Each reads a snapshot and calls `shown`, `act` and `dismiss`.
3. They start the application in debug, paste the test ID it prints into Test devices, press Send a sample, and see one in each style within a minute, since debug refreshes on demand.

### 5.2 Announce a Feature
1. A Creator writes "Offline mode is here" as a feed item and as a banner that appears at launch, for the versions from 1.6.0, in English and French.
2. They send it to their own phone first, correct a line break, and publish it for thirty days.
3. The page shows 8,410 showings, 1,204 presses on "Try it" and, against the tenth of people held out, 6 points more people who turned the feature on within a week.

### 5.3 Tell People Their Crash Is Fixed
1. A crash group is resolved in 1.5.1. On its page the Creator presses Tell them in the app.
2. A draft opens: the audience is "hit by this crash group" and "app version is 1.5.1 or later", so that nobody reads "fixed" on a version where it is not.
3. They write two sentences and publish. People who never gave an address see it on their first launch of the new version.

### 5.4 Ask at the Right Moment
1. A Creator chooses Ask a question, picks the form "Export feedback", and the trigger `export_completed`, after three seconds.
2. A person exports; the application shows "How did that go?" and, on Yes, draws the form with the feedback module.
3. The answer is a submission like any other, which says which message brought it. The person is not asked again for ninety days.

### 5.5 Warn During an Incident
1. Synchronisation is down. A Creator publishes a banner marked important, for everyone, until 18:00, that appears as soon as it arrives.
2. Running applications show it at their next refresh. At 16:20 the Creator ends it, and it leaves the screens where it stands at the next refresh.

### 5.6 The Agent Loop
1. A coding agent reads the release notes, writes the message in five languages, previews who would receive it, and sends it to the test devices.
2. It cannot publish: the database does not let keys do it. It answers with the link, and a person presses Publish.

## 6. Functional Requirements
### 6.1 In-App Databases
- **IM-001:** A Creator or Admin shall be able to create an in-app database in a project. It shall have a stable public ID prefixed `iam_`, a name, a default language, the pacing of IM-043, and the shared surface of Foundations FD-002.
- **IM-002:** An in-app database shall depend on no optional service. Without the event store, everything on this page works except what needs product events: that signal rule, goals, holdout comparisons, the estimate of IM-028 and the languages of IM-057. Each says so where it is offered.
- **IM-003:** The settings of an in-app database shall be: default language, refresh interval (60 minutes by default, 5 to 1,440, bounds the operator may change, Foundations FD-032), country derivation (on by default, as Remote Config RC-045), pacing, the link schemes its actions may use (IM-016), the linked analytics database (IM-062), and key publishing (IM-082). An Admin of the database or the project may change them; a Viewer may read them.
- **IM-004:** Deleting an in-app database shall permanently delete its messages, versions, counters, test devices, activity, memberships, invitations, notification settings and queued deliveries, and enqueue its images for purge. The impact shall be reported as messages, and those live now, and the warning shall say that the export holds neither the images, the memberships nor the notification settings. There is no retention setting (Foundations FD-004): messages, versions, counters, results and activity are few and name nobody, and are kept as long as the database. Applications receive `inapp_database_inaccessible` within ten seconds and stop showing anything of it.
- **IM-005:** An in-app database shall hold at most 1,000 messages, of which 50 live or scheduled and 10 of those with a signal rule, bounds the operator may change (Foundations FD-032). An action past one is refused with `inapp_limit_reached`, naming it.

### 6.2 Messages and Content
- **IM-010:** A message shall have an ID, a name for the team, a kind (`prompt` or `feed`), editions, up to two actions for a prompt and one for a feed item, optionally a question for a prompt (IM-051), an audience, a trigger and a frequency for a prompt, a priority, a start and an end, and optionally a holdout, a goal and **data**, a JSON object of at most 4 KiB that the application receives as it is. What is said both ways, a banner and an entry in the feed, is two messages; Duplicate as feed item makes the second.
- **IM-011:** An edition shall hold a title of at most 120 characters, a body of at most 2,000, the labels of the actions, at most 40 characters each, and optionally an image with its alternative text. The body is Markdown limited to paragraphs, bold, italic, lists and links; the application receives the source, a plain text, and a small tree of nodes, so that it needs no Markdown library and never renders HTML it was sent.
- **IM-012:** The edition of the message's default language, the database's when it was created, shall be required. The server shall choose, for a context, the edition of its locale, else of its language, else of the default. A message is never sent in a language nobody wrote.
- **IM-013:** An image shall be checked by content, re-encoded, bounded to 2,000 pixels and 1 MB, and served from a public address that names nothing but the image, with a long cache time, as the media of Email are (Email EM-430). It is deleted when no message or version uses it. A missing alternative text refuses publication, unless the image is marked decorative.
- **IM-014:** A prompt shall have a style: `banner`, `modal`, `fullscreen`, or a name matching `^[a-z][a-z0-9_-]{0,31}$`. The module passes it on; an application that does not know a style declares so at `init` (IM-092), and does not receive prompts of that style.
- **IM-015:** The actions shall be:

| Action | What the application does |
| --- | --- |
| `dismiss` | Closes the message |
| `link` | Opens an address, in a browser or in itself |
| `form` | Draws a published form of a feedback database of the project (IM-050) |
| `support` | Opens its own support screen (Customer Support) |
| `custom` | Whatever the application does for a name of at most 64 characters, such as `enable_offline` or `ask_for_review` |

A prompt without an action can be dismissed. Every prompt can be dismissed, whatever its actions; there is no message a person cannot close.
- **IM-016:** A link shall be `https:`, or one of at most ten schemes of the application the Admin listed. Every other scheme is refused when the message is saved, and again by the module before the application receives it. Links in a body follow the same rule.
- **IM-017:** New messages may start from a pattern: what is new, a question after an action, an incident, an update to install, a crash fixed, a request for a review. The last explains that the App Store asks applications to use its own review prompt and refuses others, so that its action is `custom`, for the application to call the system's.

### 6.3 Audience
- **IM-020:** The audience of a message shall be up to 10 rules, all of which must be true; without a rule it is everyone, and the editor says "Everyone who opens the app". The rules, attributes, operators, normalisation and treatment of a missing attribute are those of a match condition of Remote Config (RC-021, RC-023 to RC-026 and its section 9.2), with the same code, percentage included. There are no splits, and no Reshuffle: a message keeps its salt.
- **IM-021:** Signal rules shall be, each to include or to exclude:
	- *Crash:* was hit by a given crash group, or by any group of a crash database within a number of days of the reports kept.
	- *Feedback:* submitted to a given feedback database within a number of days.
	- *Product event:* performed an event of the linked analytics database at least a number of times within a number of days inside its storage window. It needs the event store.
- **IM-022:** A signal rule shall be resolved, a first time before publication, which is refused when the set passes its bound, to the set of user IDs and installation IDs it names, kept in memory as hashes, and computed again every ten minutes for crashes and feedback and every hour for product events, outside the path of a fetch. A context is in the set when its user ID or its installation ID is. A set may hold 200,000 IDs, and those of the deployment 1,000,000.
- **IM-023:** A context whose IDs are not in the set, or that has no ID, is not included by a rule that includes, and passes a rule that excludes. The editor shall say what that means: people whose usage is not measured count as people who did not perform the event, and a crash report carries an installation ID only where analytics is enabled (Crash Reports CR-118) and only as long as the report is kept, while a user ID stays with its group.
- **IM-024:** A signal rule that cannot be resolved shall never widen an audience. While the event store does not answer, the last set is used for 24 hours at most; after a restart, a message waits until its sets have been computed once, and is sent to nobody meanwhile. The message is put **on hold** when that takes more than 15 minutes, after those 24 hours, when a set passes its bound, and when the event, the crash group, the database or the link its rule reads is deleted, blocked or changed. On hold, it is sent to nobody and leaves each device at its next refresh, the page says why, and the team is told (IM-081). It goes on by itself when an outage ends, when a set is again within its bound, or when a person has put the form right (IM-051); for any other cause it is published again (IM-056).
- **IM-025:** Saving a signal rule shall require that its author can read the database it names; the deletion impact of that database, and the dialogs that delete or block an event name or delete a crash group, name the messages that read it (Foundations FD-008), as do those that delete a feedback database, unpublish its form or publish a version without the question, for the messages that open the form or ask the question. What a signal found is told only to a reader of its source: to anyone else, a preview, an estimate and a result say "a rule you cannot read".
- **IM-026:** The editor and Integrate shall say, where a rule names a user, an installation or a signal: "Targeting is not access control. Anyone with your publishable key can ask what a given user would see, and so whether that user is in the group a signal names." A message shall therefore say nothing that its reader alone should know, and content offers no merge tags. The same is true of a draft sent to a test device, for whoever knows its ID.
- **IM-027:** A Viewer or above shall be able to preview a context against a message's draft or its live version, and against all live messages: which are sent, in which language, and for the others the first rule that failed or that the unit is held out. It counts nowhere.
- **IM-028:** With a linked analytics database, the editor shall estimate how many installations active in the last 30 days match the rules it can judge — platform, versions, country, locale, percentages and signals —, naming those it cannot, such as custom attributes. It is an estimate, and written so: "About 8,000 of 21,000 active installations".

### 6.4 The Moment
- **IM-030:** A trigger shall be `launch`; `received`, as soon as an answer that carries the message arrives, or its start passes, while the application is in the foreground, which the incident pattern uses, and again at every later answer, "not modified" included, and return to the foreground while the message is in the answer, so that one that could not appear at first is not lost; or an event by name, in the pattern of an analytics event name (UX Analytics section 9.1), with at most one condition on one parameter, `is` a value. A prompt may have up to five triggers, any of which is enough, and a delay of 0 to 60 seconds after it.
- **IM-031:** Triggers shall be evaluated on the device, from two sources: `client.trigger(name, params)`, which the application calls, and the events it passes to `track` and `screen` of the analytics module of the same application, whether or not analytics is enabled, since nothing leaves the device for it. The standard events that module emits by itself are heard only while it is enabled, and the events of IM-061 never are. An event's name and parameters are never sent by this module.
- **IM-032:** Launch shall mean what Remote Config RC-114 means by it: a process start, a page load, or on React Native a return after 30 minutes in the background. This module has a session of its own, which ends after 30 minutes without activity or after 24 hours, on every runtime; activity is a trigger, a call to the client, or the application coming to the foreground. In a browser its tabs share it through storage, and a launch is its beginning, so that a page load is not one; elsewhere a launch begins a session, and a new session is not a launch. The launch trigger waits for the answer to the launch's fetch, and to that of a change of user made meanwhile, 3 seconds at most, and then uses the cached answer when it is still valid (IM-095); without a valid one it waits for the fetch, however long. A sign-in later in the session is not a launch.

### 6.5 Frequency and Pacing
- **IM-040:** The frequency of a prompt shall be: once, the default; until the person acts or dismisses it; or again after a number of days (1 to 365), at most a number of times (1 to 50). A press on an action other than `dismiss` always ends it for that person on that device, unless the message says otherwise.
- **IM-041:** Frequency shall be kept on the device, per message and per user ID, or none, stored as a hash. A new version of a message does not start it again, unless its publisher says "Show it again to people who have seen it".
- **IM-042:** The same person on two devices may see a prompt twice, and see again on a device whose storage was cleared what they saw before. The editor and the documentation say so.
- **IM-043:** Pacing shall apply to all prompts of a database: at most one on screen at a time, always; at most a number per session, 1 by default, up to 10; and at least a number of hours between two, 24 by default, 0 to 720. A message marked **important** passes the last two, for an incident or a change of terms; the activity shows who marked it.
- **IM-044:** When several prompts are ready at once, the module shall take the important ones first, then the higher priority (0 to 100, 50 by default), then the one that ends soonest, then the lowest ID. The others wait for their next trigger, and are not queued behind the first.

### 6.6 Asking a Question
- **IM-050:** An action `form` shall name a feedback database of the project, whose published form the application draws with `inlet-sdk/feedback`. Publication is refused when the database has no published form, and the author must be able to read it. The module hands the application the database ID and a source, `inapp:` and the message ID, to give as the submission's source, which the submission shows as a link to the message (Feedback Collection FR-214).
- **IM-051:** A **question prompt** shall carry, beside its content, one question of the published form with a choice of a single option among at most eleven, which covers yes or no, a rating and a score from 0 to 10, so that the first press answers it. The module gives the question as the form defines it and opens a feedback session with that answer filled in; the application submits at once or shows the rest. Nothing is stored before it submits. When the published version no longer has the question, when nothing is published, or when the feedback database is deleted, a message with either kind of action is put on hold until the form is right again, a person having made it so (IM-082). Forms are not localized (Foundations section 4): a question is asked in the form's language, and the editor says so beside every other edition.
- **IM-052:** The feedback a prompt brought is read in the feedback database. The message's page shows how many submissions carry its source, and links to them.

### 6.7 Publishing
- **IM-055:** A message shall be `draft`, `scheduled`, `live`, `paused` or `ended`. Publishing sets it `live`, or `scheduled` when its start is later; its end sets it `ended`. A live or a scheduled message can be paused, resumed and ended (IM-082); a paused one whose end passes is ended. Resuming one on hold is refused with `inapp_state_conflict`: it is published again. An ended message may be published again with a new end. A message with no end is refused: the default is 30 days for a prompt and 180 for a feed item, and the longest is a year.
- **IM-056:** A message shall have an autosaved draft with a revision and immutable numbered versions. Publishing takes the revision it showed, is refused with `stale_draft_revision` when the draft has changed and with `inapp_message_invalid`, listing each problem with its path, when the message breaks a requirement of this page. Publishing the revision already live changes nothing, so that a repeated call is harmless, except for a message on hold: once its rules and its form are checked, it ends the hold and is recorded. Editing a live message makes changes beside the live version until they are published.
- **IM-057:** Before publication the interface shall show the message in each language and style, the audience in words with the estimate of IM-028, the moment, the frequency, the schedule in the reader's timezone and in UTC, the other prompts live or scheduled that share a trigger with it, and what is missing: an alternative text, and a language that a tenth of the active installations use, where analytics knows it.
- **IM-058:** A signed-in Creator or Admin shall be able to keep up to 50 test devices, by installation, user or test ID, each with a name, and they or a key to send them a draft. A test ignores audience, frequency, pacing, holdout and schedule, is marked as a test in the module's snapshot, waits up to 24 hours for the device's next fetch, appears as soon as it is received, is counted nowhere, and lasts an hour from then. With `debug`, the module gives an application that has no installation ID a **test ID**, kept on the device and sent for this alone, and fetches every 30 seconds in the foreground. **Send a sample** sends a message built into Inlet, in a chosen style, by the same way.
- **IM-059:** Messages shall be exported and imported as JSON in the format of section 9.1, images by ID and address, so that a team can move one from its staging project to production. An import makes a draft. Signal rules, forms, questions and goals, which name databases of the project, are left empty and listed as problems. An image is copied when it is this deployment's own and the importer may read its database; any other is left empty and listed too, because Inlet fetches no address a file gives (Foundations 12.1).

### 6.8 Results
- **IM-060:** The module shall report five moments of a message: `due`, when a prompt is given to the application to draw; `withheld`, when it would have been and the holdout kept it back; `shown`; `dismissed`; and `acted`, with the position of the action. A feed item is `shown` when the person opens it, and is never `due`. The server shall add them to counters per message, version, day, language and platform, in memory, written at least every ten seconds, and keep no identity, no address and no row per report. A report repeated within an hour is counted once, as far as the last 200,000 report IDs, kept in memory, can tell. A person can be counted more than once, and the page says "showings", never "people".
- **IM-061:** Where an analytics client of the same application is enabled, the module shall also track these moments there, as `inapp_due`, `inapp_withheld`, `inapp_shown`, `inapp_dismissed` and `inapp_acted`, of category `inapp`, with the params `message`, `version`, `kind`, `action`, and `first`, true for the first moment of that message on that device. They are ordinary events of that installation, under its consent, its limits and its retention (UX Analytics AN-129), so that a funnel can go from a message to a purchase and a profile shows what the person was told. An application may turn this off.
- **IM-062:** A message may have a goal: an event of the linked analytics database, with an optional value on one parameter, within one hour to 90 days. Linking takes an Admin of both databases, and results are shown to readers of both. The page shows how many installations reached the goal within its window after their first showing, among those whose window has closed, the number still open beside them, and out of those whose showing was measured by analytics, which it names: "of 3,120 installations whose usage is measured".
- **IM-063:** A prompt that is not important may hold out 1 to 50% of its audience, 10% when switched on, by Remote Config's bucket (its Appendix B.3) with a salt of the message, by installation. A held-out application receives the message's ID, version, moment, frequency, priority and dates, without its content, and treats it exactly as the others until the instant it would give it to the application (Appendix B.2). There it reports `withheld` instead, shows nothing, and spends the pacing as if it had been shown, so that the comparison is this message against nothing. A message is withheld once from a device, and then ended there.
- **IM-064:** The comparison shall take every installation whose `first` moment of the message is an `inapp_due` or an `inapp_withheld`, two moments the module records in the same way whether or not the application then calls `shown`, and follow each for the goal's window from it. Only those whose window has closed count. A device whose first moment came before analytics was enabled takes no part, since later ones would no longer be alike. It shows the two shares, the difference and its 95% interval, by the method of Experiments B.2 and B.3, which stays true however often the page is opened and however small the share held out, with "Not enough people to tell" when the interval includes zero, and counts only below its minimums (Experiments EX-055). Without a holdout the page says "after", never "because of".
- **IM-065:** The salt of a message never changes. Publishing another holdout begins a new comparison period, whose groups are the installations with a `first` moment after it; the result of the period before is kept with its dates, and the dialog says so. A goal that is changed is computed again over the events still stored.
- **IM-066:** Goals and comparisons shall be computed from the event store and kept by the day of the first moment, hourly until each day is final: when the goal's window and the lateness window of analytics (UX Analytics AN-160) have both passed since it ended. They go on after the message's end until its last day is final. When the link, the goal's event, `inapp_due` or `inapp_withheld` is removed or blocked, the last result stays, with its date and the reason. A final day is never computed again, so that a long message does not lose its first weeks to the storage window. Counters and results are kept as long as the message.
- **IM-067:** Reach shall show, per message and day, fetches in which it was sent, shown as "fewer than 10" and withheld under the rule of Remote Config RC-070, so that a message to one person does not chart that person's use. The same rule covers the counters of IM-060, the goals of IM-062 and the comparisons of IM-064, for every message, since any rule may describe one person, in the interface, the API, the tools and the export.

### 6.9 Fetch
- **IM-075:** `POST /v1/inapp-databases/{id}/fetch`, with a publishable or secret key of the project, shall answer with the messages for the context in the body: the context of Remote Config section 9.2, with the styles the application knows. For each message: ID, version, kind, style, edition chosen, actions, the question with its form version, data, triggers, delay, frequency, priority, whether important, start and end, and, for a held-out one, what IM-063 says. It never carries a rule, a name for the team, a holdout share, a goal or another language.
- **IM-076:** The answer shall carry the pacing, the refresh interval, the server's time, an ETag and the warnings of Remote Config RC-041, and be `{notModified: true, refreshIntervalSeconds, serverTime}` when the ETag matches. The time and the warnings are added to each answer, outside what is cached and what the ETag covers. Rules on the context shall be tolerant as RC-041 says.
- **IM-077:** The fetch shall follow the path of Remote Config: credentials, databases and live messages held in memory (RC-047), no database read or write, each message's part built and serialized once per version, language and form, full or withheld, kept in a bounded cache and joined into each answer, because twenty messages with percentages put a fleet into more outcomes than whole answers could be kept for, a publication, a pause or an end reflected within five seconds (RC-033), no address or context stored or logged (RC-044), and the limits of RC-046, counted apart. An answer shall not exceed 256 KiB; publication is refused when the live and scheduled messages could exceed it.
- **IM-078:** A message that starts within the refresh interval shall be sent ahead with its start, and one that ends carries its end, so that both happen on time on a device that is offline or between two fetches. The device's clock is corrected by the server's time in the answer.
- **IM-079:** `POST /v1/inapp-databases/{id}/reports` shall take up to 100 moments of IM-060, each with a random ID, a message, a version and a time, and neither an installation ID, a user ID nor a context beyond platform and language. A moment is dropped unless its message and version exist, its action is a position of that version, its language one of its editions, its platform one of Remote Config 9.2, and its time between 30 days ago and five minutes ahead, so that no caller can invent rows. Counters are added to the day a report arrives. The route answers `202` whatever was dropped, unless the key, the database or the body is wrong or a limit is passed. It is limited per credential to 9,000,000 moments an hour, for a fleet that receives one banner at once, and, behind a trusted proxy, per address to 600 requests a minute, and the page says that anyone who holds the publishable key can add to these counters, which is why goals do not read them.
- **IM-080:** Both routes shall answer cross-origin requests under Foundations FD-015, and `/v1/health` shall list `inapp`.

### 6.10 Notifications, Keys, MCP and Activity
- **IM-081:** Notification settings shall announce a publication, a pause, an end by hand, and a message put on hold or no longer on hold, each switchable. The message names the database, the message's name for the team, its actor, its audience in words without IDs, its dates, and links to it. It carries neither the content, a user ID nor a list. The kinds shall be `inapp_published`, `inapp_paused`, `inapp_ended` and `inapp_held`, with the activity as their source (Foundations FD-006).
- **IM-082:** With **key publishing** off, the default, a secret key, and therefore MCP, shall not publish or resume: refused with `key_publishing_disabled`, whose message links to the page where a person can do it. It may draft, preview, send to the test devices people registered, pause and end. It may neither register a test device, nor loosen the pacing; and when its act, such as publishing a form, is what would take a message off hold, the message waits for a person. With key publishing on, a key may publish a message on hold as a person does. A signed-in Admin alone can turn it on; a key can turn it off. With it on, a key repeats the message's name to publish. The reason is Email's (Email EM-150): words shown to everyone are not taken back.
- **IM-083:** Every reading and state-changing operation of this capability shall have an MCP tool (Foundations FD-021), listed in section 8.3, except those the matrix refuses to a key and the upload of an image (Foundations FD-024). A project without an in-app database is shown only `create_inapp_database` and `list_inapp_databases`, as Email EM-155 does.
- **IM-084:** Every change of state, publication, setting, test and test device shall be an activity, with its actor and time, kept for the life of the database and readable by a Viewer or above.

### 6.11 Export and Erasure
- **IM-085:** A Viewer or above shall be able to export the messages with all their versions, the activity, the counters and the results, as one JSON document, streamed. It leaves out the results for a person who cannot read the linked analytics database.
- **IM-086:** An in-app database holds the IDs a team wrote in rules and in its test devices, and, in memory, hashes of the IDs that signals name. The project's erasure (Foundations FD-033) shall remove the ID from rules and versions as Remote Config RC-100 does, never widening an audience, remove the test device, and compute the signal sets again at once. The submissions, crash reports and events that name the person are erased where they are.

### 6.12 From Other Capabilities
- **IM-088:** A crash group's page shall offer **Tell them in the app** to a Creator or Admin of an in-app database of the project: a draft whose audience is the people the group hit and, when it is resolved in a release, the versions from that release on (Crash Reports CR-123). A regression of the group puts on hold the messages written from it that are live, scheduled or paused, until a person publishes them again, because their versions may no longer be the right ones. When the release cannot be compared as a version (Remote Config B.2), the rule on versions is left empty and listed as a problem. No exception text is offered to the message.
- **IM-089:** An audience shall not read the segments of Email or the conversations of Customer Support: contacts are addresses, and what someone wrote to support is not a reason to show them something.

### 6.13 SDK — `inlet-sdk/inapp`
Whichever of this release and Release 16 is built second also adds the module to `inlet-godot`, as `Inlet.inapp`, with these requirements (Foundations FD-010, Godot SDK GD-105); the same holds for Release 17 and `inlet_flutter` (Flutter SDK FL-104).
**Surface**
- **IM-090:** The module shall expose `init`, which returns the application's in-app client, and `getClient`, and one entry per runtime: `inlet-sdk/inapp`, the core, in memory; `inlet-sdk/inapp/browser`; `inlet-sdk/inapp/node`, for a desktop or command-line application; `inlet-sdk/inapp/electron` with `installElectronMain`; `inlet-sdk/inapp/electron-renderer` with `createElectronRenderer`; and `inlet-sdk/inapp/react-native`. It draws nothing, and there is no React entry; the documentation shows a banner, a modal and a feed with React's `useSyncExternalStore` and with a second framework, focus handling and screen-reader roles included (Foundations FD-010).
- **IM-091:** The client shall offer `getSnapshot`, `subscribe`, `trigger`, `pause`, `resume`, `refresh`, `setUserId`, `setAttributes`, `getTestId`, `forget` and `close`. The snapshot holds `prompt`, the one to draw now or null, and `feed`, its items, newest start first, each with whether it was opened, and the number that were not. A prompt and a feed item each offer `shown`, `act(position)` and `dismiss`. For a feed item, `shown` means that the person opened it, and `dismiss` takes it out of the feed of that device.
- **IM-092:** `init` shall take the base URL, the publishable key, the in-app database ID and the app as its version, optional build and optional ID, and optionally `styles`, the names of the styles the application draws (`banner` and `modal` by default), `attributes`, `userId`, `locale`, `paused`, `analyticsEvents` (true by default, IM-061), `refreshIntervalMinutes`, a store or persistence directory, a `fetch` implementation, `timeoutMs`, `debug` and `onError`. It has no `beforeSend`, since it sends only what section 9.2 names (Foundations FD-014). It shall share the configuration shape and transport of the other modules (Foundations FD-011, FD-012), refuse a secret key, an empty app version and an ID not prefixed `iam_`.

**Showing**
- **IM-093:** When a trigger fires, the module shall choose under Appendix B.2 and put the prompt in the snapshot after its delay. It stays there until the application calls `dismiss` or `act`, the message ends, or the user changes. `shown` is what counts, spends the frequency and starts the pacing; a prompt the application never confirms counts as `due` only, spends nothing, and comes back at the next trigger. The documentation says to call it when the message is visible, and shows how.
- **IM-094:** `pause` shall keep any prompt from appearing, for a payment, a game or a call. A trigger that fires meanwhile is forgotten, unless `resume({catchUp: true})` asks for the last one.
- **IM-095:** A cached answer shall be valid for the application version, build and user ID it was fetched for, as Remote Config RC-120 says, so that a message for a new version is judged on that version. No prompt shall appear from an answer older than 24 hours, one confirmed by "not modified" counting as new, so that a device back from a week offline does not announce last week's incident: a trigger then asks for a refresh first, and shows nothing when it fails. Feed items are listed from a valid cached answer until their end.
- **IM-096:** `act` shall return what to do as a typed value — an address, a form with its source and answer, support, or a name — and open nothing itself.

**Context, identity and storage**
- **IM-097:** The module shall send the context the config module sends, derived by the same code (Remote Config RC-118), at each launch, on the refresh interval in the foreground, after a change of user or attributes (RC-116, RC-117), and when an installation ID it may send appears or goes. A change of user ID discards the messages of the person before, a prompt on screen included, and shows nothing until the new answer arrives.
- **IM-098:** It shall create no installation ID. It sends the one the analytics or the config module of the application created, under the rule that lets each send it: an enabled analytics client, or a config client with `installationId` on (Foundations FD-016). Without one, percentages by installation and installation rules do not match (Remote Config RC-025), a message with a holdout is not sent, and `debug` says so once when such a message is live.
- **IM-099:** It shall store, in `localStorage`, a file or the injected store, the last answer, and per message what frequency and the feed need: how many times, when last, whether ended, whether opened; and, for the pacing, the time of the last prompt, the number in the session and the session's last activity. The mark of a message's first moment is kept for the device, whatever its user and however often it is shown again, and a withheld message stays ended there. Pacing is counted for the device, whoever uses it. No identity, and the user ID as a hash. It is removed by `forget`, and for a message a year after its end, so that one published again is not shown twice. It shall stay under 512 KB on React Native. Where nothing can be stored, a prompt with frequency `once` appears at most once per process or page.
- **IM-100:** Moments shall be queued, at most 200, and sent in batches, by the shared transport, in memory and in storage alike, a full queue dropping the oldest.
- **IM-101:** After `init`, no failure shall reach the application as an exception: `onError(reason, detail)` reports `network`, `timeout`, `rate-limited`, `refused`, `not-found`, `capability-missing` and `invalid-message`. When nothing can be fetched, nothing is shown.

**Adapters**
- **IM-102:** In a browser, one tab fetches for all the tabs of an origin (Remote Config RC-123), and a prompt appears in the tab where the trigger fired, under a Web Lock where they exist, so that two tabs do not show it at once. The Electron main process shall hold the key, the storage and the choice; a renderer entry draws, reports triggers, and holds nothing (Crash Reports CR-111). Only the focused window receives a prompt. The React Native entry shall import nothing and follow UX Analytics AN-239.
- **IM-103:** The browser entry shall stay under 10 KB compressed; no bare, browser, renderer or React Native entry shall contain a Node import; and the package shall hold one in-app client per application (Remote Config RC-127, RC-128).

## 7. API Contract Direction
Endpoint paths are proposals; the flows are requirements.

### 7.1 Client Routes
- `POST /v1/inapp-databases/{id}/fetch` — IM-075 to IM-078
- `POST /v1/inapp-databases/{id}/reports` — IM-079

### 7.2 Management Routes
Under `/v1/inapp-databases/{id}` unless shown otherwise, with a secret key or a signed-in session, logged by their pattern.
- `GET` and `POST /v1/projects/{projectId}/inapp-databases`; `GET`, `PATCH`, `DELETE /v1/inapp-databases/{id}`
- `/messages`, `/messages/{messageId}` — read, delete; `/draft` — read, save, `/validate`; `/publish`, `/pause`, `/resume`, `/end`; `/duplicate`; `/versions`, `/versions/{number}`, `/versions/{number}/copy`; `/test`; `/estimate`; `/results`; `/export`
- `/messages/import`; `/preview` — a context, against one message or all
- `/images` — upload, list, delete; `/test-devices`, `/test-devices/{testDeviceId}/sample`; `/activity`; `/export`
- Memberships, invitations, notification settings and deletion impact follow the shared routes.
- Public, without a credential: `/i/{imageId}` — an image.

### 7.3 Resource, Action and Credential Matrix — In-App Rows
| Resource | Action | Publishable key | Secret server key / MCP | User role required |
| --- | --- | --- | --- | --- |
| Messages for a context | Fetch | Yes | Yes | Not applicable |
| Moments of a message | Report | Yes | Yes | Not applicable |
| Message, versions, counters, activity, preview | Read | No | Yes | Viewer or above |
| Results, estimate | Read | No | Yes | Viewer or above of the linked analytics database too |
| Message | Create, edit a draft, duplicate, import, copy a version | No | Yes | Creator or Admin |
| Message | Publish, resume | No | Only with key publishing on (IM-082) | Creator or Admin |
| Message | Pause, end | No | Yes | Creator or Admin |
| Message | Delete, when not live | No | Yes | Creator or Admin |
| Image | Upload | No | Yes, over the API only (Foundations FD-024) | Creator or Admin |
| Image | List, delete when unused | No | Yes | Creator or Admin |
| Test device | Add | No | No | Creator or Admin |
| Test device, test | Read, remove, send | No | Yes | Creator or Admin; Viewer to read |
| Key publishing | Turn on | No | No | Admin |
| Link schemes, linked analytics database | Change | No | No | Admin, of both databases for the link |
| Pacing | Loosen | No | Only with key publishing on | Admin |
| Settings | Read | No | Yes | Viewer or above |
| Other settings | Change | No | Yes | Admin |
| Export | Any | No | Yes | Viewer or above |

### 7.4 Error Codes
| Code | Status | When |
| --- | --- | --- |
| `inapp_database_not_found`, `inapp_database_inaccessible` | 404, 403 | As for the other database types; the client routes answer the second for both |
| `inapp_message_not_found`, `inapp_version_not_found` | 404 | |
| `inapp_message_invalid` | 400 | IM-056, with each problem's path |
| `stale_draft_revision` | 409 | IM-056 |
| `inapp_state_conflict` | 409 | An action the state does not allow, such as deleting a live message, naming the state |
| `inapp_limit_reached` | 409 | IM-005, IM-022, IM-058 |
| `key_publishing_disabled` | 403 | IM-082, and a key loosening the pacing |
| `signed_in_user_required` | 403 | A key adding a test device, or changing the link schemes, the linked database or key publishing |
| `setting_out_of_bounds` | 400 | IM-003, naming the setting and its bounds |
| `image_in_use` | 409 | Deleting an image a message or a version uses |
| `analytics_unavailable`, `analytics_not_enabled` | 503, 409 | A goal, a product-event rule or an estimate, as in Email 7.3 |
| `malformed_json`, `payload_too_large` | 400, 413 | A body that is not JSON, or larger than 16 KiB for a fetch and 64 KiB for a report |
| `rate_limit_exceeded` | 429 | With `Retry-After` |
| `confirmation_mismatch` | 400 | Foundations FD-022 |

## 8. Interfaces
### 8.1 Management Interface
An in-app database has three groups: **Messages**, **Integrate** and **Settings**. Its accent is olive, defined with the others in `apps/web/src/index.css`, and never shown without its icon and name.
- **Messages.** A list by state, live first, each row with its name, kind and style, audience in words, dates, showings and presses, and goal when it has one; and a strip of the coming weeks that shows which prompts are live together. A message opens on its results when it is live or ended, and on its editor otherwise.
- **The editor** has four parts in one column — What it says, Who sees it, When it appears, How it is judged — beside a preview in a plain rendering of each style and language, light and dark, with the words "Your app draws this. This is a sketch." The rule editor is Remote Config's. Send to test devices and Publish are in the header.
- **Integrate.** The database ID, the publishable keys for a project Admin, a snippet per runtime with a banner, a modal and a feed, the styles the applications that fetched in the last day declared, and the statement of IM-026.
- **Settings.** *General*: name, default language, refresh interval, country, deletion. *Pacing*. *Links*. *Analytics*: the linked database. *Test devices*. *Keys and agents*: key publishing. *Notifications*. *Access*.
- **An empty database** offers the patterns of IM-017.

### 8.2 Slack Message
"Mobile app messages: Offline mode is here was published by Ana, for app version 1.6.0 or later, until January 23." then `Open in Inlet`. A message put on hold reads: "Crash fixed in 1.5.1 is on hold: the crash group it was written for has come back."

### 8.3 MCP Tools
**Reading:** `list_inapp_databases`, `get_inapp_database`, `list_inapp_messages`, `get_inapp_message` (draft, live version and state), `list_inapp_message_versions`, `preview_inapp_messages`, `validate_inapp_message`, `estimate_inapp_audience`, `get_inapp_results`, `list_inapp_images`, `list_inapp_test_devices`, `list_inapp_activity`, `export_inapp_messages`.
**Writing:** `create_inapp_database`, `update_inapp_database`, `save_inapp_message` (creates or changes a draft), `duplicate_inapp_message`, `import_inapp_message`, `copy_inapp_version_to_draft`, `remove_inapp_test_device`, `send_inapp_test` (a draft or a sample), `pause_inapp_message`, `end_inapp_message`, `delete_inapp_image`.
**With key publishing on:** `publish_inapp_message`, `resume_inapp_message`, each repeating the message's name.
**Destructive:** `delete_inapp_database`, `delete_inapp_message`, each echoing the exact name.
The shared tools for members, invitations, notification settings, deletion impact and the project's erasure accept an `iam_` ID.

## 9. Data Contracts
### 9.1 Message
The draft, a version, an export and an import share one format.

```json
{
  "name": "Offline mode, launch",
  "kind": "prompt",
  "style": "banner",
  "defaultLanguage": "en",
  "editions": {
    "en": { "title": "Offline mode is here", "body": "Your trips stay with you, **even in the air**.", "actions": ["Try it", "Later"] },
    "fr": { "title": "Le mode hors ligne est là", "body": "Vos trajets restent avec vous.", "actions": ["Essayer", "Plus tard"] }
  },
  "actions": [ { "type": "custom", "name": "enable_offline" }, { "type": "dismiss" } ],
  "audience": [
    { "attribute": "appVersion", "operator": "versionGte", "value": "1.6.0" },
    { "signal": "event", "event": "offline_enabled", "times": 1, "days": 90, "include": false }
  ],
  "triggers": [ { "type": "launch" } ],
  "delaySeconds": 2,
  "frequency": { "mode": "once" },
  "important": false,
  "priority": 50,
  "startsAt": null,
  "endsAt": "2027-01-23T18:00:00Z",
  "holdout": 1000,
  "goal": { "event": "offline_enabled", "windowHours": 168 },
  "data": {}
}
```

A holdout is in hundredths of a percent, as Remote Config's weights are. `startsAt: null` means at publication. The other shapes:
- Actions: `{"type": "link", "url": "https://…"}`, `{"type": "form", "database": "fdb_…"}`, `{"type": "support"}`. Each may say `"ends": false`, so that a press does not end the message (IM-040).
- Question: `"question": {"database": "fdb_…", "element": "el_…"}`; the fetch answer adds the form's version, the question's words and its options.
- Triggers: `{"type": "received"}`, `{"type": "event", "name": "export_completed", "param": {"key": "format", "is": "pdf"}}`.
- Frequency: `{"mode": "until"}`, `{"mode": "again", "days": 90, "times": 4}`. `"showAgain"` is a number that a publisher raises to show the message again to people who have seen it (IM-041).
- Signals: `{"signal": "crash", "database": "cdb_…", "group": "cgr_…", "include": true}` or `"days"` instead of `"group"`; `{"signal": "feedback", "database": "fdb_…", "days": 90, "include": false}`.
- Goal: `"param": {"key": "source", "is": "banner"}` beside its event.
- Image, in an edition: `{"id": "iim_…", "alt": "…"}`, or `"alt": null` for a decorative one.

### 9.2 Fetch and Moment
**Fetch.** The body is the context of Remote Config 9.2 with `styles`, at most 20 names in the pattern of IM-014, and `testId`, a UUID. The answer has `messages`, each with the fields of IM-075, a withheld one with those of IM-063 and `withheld: true`; `pacing`; `etag`; `refreshIntervalSeconds`; `serverTime`; and `warnings`. The ETag is a hash of the messages' parts, in order, and of the pacing, so that a change of either reaches the device. The joined answer is compressed for its request.

**Moment.** `id` (UUID), `message`, `version`, `kind` (`due`, `withheld`, `shown`, `dismissed`, `acted`), `action`, a position from 0, for `acted`, `at`, `platform`, `language`. An unknown field drops the moment.

### 9.3 Data Model
- **In-App Database:** ID (`iam_`), project ID, name, settings, linked analytics database, timestamps.
- **In-App Message:** ID (`iap_`), database, name, state, draft (`jsonb`), revision, live version, first published at, salt, origin crash group (nullable), reason of the hold, timestamps.
- **In-App Version:** message and number (primary key), content (`jsonb`), publisher — a user or a credential —, time. Immutable but for IM-086.
- **In-App Counter:** message, version, day, kind of moment or `sent`, action, language, platform, count.
- **In-App Result:** message, comparison period, goal, group, day of the first moment, whether final, installations, goals reached, computed at.
- **In-App Image:** ID (`iim_`), database, storage key, dimensions, bytes. **Test Device:** database, installation, user or test ID, name, message or sample waiting for it. **Activity.**

Everything lives in PostgreSQL and images in object storage. No table names a person, the IDs a team writes in rules and test devices excepted.

### 9.4 Scale and Budgets
**Reference workload:** that of Remote Config 9.4, one million active installations and about five million fetches a day, with 20 live messages, half of them with a holdout or a percentage, three with a signal rule of 100,000 IDs.

| Operation | Budget at the 95th percentile |
| --- | --- |
| Fetch, 1,000 a second | 10 ms, no database access |
| Report of ten moments | 10 ms, no database access |
| A signal set of 100,000 IDs from PostgreSQL | 5 s, in the background |
| Memory for every signal set at its bound, and the report IDs | 50 MB |
| A message's results | 1 s |

The fetches add to those of the config module. An application that uses both makes two requests at each launch; section 14 records their union.

## 10. Key Business Rules
- The server decides who; the device decides when; the application decides how it looks.
- One prompt at a time, and few of them.
- Every message ends, and every prompt can be closed.
- What cannot be judged widens no audience.
- Content is public to anyone who holds the publishable key.
- The server knows how many showings there were, and not whose. Who did what next is known only to analytics, for people who agreed to it.
- A person publishes, unless an Admin lets keys do it.
- An answer to a question is a submission.

## 11. Non-Functional Requirements
- **Privacy:** no context, address, ID or event name of a device is stored or logged by this capability. What it writes on the device is what it needs not to repeat itself, which the documentation describes for the integrator's own assessment of consent.
- **Security:** content is text and nodes, never HTML; links are checked twice; images are re-encoded; `data` is JSON shown as text in the interface. The rules use no pattern a Creator supplies.
- **Reliability:** a publication, its version, its activity and its notification are one transaction. A server that does not answer shows nobody anything, and breaks nothing.
- **Accessibility:** as Foundations 12.5; the examples of the documentation meet WCAG 2.2 AA: a modal takes and returns focus, a banner is announced politely, and neither disappears by itself.
- **Law:** the team decides whether a message is commercial and needs consent where its users live; the documentation says that keeping what was seen on the device serves the message itself, and is not legal advice.

## 12. Acceptance Criteria
**Audience**
- A message for `appVersion versionGte 1.6.0` is sent to 1.6.0 and 1.10.0 and not to 1.5.9, exactly as a config condition decides, over the shared test vectors.
- A message with a signal rule on a crash group reaches a user hit by it, on their next fetch after at most ten minutes, and nobody else.
- With ClickHouse stopped, a message with a product-event rule keeps its last audience for 24 hours, is then put on hold and announced, and goes on by itself.
- Deleting the feedback database, the event name or the crash group a rule excludes by puts the message on hold; it is not sent to everyone. Nor is it after a restart with ClickHouse stopped.
- A Viewer who cannot read the crash database previews a user and learns only that a rule they cannot read decided.
- An answer carries no rule, no name for the team and no other language.

**Moment, frequency, pacing**
- A prompt `once` appears once over ten launches, and again on the same device for another user ID.
- An application left open shows a `received` message at its next refresh, without a launch or an event.
- After an update from 1.5.0 to 1.5.1, the first launch shows the message meant for 1.5.1 and never one meant for 1.5.0; a user ID set just after `init` receives its launch messages.
- In a browser without analytics, five page loads in ten minutes make one launch, and the 24-hour gap survives a restart.
- Two prompts ready at the same launch: the important one appears, and the other at a later launch, after the gap.
- A trigger that comes from `track` works with analytics disabled, and no request carries the event's name.
- While paused, no prompt appears. After `resume`, a forgotten trigger shows nothing, and `catchUp` shows one.
- An application that never calls `shown` sees the prompt again; `due` grows and `shown` stays at zero.
- Two tabs that fire the same trigger show one prompt.
- A device offline for two days shows no prompt until it has fetched, and still lists its feed.

**Publishing**
- A publication reaches a fetch within five seconds; ending the message removes it from an application on screen at its next refresh.
- Publishing a stale revision, without an end, without a default edition, with an `http:` or `javascript:` link, or with an image without alternative text is refused, each problem named.
- With key publishing off, a program that tries every route and tool with a secret key brings no draft and no unpublished change to a device a person did not register, and loosens no pacing.
- A test appears on the test device alone and in no counter.
- A message exported from staging and imported in production is a draft whose signal rules are listed as problems.

**Questions**
- Pressing 4 in a question prompt opens a session with 4 chosen, and stores nothing until the application submits. The submission names the message.
- Publishing a new version of the form without the question, unpublishing it or deleting its database puts the prompt on hold.

**Results**
- No table, log or export of this capability holds an installation or user ID after 10,000 fetches and reports, but those a team wrote.
- With a tenth held out, between 9% and 11% of 100,000 installations receive no content and report `withheld`. Over 1,000 simulated runs with a fixed seed, a message that changes nothing, looked at 60 times, is said to change something in at most 5% of them, with an application that never calls `shown` for a tenth of the people, two other prompts live, and each frequency in turn.
- With analytics disabled in the application, counters grow and no goal is counted.
- A script that reports a million false showings changes no goal and no comparison, and adds no row for an invented action, language or version.

**Platform**
- The load test of section 9.4 holds while the config load test runs, recorded in `docs/DECISIONS.md`.
- A message published from a resolved crash group is put on hold when the group regresses, and stays so when the group is resolved again, until a person publishes it.
- The erasure of a user ID removes it from rules, versions and test devices, and the audience does not grow.
- The browser entry stays under 10 KB compressed. The React Native entry bundles with Metro from the packed tarball.

## 13. Risks and Mitigations
- **Too many messages.** Each team member's banner is reasonable, and together they are not. Mitigation: pacing by default, the view of what is live together, one prompt at a time whatever is marked important.
- **"Important" on everything.** Mitigation: the activity and Slack show it; an Admin sees the share of important messages beside Pacing.
- **A message that outlives its reason.** Mitigation: a required end, the 24-hour rule, and the hold on regression.
- **A wrong message to everyone.** Mitigation: test devices, the review, key publishing off, an end that reaches running applications at the next refresh. What was read cannot be unread.
- **Content taken for private.** Mitigation: IM-026, and no merge tags.
- **An application that never calls `shown`.** Mitigation: Integrate shows a message often `due` and never `shown` as a fault: "Given to your app 4,000 times, never shown. Does it call `shown()`?"
- **Counters inflated with the public key.** Mitigation: goals and holdouts read analytics events; the page says what the counters are. Analytics events can be forged by the same person, as UX Analytics accepts.
- **Consent.** Mitigation: no installation ID is created here; the state kept on the device names messages, not the person.
- **Memory for signal sets.** Mitigation: bounds per set and in total, hashes of eight bytes, and a hold rather than a partial set.

## 14. Decisions
**Confirmed with the product owner**
- In-app messages are a capability to specify now, after support, that must blend into Inlet.

**Decided in this PRD, from the research and the audit**
- *A database type of its own,* rather than a kind of config parameter: a message has an end, a frequency, a language and results, and a parameter has none.
- *Remote Config's rules and fetch path, not a second engine.* One evaluator, one set of test vectors, one budget.
- *Headless.* The SDK draws nothing in any module, and the interfaces of in-app tools are what teams replace first.
- *Triggers on the device,* as Firebase and Braze do: a server cannot know that an export just ended, and asking it at every event would cost more than the message is worth.
- *Frequency on the device,* as Firebase's per-device limit: the alternative is a list of who saw what.
- *Counters without identity, goals through analytics.* The server learns nothing about people who did not agree.
- *A holdout that reports the moment it would have appeared,* so that both groups are people who reached it. Comparing with everyone in the audience would dilute the difference with those who never exported anything. The moment compared is when the prompt is given to the application, which exists in both groups, and not when it was seen, which exists in one.
- *A required end.*
- *Every prompt can be closed.*
- *Key publishing off,* as key sending in Email.
- *No merge tags,* because anyone can ask for anyone's answer.
- *A feed beside prompts,* because an announcement missed at launch should be findable, and it is the same message without a moment.

**Recommended defaults, adjustable in technical design**
- Limits of IM-005, IM-011, IM-022 and IM-030. Pacing 1 per session and 24 hours. End 30 days for a prompt, 180 for a feed item. Holdout 10%. Refresh 60 minutes. Counters written every 10 seconds.

**Open question for the product owner**
- Whether keys may publish from the start (IM-082 says no until an Admin turns it on, as for Email).

**Design notes for later releases**
- *Tests of two versions:* from Release 15, a message may name a split of a config database of the project and give an edition per variant; assignment stays Remote Config's and results Experiments'.
- *Once per person across devices:* a receipt per message and verified user ID (Foundations FD-036), for teams that need it.
- *One request for config and messages,* when an application uses both modules.
- *A public "What's new" page* of the feed, with RSS, as a newsletter has.
- *Issues:* telling in the application the people whose request has shipped.
- *Push,* which needs a credential at Apple and Google and a token per device.

## 15. Release Plan
**Release 14 — In-App Messages.** In-app databases, messages, editions, audiences with signal rules, triggers, frequency, pacing, question prompts, the feed, test devices, publication and versions, counters, goals and holdouts, the fetch and report routes, MCP, and `inlet-sdk/inapp` with its adapters. *A team can speak to its users where they are.*

It needs Releases 7 to 10, and the intervals of Experiments (its Appendix B), which Release 15 has built (`packages/shared/src/experiment-stats.ts`). It does not need Release 13; the action `support` is offered once a support database exists.

## Appendix A — Landscape
Research performed December 24, 2026, from the vendors' documentation where it could be read.

| Tool | Hosting | Eligibility and moment | Frequency | Without its interface | Measure | Why not for Inlet's users |
| --- | --- | --- | --- | --- | --- | --- |
| Firebase In-App Messaging | SaaS | Audience from Google Analytics; analytics events and programmatic triggers on the device | Per device, once by default or every so many days | A display delegate replaces the interface on mobile; no web | Impressions, clicks, conversion events | SaaS; iOS and Android only |
| Braze | SaaS | Eligible messages downloaded at session start with their triggers | Re-eligibility per campaign; its frequency caps leave in-app messages out | Possible, by code | Control groups; content cards log impressions of a blank control | Priced for large companies |
| Customer.io | SaaS | Journeys and page rules; the web SDK polls or listens | Once, or persistent until closed; expires within 60 days | Limited | Clicks, conversions | Priced per profile |
| OneSignal | SaaS | Pulled at session start by audience; triggers set in the application | Per message, a number of times every so many days | No | Impressions, clicks | Push first |
| Intercom | SaaS | Segments, pages, events | Per message | No | Goals | Priced per seat; its own look |
| PostHog surveys | SaaS; self-hosting discouraged | Flags, events, cohorts, with a wait period | Once, or repeated | An API mode, on the web only | Responses as events | Questions, not announcements |
| Changelog widgets (Beamer, Headway, Changerawr) | SaaS or self-hosted | None or simple | An unread mark | No | Views | A feed only, by a script |

What the research changed: evaluation on the server and triggers on the device; the message sent ahead with its moment; a frequency per device as the honest default; a wait between any two prompts, whose absence is the usual complaint and which most tools leave to the team; a held-out group that logs the moment it would have seen the message; the feed beside prompts; an end that is required; and the warning about review prompts, since the App Store refuses custom ones.

**Considered and refused:** HTML messages; a visual editor; tooltips; streaming delivery; frequency on the server; writing "seen" to a person's profile without analytics; scheduling at each person's local hour, since the moment is when they open the application.

## Appendix B — Exact Semantics
### B.1 On the Server
For each live or soon-to-start message, in the order of their IDs: skip it when it is on hold, or when the application does not draw its style. Normalise the context and evaluate the rules (Remote Config, Appendix B). When all are true and there is a holdout, take `bucket(salt, h, installation ID)`, with `h` as the word: below the share, send the stub of IM-063; a context without an installation ID is not sent a message that has a holdout, since it could be in neither group. Else choose the edition and send it. A draft sent to a test device whose ID the context carries is added, marked as a test.

### B.2 On the Device
A test follows none of these steps: on arrival it takes the place of any prompt, paused or not, reports nothing and tracks no event. For the rest, when a trigger fires, and the module is not paused:
1. If there is no valid answer of the last 24 hours, fetch first; without one, stop. A launch waits as IM-032 says.
2. Take the prompts that list this trigger, that have started and not ended by the server's clock, and whose frequency allows it.
3. If a prompt is on screen, stop.
4. Drop those that the session's number or the gap forbids, important ones excepted.
5. Order what remains by IM-044, held-out prompts included, and take the first.
6. Wait for its delay. Drop it if meanwhile the module was paused, another prompt appeared, or it ended.
7. If it is held out, report `withheld`, end it on this device, and start the gap as if it had been shown. Otherwise report `due` and put it in the snapshot; on `shown`, count, spend its frequency, and start the gap.

Steps 1 to 6 do not know whether a prompt is held out, which is what makes the two groups alike.

### B.3 Frequency
The state of a message on a device is the number of showings, the time of the last, and whether it is ended. `once` allows it at zero showings. *Until* allows it until ended. *Again* allows it when the last is older than the days given and the number is below the maximum. An action other than `dismiss` ends it; `dismiss` ends *once* and *until*, not *again*. "Show it again to people who have seen it" raises a counter of the message that is part of the state's key.

## Appendix C — Extension Points in the Current Code
For the technical specification; paths as of commit `87c2e79`.
- IDs: `packages/shared/src/ids.ts` gains `inappDatabase: 'iam'`, `inappMessage: 'iap'`, `inappImage: 'iim'`.
- Evaluation: the condition evaluator, the bucketing and the context normalisation of Remote Config in `packages/shared`, unchanged.
- Fetch: the memory caches, the answer cache and the limits of the config fetch, made to serve two capabilities.
- Signals: crash groups' users from `crash_group_users`; submissions by user and installation ID; product events from the event store, in a background worker.
- Content: the Markdown subset of the email content contract in `packages/shared`, reduced to IM-011.
- Images: the media path of Email.
- Statistics: `packages/shared/src/experiment-stats.ts`, which Experiments built.
- Interface: `apps/web/src/lib/modules.ts`; the rule editor of the config pages.
- SDK: `packages/sdk/src/inapp/`; the analytics client gains a local listener for `track`, which the module reads through the shared application object.
