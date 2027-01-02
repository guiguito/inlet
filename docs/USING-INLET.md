# Using Inlet

For the person collecting the feedback, triaging crashes, reading analytics, changing
remote config, writing email and answering people. If you are deploying it, read [DEPLOYMENT.md](DEPLOYMENT.md) first. If you are
integrating it into an application, [API.md](API.md) is the reference, and
[the SDK README](../packages/sdk/README.md) covers `inlet-sdk`.

- [How Inlet is organised](#how-inlet-is-organised)
- [Your first form in five minutes](#your-first-form-in-five-minutes)
- [Two ways to collect](#two-ways-to-collect)
- [Building the form](#building-the-form)
- [Publishing and versions](#publishing-and-versions)
- [Reading responses](#reading-responses)
- [Slack notifications](#slack-notifications)
- [Crash reports](#crash-reports)
- [Analytics databases](#analytics-databases), with [Experiments](#experiments)
- [Config databases](#config-databases), starting with
  [Your first config in ten minutes](#your-first-config-in-ten-minutes)
- [Email databases](#email-databases): the people your product writes to
- [Support databases](#support-databases): the people who write to you
- [Honouring an erasure request](#honouring-an-erasure-request)
- [Sharing access](#sharing-access)
- [Exporting and deleting](#exporting-and-deleting)
- [Working with Claude and other AI agents](#working-with-claude-and-other-ai-agents)

## How Inlet is organised

Three levels, and it is worth getting them straight once.

- A **project** groups related work and owns the API keys. One per application is the
  usual shape, and one per environment: a staging project and a production project keep
  test crashes, events and config apart, since no database has environments of its own.
- A **feedback database** is one form and everything ever submitted to it. "Beta
  feedback", "Checkout survey", "Bug reports".
- A **response** is one submission: the answers, any screenshots, and the version of
  the form it was answered against.

A project can also hold **crash databases**, which receive failure reports from an
application instead of answers from a person. They sit beside the feedback databases on
the project page, share its API keys and access rules, and are described in
[Crash reports](#crash-reports). And it can hold **analytics databases**, which count how
an application is used from the events it sends; see [Analytics databases](#analytics-databases).
And it can hold **email databases**, one per product or brand: the people it writes to, the
lists they agreed to be on, and the mail sent to them. A new
database starts on a test connection that delivers nothing. See [Email databases](#email-databases).
And it can hold **support databases**, one per product or team: the conversations people open in your
application, and the inbox your team answers from. See [Support databases](#support-databases).
And it can hold **config databases**, its apps' remote configuration: **parameters**, each a
value with a default, and **conditions** that decide who gets another value (a version range,
a platform, a list of user IDs, 10% of installations). You edit a draft, review it and
publish a numbered version; apps fetch the values resolved for them through the SDK and
apply them at their next launch, or at once for a parameter marked live. Targeting is not
access control: anyone with the publishable key can ask for any user's values. See
[Config databases](#config-databases).

Access is granted at either the project or the database level, so you can let someone read
one form's responses, or edit one config, without seeing the rest of the project.

### Moving around

The sidebar lists the open project's databases of every type; click one to go to it. **Go to**,
at the top of the sidebar or with Cmd+K (Ctrl+K on Windows and Linux), finds any project or
database you can open, by name or by ID. On a phone, or once you hide the sidebar, the switcher
at the top of a database page does the same for the current project.

The accent color follows the type of the open database: ochre for feedback, coral for crash
reports, blue for analytics, violet for remote config, magenta for email, moss green for support.

## A game made with Godot

A Godot project does not use `inlet-sdk`: it has its own addon, `addons/inlet`, for Godot 4.5 and later on desktop, phones and the
web. It reports crashes, usage, feedback and support messages and reads remote config. Begin with its
[README](../packages/godot/addons/inlet/README.md): five steps to a first report. Every **Integrate** and **Collect** place of this
interface has a **Godot** snippet with your address, key and database ID, and the demo project in
[packages/godot/demo](../packages/godot/demo) has a scene for each module to copy. A released game does not report script errors;
the README says what to do about it.

## An application made with Flutter

A Flutter application does not use `inlet-sdk`: it has its own package, `inlet_flutter`, in Dart alone, for Flutter 3.41 and later on
Android, iOS, macOS, Windows, Linux and the web. It reports crashes, usage, feedback and support messages and reads remote config.
Begin with its [README](../packages/inlet_flutter/README.md): add the package, let Android and macOS reach the network, and call
`Inlet.init` first thing in `main`. Every **Integrate** and **Collect** place of this interface has a **Flutter** snippet with your
address, key and database ID, and a config database gives its defaults as a Dart map. A build with `--split-debug-info` or
`--obfuscate` reports traces without names: the crash page shows each as a block to copy, and the README says how to read it.

## Your first form in five minutes

1. Sign in. **New project**, give it a name.
2. **New feedback database** inside it.
3. **Open the builder.** Add a question or two. It saves as you type.
4. **Publish.** Nothing can be collected until you do — this is deliberate, so a
   half-built form is never live.
5. Go to **Collect**. Either take the publishable key for your app, or open **A shared
   link**, switch it on and copy the address.
6. Submit a test response through whichever you chose.
7. **Responses.** It is there.

## Two ways to collect

Both feed the same feedback database, and a response looks identical whichever way it
arrived. Use one, or both at once.

**From your app** — your application renders the form itself and posts the answers
back. You control the design completely, and the form appears where the feedback is
actually happening. This is the right choice inside a product.

The shortest route is the SDK: `npm install inlet-sdk`, then
[`inlet-sdk/feedback`](../packages/sdk/README.md#feedback) drives the whole flow and
hands your interface a snapshot to draw. It ships no components, so the form still looks
like your product, and it handles the parts that are easy to get wrong — pinning one form
version from render to submit, validating with this server's own rules, and retrying a
submission the network lost without ever creating a duplicate. It works in browsers, in
Node, in Electron, in React Native, with or without React, and your application does not
have to share an origin with Inlet.

```ts
import * as feedback from 'inlet-sdk/feedback/browser';

feedback.init({ baseUrl: 'https://inlet.example.com', publishableKey: 'ipk_…', feedbackDatabaseId: 'fdb_…' });
const session = await feedback.createSession();
```

Underneath it is four API calls, described in [API.md](API.md), which you can make
yourself from any language.

**From a shared link** — Inlet serves a branded page at `/f/your-address`. No code at
all. Put it in an email, a webview, a QR code, or an iframe. Respondents need no
account, and the page sets no cookie and reads no browser storage. This is the right
choice for a one-off survey, a beta programme, or anything you want to send round.

The **reference renderer** sits between the two: open
`/render/<databaseId>?key=<publishableKey>` and Inlet runs the whole client flow for
you. It is unbranded and themeable, useful for checking a form before writing any
client code.

## Building the form

The builder holds the whole form in front of you and autosaves. Question types:

| Type | For |
| --- | --- |
| Choice | Single or multiple selection, with optional emoji for a rating scale |
| Text | Short or long answers, with a length limit |
| Email | Validated, and the one field treated as personal data throughout |
| Screenshot | Up to five images per response |
| Rich text | Explanation, instructions, a link — not a question |

Questions can be spread across pages, and a question can be required or optional. An
optional question that is skipped is stored as unanswered, not as an empty string.

**Emoji choice questions earn their keep in the responses list.** A choice asked as an
emoji scale shows up as a chip beside each response, so a list of two hundred is
scannable at a glance. A plain choice does not.

**Screenshots are worth asking for.** Uploads up to 10 MB are accepted, so a phone
screenshot is never refused for being large; Inlet re-encodes it to WebP within a 2 MB
stored ceiling, spending quality before pixels so small text stays readable. EXIF and
other original metadata are dropped. Tell your respondents not to include sensitive
personal data in screenshots — Inlet stores what it is given.

## Publishing and versions

Publishing takes a snapshot. That snapshot is immutable, and every response records
which version it answered.

This is what makes historical responses trustworthy: rename a question or remove an
option later, and responses from before the change still display with the labels the
respondent actually saw. Nothing rewrites history.

- **Publish** makes the current draft live. Clients pick it up on their next call.
- **Roll back** republishes an earlier version.
- **Stop collecting** unpublishes. Existing responses stay; new ones are refused.

Version history is under the **Form** tab.

## Reading responses

The **Responses** tab is where you will spend your time.

Each row leads with what the respondent chose and what they typed, at reading size,
with a thumbnail of their screenshot and when it arrived. A dot marks whatever arrived
since you last looked.

**Unread works per person.** Your dots are yours; a colleague reading the same feedback
database has their own. The marker moves when you leave the list, not when you open
it — so the dots stay put while you are reading them, and the next visit is clean. Your
first visit to a feedback database reports nothing unread, rather than presenting a
year of history as new.

Narrow the list with the chips: **Unread**, **With screenshots**, or a single form
version. Click any row to open the full response: every answer with its own label, the
screenshots full size, and the metadata underneath — including the client context your
application sent, if any.

## Slack notifications

**Settings → Notifications.** One required input: an Incoming Webhook URL from Slack.

Get one from Slack, paste it in, press **Send a test message** to prove it works before
you trust it, then switch notifications on.

You choose how much a message carries:

- **Link only** — that a response arrived, and nothing about it.
- **Answers** *(default)* — the answers, without any collected email address.
- **Answers and email** — including the email address, if your form asks for one.

Optional touches: a custom heading, and a channel, bot name or icon override. Those
three overrides only work on legacy custom-integration webhooks; a modern Slack app
webhook silently ignores them and posts to its own configured channel. The panel says
so next to the fields.

**One thing to know before switching answers on:** Slack keeps its own copy. Deleting a
response in Inlet does not unsend a message that already arrived.

Delivery cannot lose feedback. The response is stored first and the notification is
queued in the same transaction, then retried with backoff. Slack being down, throttling
or deleted changes nothing a respondent sees, and the panel shows the last delivery
error when something is wrong.

## Crash reports

A **crash database** tells you that your application broke, how often, on which versions
and systems, and for how many users, then hands you a report and gets out of the way. It
is not a Sentry: it never receives a memory dump, never symbolicates, never records what
your users typed. What it stores is exactly the envelope your application sends, and the
envelope has no field for content.

### The shape of it

- A **report** is one failure: an exception, an unhandled promise rejection, a renderer
  process that died, a native crash your app parsed itself, a child process that exited,
  or a message you chose to send.
- A **group** is every report that is the same bug. The server decides, from the failure
  kind, the error type, the message with numbers, paths, IDs and quoted strings stripped
  out, and the top five frames of your own code (file names, never line numbers). A crash
  loop on one machine is one group with a count, not a thousand rows.
- A **release** is the version string your application reports. Releases are ordered by
  when Inlet first saw them; it never parses the string.

### Setting it up

**Project → Databases → New crash database.** Then open **Collect**. It shows the crash
database ID, your project's publishable key, and an install snippet for Node, browsers,
Electron's main process, Electron's renderer and React Native:

```ts
import * as crash from 'inlet-sdk/crash/node';

crash.init({
  baseUrl: 'https://inlet.example.com',
  publishableKey: 'ipk_…',
  crashDatabaseId: 'cdb_…',
  release: app.getVersion(),
});
crash.installNodeHandlers();
```

Each adapter is its own entry point, and the installer lives on that entry:
`inlet-sdk/crash/node`, `/browser`, `/electron` for the main process,
`/electron-renderer` for a renderer and `/react-native`, which takes React Native's modules
and your AsyncStorage as parameters. `inlet-sdk/crash` on its own gives you `init` and the
`capture*` functions, which is what a shared module should import.

By default an exception message is sent only when it matches a shape the runtime generates;
**anything your own code wrote becomes `<redacted>`**, because that field routinely carries
what someone typed. A first run therefore shows a column of `<redacted>`, which is the default
working rather than a fault. Pass `redaction: redactPatterns` to keep your own sentences and
strip only paths, addresses, URLs and tokens; `keepMessages` if you know yours are safe; or
`redactExcept([...])` to add your own shapes. You can start with crash reporting off
(`enabled: false`) and turn it on when someone opts in, with `setEnabled(true)`.

On Electron, closing a window is not reported as a crash, and `uncleanExit: true` catches the
hangs, Force Quits and power losses that leave nothing behind.

Press **Send a test report** to see one land before you ship anything. If your
application is not JavaScript, any HTTP client can post the envelope documented in
[API.md](API.md#crash-reports).

### Triage

**Groups** opens with a timeline: reports per day and new groups per day, over 7, 30 or 90
days, with a marker on the day each release first appeared. Below it, one row per group
with its count, how many distinct users hit it, when it was first and last seen, and a
small sparkline. Filter by state, release, operating system or failure kind,
or search the error type and message; the chart follows the filters. Select several rows
to resolve or ignore them together.

Open a group for its own timeline, a breakdown by release and by operating system, and
the most recent reports. Open a report to read its frames as a stack, with your own code
in full and library frames marked external. **Raw JSON** shows exactly what was received.

A report sent by `inlet-sdk` 0.2.0 or later also carries its **session**: a random ID the
SDK keeps for as long as someone is using the application, shared with any feedback they
submit in the same session. **Groups in this session** under a report lists everything
that went wrong in that session, and the same ID appears on the feedback response.

### Resolving, and knowing when it came back

**Resolve** a group, and name the release the fix ships in. From then on, reports from that
release or an older one count silently: they are users who have not updated yet. A report
from a release Inlet first saw *after* the fix reopens the group as **Regressed**, and Slack
hears about it once. Resolving without a release means the very next report reopens it.

**Ignore** a group you do not intend to fix. It keeps counting and never notifies, until
you reopen it.

**Releases** lists every version in the order it appeared, with its reports, how many
groups it touched and how many it introduced. **Show groups** filters the Groups tab to
one release, which is how you check that a fix shipped: a group present on 1.4.0 and
absent on 1.4.1 has stopped.

### Slack

**Settings → Notifications** works as for a feedback database, with one difference: a
crash database announces a **new group** and a **regression**, and nothing else. There is
no per-occurrence message and no content level to choose. The message names the failure
kind, the error type, the top frame or module and the release, with the count and a link.
The error message itself never goes to Slack, because it might contain something a user
typed.

### Retention

**Settings → Retention.** A crash database keeps at most a number of reports (10,000 by
default, between 1,000 and 100,000) for at most a number of days (90 by default, between 7
and 365, or unlimited). The person who runs your Inlet can move those defaults and bounds
([DEPLOYMENT.md](DEPLOYMENT.md#operator-limits)); the settings page always shows the ones
in force. Over the cap, the oldest reports of the fullest group go first, and
every group keeps its most recent report. Groups, their counts, their timelines and their
release breakdowns are never subject to retention: a group whose reports have all expired
still shows what happened and when.

The database header shows how many reports were refused for rate limiting or removed by
retention in the last 24 hours, so a quiet chart is distinguishable from a full one.

### What is never stored

No request address is recorded on a crash report, and none is written to the server's
logs. The only identities are an opaque user ID your application chooses to send, and only
if it does, and the SDK's random session ID, which is generated in memory, derived from
nothing about the device or the person, and turned off with `identity: false`. Everything a report contains is in
the envelope your code built; `context` is whatever you put there, and the interface says
so wherever it shows it.

## Analytics databases

An **analytics database** counts how a product is used: which installations are active,
which versions they run, how they move through a funnel, how many come back, and what one
person did. It is built from the events your apps send. This part reads in order, from
turning analytics on to reading the numbers; erasure, which spans every database type, follows
in [Honouring an erasure request](#honouring-an-erasure-request).

A few words mean one thing throughout:

- An **installation** is one install of your app on one device or browser profile, with a
  random ID the SDK creates when analytics is first enabled. It is never derived from the
  device. Installations are the default **counting unit** of every unique figure.
- A **user ID** is the opaque ID your app sets after sign-in, shared by the SDK's crash,
  feedback and analytics modules. It is the other counting unit. A user ID and an
  installation are never merged: the same person on a phone and a laptop is one user ID and
  two installations.
- A **session** is a period of activity on one installation. It ends after 30 minutes without
  activity or 24 hours after it began, and is counted when it sends `app_started`.
- The **reporting timezone** is the zone the database counts in. A **period** is a calendar
  day, ISO week (Monday to Sunday), month or year in that zone.
- The **storage window** is how far back events are kept: 13 months or 500 million events by
  default, whichever binds first. Every chart, funnel, cohort and profile covers it, and every
  answer says which dates it covers.

### Enabling analytics

Events live in their own store, the **event store**, a ClickHouse server your operator turns on:
with the compose profile `analytics`, or by pointing Inlet at a ClickHouse of their own with
`INLET_CLICKHOUSE_URL` (see [DEPLOYMENT.md](DEPLOYMENT.md)). A deployment without it runs
everything else unchanged, and trying to create an analytics database there tells you the one
step that enables it. If the event store later becomes unreachable, every analytics screen says
so in one sentence and the rest of Inlet works as usual.

### Creating an analytics database

**Project → Databases → New analytics database.** Give it a name, one per product, which
may ship several apps. The form proposes your browser's timezone as the **reporting
timezone**; check the box to confirm it, then create.

The reporting timezone decides where every day, week, month and year begins, for every
chart, funnel, cohort and install age the database will show. It cannot be changed
afterwards, because each event is stored with its day in that zone, and recounting a year
of events in another zone would silently move numbers you have already read and shared.
Choose the zone your team reads its reports in, not necessarily where your users are. If
you pick the wrong one, create another analytics database. When the server does not know
your browser's zone, which happens with a zone renamed recently such as `Europe/Kyiv`, the
form proposes its former name (`Europe/Kiev`), which counts exactly the same hours.

The database opens on **Insights → Overview**, with four groups: **Insights** (Overview,
Events, Funnels, Cohorts), **Users**, **Collect** and **Settings**.

### Integrating the SDK, with consent

Your app sends events with `inlet-sdk/analytics`, which has entries for browsers, React Native,
Electron and Node, or with plain HTTP batches ([API.md](API.md#analytics-ingest)). The project's
existing publishable key works: an analytics database needs no new credential.

An installation ID stored on a device generally requires consent in the European Union, and
deciding the lawful basis of that collection is yours. So start the SDK disabled and turn it on
in your consent callback:

```ts
import * as analytics from 'inlet-sdk/analytics/browser';

analytics.init({
  baseUrl: 'https://inlet.example.com',
  publishableKey: 'ipk_…',
  analyticsDatabaseId: 'adb_…',
  app: { version: '1.4.0' },
  enabled: false, // nothing is sent, and nothing but the opt-out choice is stored, until consent
});

// In your consent callback, once the person agrees (and at every start after):
analytics.setEnabled(true);

analytics.track('checkout_completed', { params: { plan: 'pro', items: 3 } });
```

On the first enable the SDK creates the installation and sends `app_installed` and
`app_started`; they appear in **Collect** within seconds. Add `track` calls for the actions that
matter, `setUserId` after sign-in, and `setExperiment('checkout', 'B')` for an A/B test. While
analytics is enabled, the SDK's crash and feedback modules attach the same installation ID to
their reports and submissions, which is what links a profile to its crashes and feedback. The
[SDK's README](../packages/sdk/README.md#ux-analytics) covers every entry and option, and
withdrawing consent (`setEnabled(false, { forget: true })`).

### Collect: checking events arrive

**Collect** holds everything an app needs to send events:

- **The database ID and the project's publishable keys**, each with a copy button. Both are
  safe to ship inside an app; a publishable key can send events and do nothing else.
- **A snippet per runtime**, one at a time: browser, React Native, Electron main and renderer, and a Node
  server, each consent-first as above.
- **Send a test event.** One click sends a `test_event` through the same path your app
  uses, from a test installation that counts in no installation, active, session or
  cohort figure and takes no slot of the database's 500 event names. Use it to check the database accepts events before you ship.
- **The live feed**: the latest events the database accepted, newest first, refreshed every
  three seconds, each with its time, name, the start of its installation ID, platform and app
  version. **Pause** stops the refresh while you read. The feed is kept in the server's memory
  (the last 500 events), so it starts empty after a restart; stored events are not affected.

Events are checked one by one as they arrive: a batch stores every valid event and reports
each refused one with its reason, which `inlet-sdk` passes to your `onDrop`. A database accepts
at most 500 distinct event names, 50 new ones an hour, 100 param keys and 10 categories per
event name, unless your operator changed those; an event older than the lateness window (30 days
by default, see [Keeping storage bounded](#keeping-storage-bounded)) is refused. The
[API reference](API.md#analytics-ingest) lists every rule.

While events are being refused because the database holds as many event names as it may, or
because more new names arrived within an hour than it accepts, Collect shows a notice above
the live feed with a link to **data health** (Settings → Storage). Events with names already
seen are still stored; delete or block names you no longer send in **Events**.

### Overview

**Insights → Overview** answers "how is the product used right now?" on one screen.

**The filter bar.** A range (the last 30 days unless you choose another; every preset ends
today and includes it), an app (shown once the database has seen more than one), a platform
and what to count. The filters in force are the chips under the bar, the defaults marked as
such: every app, every client platform, installations. Remove a chip to go back to its default:
the range chip returns to the last 30 days. **Dates** in the range list
starts both ends on today in the database's reporting timezone. Switch **Count**
to **User IDs** to read active users instead of active installations: it changes the active
figures only.

**The figures.** Each shows its change from the previous period, or "Change not available"
when that period begins before the oldest event the database keeps: Inlet never compares
with a period it only partly remembers, which is why a young database shows few changes.

- **Active in the last hour, yesterday, today so far, weekly and monthly.** Installations
  (or user IDs) with at least one event in the last 60 minutes, on yesterday, today, the 7
  days and the 30 days ending today. These follow now, not the range. An event sent by a
  backend (platform `server`) never makes anyone active, and neither the database's test
  installation nor a "server installation" (events that carry only a user ID) ever counts.
  Today so far is compared with yesterday up to the same time.
- **Stickiness.** The average daily active count over the last 30 days divided by the
  monthly one: how many of the month's users come on a given day.
- **New installations.** Installations first seen in the range, filtered by where they were
  installed (their first app and platform). Installations whose app could not
  keep its identity (a private window) are left out, since each visit would look new.
- **Sessions.** Distinct sessions that sent `app_started` in the range, each counted on the day
  and app version of its first `app_started`. Inlet does not guess sessions from gaps between
  events: with the SDK's standard events turned off there are none, and the Overview says so
  in a notice above the figures.
- **D1, D7, D30.** Of the installations installed in the range whose first, seventh or
  thirtieth day after installing has already ended, the share that started the app on that
  day. A young installation is not counted as lost before its day has passed, so D30 over the
  last 30 days is always empty: widen the range to read it.
- **Crash-free sessions.** Of the sessions whose app started with a crash module enabled, the
  share that did not end in a crash, with the number of sessions it counts.

**The chart** shows daily active installations (or user IDs) over the range, with a dashed
line on the day each app version was first seen; its table below holds every value.

**App version, platform and country** show the installations active in the last 7 days, each
counted once by its latest value, so the shares add up to 100%.

**Top events** are the ten with the most occurrences in the last 24 hours, hidden events left
out, from the catalog's figures (at most five minutes old). Each opens its chart in Events.

**Crash-free sessions by app version** shows the five versions with the most sessions. A
session is flagged crashed when the SDK's crash module reports a crash for it, even if that
report arrives days later, on the next launch. A version reads **Not measured** when none of
its sessions started with a crash module enabled: its sessions would otherwise all look
crash-free. In a browser this also happens when none of the page's scripts lies within the
crash module's `appRoots`, the fix being to set them (see the SDK's README). Below 100 sessions
the figure is marked **Low confidence**. The **Sessions** column counts the sessions that reported a
crash module, so a version not measured shows **—** there rather than 0.

A database that has received no event yet says so and links to **Collect**.

### Events and trends

**Insights → Events** lists every event name the database has received, with its category,
its description, when it was last seen and its events, installations and user IDs in the
last 24 hours. Those figures are recomputed every five minutes, and the list says as of when.
Search matches any part of a name or a description, whatever its case; the category chips
narrow the list; **Show hidden** brings back the events your team hid. Standard events
(`app_installed`, `app_started` and the others the SDK sends) come with a description of the
platform's.

**The Lexicon.** Open an event's details (the ⓘ button) to read its params, with the types
they have been seen with and their ten most frequent values over the last seven days. A
Creator writes what the event and each param mean; those descriptions are what an AI agent
reads before it queries, so a few words there save wrong answers later. **Hide** takes an
event out of the list and the pickers without touching its data. An Admin can also **Block**
a name, which refuses its new events from the next batch while keeping what is stored (the
way to stop a flood of a name you never meant to send), or **Delete** it, typing its name:
every stored event of it becomes unreadable at once and the name frees its place among the
database's 500. Its events are removed from the event store in the background, and from its
files on disk within your operator's erasure bound (30 days by default). If an app sends it again, it comes back as a new event. Standard events can
be neither blocked nor deleted.

**Reading a chart.** Click an event's name to chart it: unique installations per day over
the last 30 days, today included. Each point is one period of the reporting timezone, and a
unique count counts an installation once per period, so a weekly chart counts an
installation active on three days of a week once, not three times. The period still under
way is drawn dashed with a hollow point, because its number will still grow; so is a period
the data only partly covers. Days before the oldest event the database keeps are shaded, with a note saying from
when events are kept: an empty stretch there means no data, not no activity. Below the chart,
a table gives every value per period.

**Building a chart.** Up to five series, each an event (or *Any event*, every event of a
device that is not sent from a backend), a metric (events, unique installations, unique user
IDs, or events per installation) and its own filters; filters under *Filters on every series*
apply to all of them. Filters on the same field widen (`1.4.0` or `1.3.2`), filters on
different fields narrow (`1.4.0` and `iOS`); the value box suggests the values the database
holds. Choose the range and the interval (hours for up to seven days, days, ISO weeks, months
or years). The address holds the whole chart: bookmark it, or paste it to a teammate, and it
opens the same. **Export CSV** or **Export JSON** saves one row per period and series, the
numbers the chart shows.

**Splits and the experiment readout.** With a single series, **Split by** draws a line for
each value of a dimension, an experiment or a param: the ten largest over the range, then
*Other* for the rest, counted as one group so an installation seen on two of those versions
counts once, and *None* for events without a value. Split by app version to compare
releases. To read an A/B test, split by **Experiment** and type its key, the one your app
passes to `setExperiment('checkout', 'B')`: each variant gets its line, and choosing the
metric *Unique user IDs* or adding a filter on the outcome event answers "how many in B
did it". That split only describes: an [experiment](#experiments) says whether the difference means
anything.

When a chart, a funnel or a cohort says every query slot is busy, the server is answering other
queries; try again in a few seconds. When it says the query took too long or needed too much
memory, choose a shorter range or a coarser interval.

### Funnels

**Insights → Funnels** answers "of the people who start onboarding, how many finish, where do
the others stop, and is it getting better?" The list shows each saved funnel with its steps,
mode and window. A Creator or Admin creates, edits and deletes funnels; a Viewer opens and runs
them, and may change one to try a variation without saving it.

**Building one.** **Create a funnel**, then pick an event for each step, in order — two to ten
steps, each with optional filters (only the `pro` plan, only version 1.5.0) and a label for the
chart. Say, "Onboarding": `app_installed`, `signup_completed`, `first_project_created`. Then:

- **Mode.** *Closed* (the default) counts only people who start at step 1. *Open* lets people
  enter at whichever step they reach first, which suits a flow people can join halfway, such as
  a checkout reachable from several screens.
- **Window**, the conversion window. How long after entering someone may take to finish, from one minute to 90 days,
  seven days by default. It is counted from the moment they entered, not from the previous step:
  with seven days, someone who starts on Monday must reach the last step by the next Monday.
- **Count.** Installations (the default) or user IDs. A user-ID funnel ignores events without a
  user ID, so a step such as `app_installed`, which the SDK sends before anyone signs in, is
  often empty; the editor says so.
- **Filters on every step**, and **Split by** a dimension, an experiment or a param.

Name it and **Save**; the range and view you were looking at become its defaults.

**How a step counts.** Someone enters at their first `app_installed` in the range. They reach
`signup_completed` with the first one after that, within the window, then
`first_project_created` with the first one after the signup, still within the window of their
entry. Other events in between do not matter. A `signup_completed` that happened before the
install does not count, and a step completed after the end of the range still counts if it is
within the window, so the last days of a range are not unfairly low. A backend's events (platform
`server`) count as steps of the installation or user they name.

**The steps view** draws one bar per step with how many reached it, their share of everyone who
entered and of the previous step, and the median time between steps beside each gap; the table
under it gives the same numbers with the mean times and how many dropped at each step. In an open
funnel each step also says how many entered there; its conversion from the previous step counts
only the people who came from that step, and someone who enters at the last step is not a
conversion.

**See who dropped.** Each step's "See who dropped" opens the installations (or user IDs) that
reached it and not the next, 50 at a time, each with its platform, app version and last seen, and
a mark when crash reports or feedback carry its IDs. Each links to its profile under **Users**,
where the crashes and the feedback are one click away. The list keeps the moment you opened it, so
events arriving while you page through it never move someone from one page to another.

**The trend view.** Switch **View** to a trend by day, week or month to read conversion per entry
period: everyone who entered in week 38 is followed through the funnel, and so on for each week.
Show the overall conversion, every step, or one. Someone who starts twice, in two weeks, counts in
both weeks, which is why the page says "Each week counts the installations that entered that
week, so the weeks need not add up to the whole range." A period is **incomplete** — a dashed
line with a hollow point, and "(incomplete)" in the table — while its entries' window is still
open: with a seven-day window, last week's entrants may still convert until seven days after the
week ends. Do not read a dip in the last points as a decline until they are complete. A period nobody
entered has no conversion at all: the chart leaves a gap there and its table shows **—**, never
0%.

A trend over many months reads a lot of events, so it may take a while; the page shows how long
it has been running. It has its own time limit, two minutes by default, and does not hold up your
other charts. A long range that needs more memory than one query is allowed spills to the event
store's disk and answers more slowly rather than failing; cohorts do the same. If it runs out of
time, choose a shorter range or a coarser interval.

**Experiments.** Split by an experiment key to read conversion per variant, taken from each
person's entering event. The page labels it descriptive: it reports what happened in each
variant, everyone in the range included, and gives no verdict. An [experiment](#experiments)
counts only whoever was followed for its whole window, so its figures differ.

**Export** downloads the result as CSV or JSON. Every answer says which dates it covers; a range
that starts before the oldest event kept covers what is kept, and says so. If an event a saved
funnel uses is deleted, that step shows no one and the page says why.

### Cohorts

**Insights → Cohorts** answers "of the people who installed in a given week, how many came back
the week after, and the week after that?" The list shows each saved cohort with its start,
return, period and counting unit. A Creator or Admin creates, edits and deletes cohorts; a Viewer
opens and runs them, and may change one to read it another way without saving it.

**The standard Retention cohort** comes first, with a lock. Every analytics database has it:
installations grouped by the week they installed, and the share that started the app
(`app_started`) in each following week. It cannot be edited or deleted — so that everyone reading
"retention" in Inlet, and the D1, D7 and D30 of the Overview, which are the same computation by
day, means the same thing — but you can switch it to days, months or years, change its range or
narrow it to a platform, and read the result without saving anything.

**Reading the table.** Each row is a cohort: the period in which its members started (a week is
labelled `2026-W38`, "from" its Monday), and its **size**, period 0, which is always 100%. Then one
cell per later period: *Week 1* is the week after the cohort's week, *Week 2* the one after that,
and so on, in the database's reporting timezone. A cell shows the share of the cohort that did
the return event in that period; hover over it or focus it with the keyboard for the number of
people. The darker the cell, the larger the share. Periods are calendar periods, not rolling
days: someone who installs on a Sunday and comes back on Monday has come back in week 1.

- A cell marked **\*** is **incomplete**: its period has not ended, so more people may still come
  back. The newest cells of every row are incomplete; do not read them as a drop.
- A cell marked **†** is **not fully covered**: its period begins before the oldest event the
  database keeps, so returns before that day are no longer known and the cell reads low. This
  happens once the storage window has moved past a cohort's first weeks.
- A cell left **empty** is a period that has not begun.
- The **summary row** on top gives, for each period, the people who came back divided by the size
  of the cohorts whose period has ended and is fully covered. Young cohorts, whose week 3 has not
  happened yet, are left out of week 3's figure rather than counted as people who never came back.
  Where no cohort's period has ended yet, the summary shows the incomplete value, marked **\***.

The table shows at most 60 cohorts by day, 52 by week, 36 by month and 10 by year; a longer range
shows the newest and says that the oldest are left out.

**Building one.** **Create a cohort**, then choose:

- **Start**: *the install* (installations only), *the first event* of any name, or *a named
  event*, with optional filters. Say, "Buyers who buy again": start `purchase_completed`.
- **Return**: *any event* (anything the app itself sends, not a backend's events) or *a named
  event* with optional filters: `purchase_completed` again.
- **By**: day, week, month or year — month for purchases.
- **Count**: installations (the default) or user IDs.
- **Who is in the cohort**: population filters on the platform, app, app version,
  country, attribution, install attribution or an experiment. They test each person at their
  start — for the install, the platform and version they installed on; for an event, those of the
  occurrence that started them — and never their returns: a cohort of iOS installs counts their
  returns on the web too.
- **Start periods**: the last 12 periods by default, or a preset or dates.

Name it and **Save**; the range you chose becomes its default.

**Who is a member.** Without filters on the start, a person's start is the first time they ever
did it: Inlet remembers each installation's install and the first time it did each event, even
after the events of that day have been deleted to keep storage bounded, so a cohort's members do
not change as time passes. Someone whose first purchase was before the range is in no row of it.
With filters on the start ("the first purchase over €100"), Inlet can only look among the events it
still keeps, so the page says that membership may change as older events are removed.

**What does not count.** Installations whose storage the browser would not keep (a private window)
are in no cohort of installations, since each visit would look like a new install; nor are a
backend's server installations or the test installation. A cohort of user IDs counts a signed-in
user's events from a private window and from a backend, since the user ID is what recognises them. **On the web**, browsers clear storage anyway — Safari
after seven days without a visit — so a returning visitor can look like a new installation, and
retention beyond a week reads lower than it is. The page says so. If your users sign in, count user
IDs: a user ID stays the same across browsers and reinstalls.

**Export** downloads the table as CSV or JSON: the summary first, then each cohort, one row per
period, period 0 being the size. If an event a saved cohort uses is deleted, the page says so and
that start or return has no one.

### Users and profiles

Support gets a message from a user, with the user ID your app gave them, or an installation
ID from a crash report. **Users** finds everything the database knows about them.

**Searching.** Paste an installation ID or a user ID into the search box. You can also type
the start of either, at least six characters; with fewer, only exact IDs match (a short user
ID such as `u1` is still found), and the page says so. A user ID lists the user and every
installation it was seen on. Without a search, the page lists the installations seen most
recently, newest first, 50 a page, and the filters narrow them to a platform, an app version
or a country, as each installation last reported.

Two kinds of installation appear there. A **device** installation is an installation as defined
above. A **server** installation, marked *server*, is the one
Inlet makes for events your backend sends with a user ID and no installation ID; its last-seen
time is its last event. An installation marked *ephemeral* could not keep its ID (a private
window, blocked storage), so it lasts only as long as that page or process. The test
installation of **Send a test event** is never listed.

**An installation's profile** shows:

- **The header**: its ID, its current user ID, when it was installed (the time of its first
  event, which never moves), first and last seen, and its last event of any kind.
- **Context**: what its latest event said, platform and version, runtime, app and app version,
  locale, country, attribution and experiments, and its install attribution, the
  first attribution it ever reported.
- **Identity history**: every user ID it carried, the current one first, each with when it was
  first and last seen on it. A shared tablet shows several; a user who signed out and in again
  shows one.
- **Activity**: its events, its sessions (each launch or return after 30 minutes away starts
  one) and its active days, counted from its events, with a calendar of the days it was active
  over the storage window. **Active days as a list** gives the same days as text.
- **Events**: its events newest first, 50 a page (**Older** and **Newer**), grouped by session,
  so you can read what happened in the session that ended in a crash. Click an event for its
  params and context. Filter by an event name or a date range.
- **Crash groups** and **Feedback**: the crash groups whose reports carry its installation ID
  or one of its user IDs, with how many reports and when the last arrived, and the
  submissions carrying them, with the first thing the person wrote. Each opens the crash group
  or the submission. You see only what the crash and feedback databases you can read hold: a
  database you have no access to adds nothing, and says nothing about itself.
- **Export** downloads the whole profile as a JSON file: the installation record, its user IDs,
  the first time it sent each event, and every stored event. That is what you send someone who
  asks for the data you hold about them.

**A user's profile** lists the installations the user ID was seen on, each with its platform,
app version, country and last seen, the totals of the events carrying the user ID, their
calendar and feed, and the crash groups and submissions carrying the user ID or one of those
installations' IDs. A user ID and an installation are never merged into one person: the same
user on a phone and a laptop is one user ID and two installations.

A profile lasts as long as its installation's record, and its events as long as the storage
window keeps them: an installation that stopped sending events long ago disappears with them.
Everything here needs only the Viewer role.

**The Usage profile link.** A crash report carrying an installation ID (open a report in a
crash group) and a feedback submission carrying one both show a **Usage profile** link when an
analytics database of the same project holds that installation and you can read it. It opens
that installation's profile, where the feed shows what the person did just before. When several
of your analytics databases hold it, there is one link per database, named after it. The link is
left out when no analytics database holds the installation, when you cannot read the one that
does, and while the event store is unreachable; the report or the submission opens as usual
either way.

### Settings

- **General**: rename it; read the reporting timezone; switch **country derivation**, on by
  default, which gives each event received afterwards the country its request came from and
  never stores the address (only an Admin can change it); and delete the database, typing
  its name. Deletion states how many events, installations, user IDs, funnels and cohorts go
  with it, and takes effect at once whatever the size. The dialog offers **export every stored
  event** first: a newline-delimited JSON file of every event the database holds, one per line.
  It holds the events, and not the installation records and first occurrences derived from
  them; a profile's **Export** carries those for one installation or user.
- **Storage**: what the database keeps, what it uses, and its data health (Admins see the
  settings; everyone sees data health). Erasing a person's data is not here but in the project's
  settings: see [Honouring an erasure request](#honouring-an-erasure-request). See [Keeping storage bounded](#keeping-storage-bounded)
  and [Data health and incidents](#data-health-and-incidents) below.
- **Notifications**: the shared Slack panel. An analytics database announces data-health
  incidents, their opening and their resolution, and four messages of its
  [experiments](#experiments): a verdict, a failed check, a harmed guardrail, and a run ended by
  a publication or by its longest duration. Each kind is switched by itself. None carries a figure of an
  experiment, and there is no content level to choose; the test message is an example incident.
- **Access**: members and invitations for this database alone, as for any other.

When the event store is unreachable, the database's page says so in one sentence; its
settings and data health still open.

### Keeping storage bounded

**Settings → Storage** says how much the database holds and keeps it within what your machine
can store. Three settings decide what is kept:

- **Maximum age**: 13 months (395 days) by default, from 7 days to 25 months.
- **Maximum events**: 500 million by default, from 100,000 to 10 billion.
- **Lateness window**: how late an event may arrive, 30 days by default, from 1 to 90, never
  longer than the maximum age.

Your operator may have changed a default or a bound; the panel shows the ones in force beside
each field. Below them, **Usage** shows events a day (the average of the last seven days, and
each of the last 30 under "Events a day over the last 30 days"), the events kept and the oldest
week kept, the disk this database uses in the event store, the disk of the whole event store and
of PostgreSQL, which limit binds now and how many days of events the settings keep at your
volume. **Recommendations** say, from your measured volume and disk per event, how many days the
cap keeps, what keeping 30, 90 or 395 days would need, and warn when the cap is too small to
honour or keeps fewer days than the lateness window.

For example, at 10,000,000 events a day the default cap of 500 million events keeps between 43
and 50 days, and keeping 13 months needs a cap of about 4.1 billion events and about 205 GB. Short
of disk, lower the cap: **Save** first states what the change removes ("This removes about
14,200,000 events recorded before September 17. Charts and funnels then start on that day;
cohorts keep their members and lose the returns before it.") and asks you to type the
database's name. The hourly retention pass then drops the older weeks, within the hour, and the
panel shows the space returned. Raising a limit keeps more from then on; it never brings back
what was removed, and the panel says so before you save.

Retention removes **whole weeks** of the reporting timezone, so events up to a week older than
the maximum age may remain, the events kept under a binding cap vary by up to a week of volume,
and the current and previous weeks are always kept, whatever the cap. Once a week is dropped,
an event dated before the oldest week kept is refused as too old, even within the lateness
window, so nothing recreates it. Once a day the server also forgets installations that sent
nothing within the maximum age: their records, identity links and first occurrences.

### Data health and incidents

**Data health**, at the bottom of Settings → Storage, lists what the database refused or
removed over the last 24 hours and 7 days, and why: events over a rate limit, too old, too
large, beyond the event-name limit or the hourly allowance of new names, blocked, invalid, with
an unknown field or without an identity; events removed by the cap; values truncated, param keys
and categories dropped, placeholder user IDs dropped, timestamps corrected; duplicates received
and events stored. The counts match what each batch answered, and are written every ten seconds.

When the database loses data for one reason, the server opens an **incident**, listed under
data health, and, with Slack notifications on, sends one message when it opens and one when it
resolves:

- **Storage cap reached**: the cap removed a week younger than the maximum age. Further
  removals while it is open send nothing. It resolves when you change the storage settings, or
  after 14 days without such a removal.
- **Storage cap exceeded**: even the current and previous weeks, always kept, hold more than
  the cap. Events are still collected. It resolves once the cap can be met.
- **Rate limited**: more than 1,000 events refused for rate limits within an hour.
- **Event-name limit** and **too many new event names**: an event refused for either.
- **Invalid events**: more than 10% of an hour of at least 1,000 events invalid.

The last four resolve after 24 hours without recurrence. A message names the database and the
incident with its figures ("Checkout app is rate limited: 12,480 events are refused in the last
hour."), links to Settings → Storage, and says when it resolves how long it lasted and how many
events it affected. It never carries an installation ID, a user ID, a session ID, an event
name, a param, an attribution or an experiment variant.

### Experiments

You have published a split, say "Paywall copy": half see `control`, half `annual_first`. A funnel
split by the experiment shows two percentages, and whoever looks at them every morning until one
looks better will far too often see a difference where there is none. An **experiment** answers properly: it
follows each installation (or person) for the same length of time, checks that the variants got the
shares they should have, and says whether one is better, or that nobody can tell yet. It needs
Remote Config and analytics in your app, and no new release of it.

Experiments is a panel of **Insights** in the analytics database. A Viewer reads; a Creator or
Admin creates, starts and decides.

**1. Create it.** On the split, press **Measure this split**. Then say:

- **What should get better**, the one primary metric: did an event (subscribed), finished a funnel,
  came back, how many, how much (with a cap), or crash-free. And **how much would matter**: "a fifth
  more" means you would not care about less.
- **Who counts, from when.** Without more, whoever received the variant. If the change is on a
  screen not everybody opens, name an **activation event** (`paywall_viewed`), which must happen as
  often with every variant. The **window** is how long each one is followed, 7 days by default.
- **What must not get worse**: guardrails. Crash-free is there from the start where your app
  reports it. Secondary metrics are to understand, not to decide.

The plan answers beside it: how many each variant needs, and about how many days. Past 90 days the
experiment cannot answer your question; ask for a larger difference, a metric more people reach,
fewer variants or a wider population. Without past data you give the figures yourself, and the plan
is marked as a guess.

A test your application assigns itself works too: report it with
[`setExperiment`](../packages/sdk/README.md#attribution-experiments-and-the-user-id), and give the
key, the variants and their weights.

**2. Start it.** What decides is now fixed, so that nobody picks the rule after seeing the data. A
change of the split's variants, weights or key, removing it, or unpublishing the config **ends the
run**; the publish review says so first. A change of what a variant gives marks the chart, and asks
for a new run.

**End** stops a run by hand: nobody new is enrolled, those enrolled already are followed until their
window closes, and the results go on until then. The split goes on too, and everybody keeps their
variant. You may then decide, or start a new run; each run keeps its own figures and its decision.

**Reshuffle** draws everybody anew, under a **new experiment key**. Do it before a new run when many
people have already lived with their variant, or when you change the primary metric after seeing
another, since the same people would show the same chance again. The start dialog recommends it in
both cases. The new key matters: every device then waits alike for its new answer, where under the
old one those whose variant did not change would be counted sooner. It is written in the config
draft: review it, publish it, then start. It needs Creator or Admin of the config database too. A
test your application assigns itself is drawn anew there, under another key.

**3. Look whenever you like.** Results are computed each hour. The range they show holds however
often you look, so there is no harm in looking every day. Only those followed for the whole window
count. Read the sentence at the top:

| It says | It means | What to do |
| --- | --- | --- |
| **Better** | The variant is better than control, by somewhere within the range given. "Less than a week of people" warns that weekdays and weekends differ | Decide: ship it, once a week has passed and no guardrail is harmed |
| **Worse** | It does harm, by somewhere within the range | Decide: keep control |
| **No difference that matters** | If there is a difference, it is smaller than what you said would matter | Decide: keep the cheaper or simpler one |
| **Too early to tell** | Nobody can say yet. This is an answer | Wait, and come back when it says. Past the planned number with nothing showing, half as many people again usually settle it |
| **Could not tell** | Nobody is followed any more, and it is still open | Keep what you have, or run again asking for a larger difference |
| **No verdict** | Fewer than 100 followed in a variant, or too few who did and did not | Wait; there are only counts |
| **Do not read this result** | The variants did not receive the shares their weights say, so people are missing from one | Read the causes listed, fix, and start a new run |

A verdict may add that it **harms** a guardrail: "Better, and it harms crash-free use". Read that
before shipping. "No harm seen" is not "safe".

**4. Decide.** Ship a variant, keep control, or no conclusion, with a line of reason. The verdict and
the figures of that moment are kept with it; a decision against the verdict, or before one, is allowed
and marked. **Shipping publishes nothing**: it puts the variant at 100% in the config draft, for you
to review and publish. Later, give the parameter the winning value as its default and delete the
split; the list reminds you after 30 days.

**Archive** hides an experiment that is not running from the list and deletes nothing: switch the
list to **Archived** to find it, and take it out again. **Delete** is for good: its runs, results
and decisions go, and the events and the split stay.

The list keeps every experiment, its hypothesis, verdict, decision and reason, to search and export:
it is what the team has learnt. Slack can announce a verdict, a failed check, a harmed guardrail and
a run ended by a publication or by its
longest duration, without a figure. People who refused analytics received a variant and
are not counted. An agent does all of this through the [MCP tools](MCP.md#experiment-tools).

## Config databases

A config database is remote configuration for one product: the switches, limits, copy and
settings its apps read, changed from Inlet without shipping a release. It holds
**parameters**, each a value with a default, and **conditions** (a version range, a platform,
a country, a percentage of installations, a list of user IDs) that decide who gets another
value. You edit a **draft**, review what it changes, and **publish** it as a numbered
**version**. Your apps fetch the values the active version resolves for them through the SDK
(`inlet-sdk/config`) and apply them at their next launch, so a screen never changes under a
user; a parameter marked **live**, such as a kill switch, applies as soon as it is fetched.
Apps receive values only, never the rules. **Targeting is not access control**: anyone with
your publishable key can ask for the values of any user, so never put a secret in a parameter.

A config database needs nothing beyond PostgreSQL. Environments are projects: keep a staging
config in a staging project, and move it to production by export and import
([below](#moving-a-config-from-staging-to-production)).

- [Your first config in ten minutes](#your-first-config-in-ten-minutes)
- [How a config is built](#how-a-config-is-built)
- [Creating a config database](#creating-a-config-database)
- [Editing parameters and conditions](#editing-parameters-and-conditions)
- [Previewing a change](#previewing-a-change)
- [Publishing](#publishing)
- [Reading the history](#reading-the-history), [Rolling back](#rolling-back), [Unpublishing](#unpublishing)
- [Moving a config from staging to production](#moving-a-config-from-staging-to-production)
- [Integrating your app](#integrating-your-app)
- [When apps see a change](#when-apps-see-a-change)
- [Reading reach: fetches, not devices](#reading-reach-fetches-not-devices)
- [Erasure in a config database](#erasure-in-a-config-database)
- [Settings](#settings-1)

### Your first config in ten minutes

From nothing to a value your app fetched, in a browser page:

1. On a project page, under **Config databases**, choose **New config database**, name it
   ("Mobile app") and **Create**. It opens on **Parameters**.
2. **Add a parameter**: key `new_checkout`, type **Boolean**, and turn **Default value** on.
   **Save**. The header now says "1 change not published".
3. **Publish**, read the review (one parameter added), and choose **Publish version 1**.
4. If the project has no publishable key yet, create one: the project's **API keys** tab,
   **New key**, type **Publishable client key**, a label, **Create key**. It is safe to ship in
   an app. (Only a project Admin lists and creates keys.)
5. Open the database's **Integrate** tab. Save **Defaults for your code** as
   `inlet-config-defaults.ts` beside your code, and copy the **Browser** snippet: it has your
   deployment's address, the key and the database ID filled in.
6. Install the SDK (below) and put the snippet in your page's code, where your bundler
   (Vite, webpack…) resolves `inlet-sdk`; it uses top-level `await`, so it runs as a module,
   and calls your own `showNewCheckout`. It initialises the config module, awaits `ready()`
   (true once the first fetch's values are active) and reads `client.get('new_checkout')`:
   `true`, from version 1, as `client.getDetails('new_checkout')` confirms with
   `source: "remote"` and `version: 1`.

The config module ships in `inlet-sdk` 0.4.0 or later (`npm install inlet-sdk`).

Now turn the default off and publish version 2. A running app does not change under its
user: it fetches version 2 within its refresh interval (60 minutes by default) and applies it
at its next launch ([When apps see a change](#when-apps-see-a-change)). To see it at once while
you try this, call `await client.refresh({ activate: true })`. [The SDK
README](../packages/sdk/README.md#remote-config) has every runtime and option.

### How a config is built

If you have never used remote configuration, this is the whole model.

- **Parameters** are the values your app reads: a key (`new_checkout`), a type (string,
  number, boolean or JSON) and a **default**, the value everyone gets unless a condition says
  otherwise. A parameter can be marked **live**, which makes a running app apply a change as
  soon as it fetches it (a kill switch); other changes wait for the app's next launch.
- **Conditions** are named tests on what the app says about itself when it fetches: its
  version, platform, locale, country, user ID, installation, custom attributes, or a
  percentage of installations or users. A **match** condition is true when all its rules
  are. A parameter can hold one value per condition ("Beta testers → true").
- **The first true condition wins.** Conditions are in one priority order, the first the
  highest. For each parameter, the app gets the value of the first condition, in that order,
  that is true for it and under which the parameter holds a value; if there is none, the
  default. Put the narrow condition (a beta list) above the broad one (a 10% rollout).
- **Splits** are conditions that divide their population among two to five **variants** by
  weight, for an experiment: 50% `control`, 50% `annual_first`. A parameter holds a value per
  variant it wants to change; the control variant usually holds none, so control users get
  whatever they would have got without the split. With the analytics module enabled, the
  variant an app is in is recorded on its analytics events.
- **Percentages only grow the way you expect.** Each installation or user falls in a fixed
  bucket for each condition, so raising a rollout from 10% to 50% keeps every one of the
  first 10% and adds more, and lowering it removes only those above the new figure.
  **Reshuffle** draws new buckets: a different 10%.
- **The in-app defaults** are the values your own code passes to the SDK. The app uses them
  before its first fetch, offline, when nothing is published, and when a remote value has the
  wrong type, so an app is never without a value. The Integrate tab gives the active version's
  defaults as TypeScript, to keep them in step.
- **The draft** is where all of this is edited. Every change is saved and gives the draft a
  new revision; nothing reaches an app until the draft is published as a version. While you
  edit, Inlet lists what would stop the draft from publishing (a value that fails its schema,
  weights that do not add up to 100%) and warns about changes that would send apps to their
  in-app defaults (a parameter removed, or its type changed).
- **Versions never change.** Publishing, rolling back and unpublishing are recorded in the
  history, which only grows; a rollback publishes a new version equal to an old one.
- **Targeting is not access control.** Conditions decide what an app receives, not what a
  user may do: anyone with your publishable key can ask for the values of any user ID. Never
  put a secret in a parameter, and never rely on a condition to protect a feature.

Everything below is also in the API ([API.md](API.md#config-databases)) and over MCP
([MCP.md](MCP.md#remote-config-tools)).

### Creating a config database

On the project page, under **Config databases**, choose **New config database** and name it
after the product ("Mobile app"). One database serves every app of that product; the
project's publishable key will fetch from it with no new credential. It opens on
**Parameters**. It starts with an empty draft and nothing published, so an app that fetches
from it uses the defaults in its own code.

The switcher at the top of every database page lists config databases beside the project's
other databases, so you can move between them without going back to the project.

### Editing parameters and conditions

The **Parameters** tab is the draft. Its header says how many changes the draft holds that
are not published ("3 changes not published", or "No unpublished changes"), whether it
differs from the active version, and whether your last change was saved ("Saving…",
"Saved", or "Not saved" when it failed: the editor stays open with your edit, so you can fix
it and save again). Every change you save is one small save of that parameter or condition,
so two people editing different parameters never overwrite each other. A switch moves
between the **Parameters** view and the **Conditions** view. A Viewer sees everything, and
can preview, but is offered no control that changes anything.

**A parameter.** Choose **New parameter** (or **Add a parameter** in a new database) and fill in:

1. **Key**, the name your code reads: a letter first, then letters, digits, `_`, `.` or `-`
   (`new_checkout`). A key that breaks the rule, or one already used, is refused as you type.
2. **Type**: String, Number, Boolean or JSON. Changing it resets the values to the new type.
3. **Description** (optional): for your team; apps never receive it.
4. **Live**: turn it on for a kill switch, so a running app applies a change as soon as it
   fetches it rather than at its next launch.
5. **Default value**: what every app gets unless a condition gives it another. A JSON value is
   typed in a text box that checks it as you type and names the line and column of a mistake;
   **Format** indents it. A JSON parameter may also have a **Schema** (JSON Schema 2020-12)
   that its values must pass to be published.
6. **Conditional values**: choose **Add a value under…** and a condition (for a split, one of
   its variants), then set the value apps get when that condition is the first true one.
   Remove one with its ✕.

**Save** stores it in the draft. Changing the key renames the parameter: the new key is saved
and the old one deleted, and the parameter moves to the end of the list. If the deletion fails,
both keys are listed until you choose **Save** again. The list then shows each parameter's key, type, a **Live**
badge, the description, the default on one line, and one chip per conditional value in
priority order: "Beta testers → true", "Paywall copy: annual_first → {…}". Search by key or
description. If something would stop the draft from publishing (a value failing its schema,
a value under a condition that no longer exists), it is shown under the parameter, and in its
editor beside the value concerned. **Delete parameter** in the editor removes it, after asking.

**A condition.** In the Conditions view, choose **New condition**, name it, and choose its
kind:

- A **match** condition is true when every one of its rules is true. Each rule is an
  attribute (app version, platform, country, user ID, a custom attribute your app sends as
  `attributes.plan`…), an operator the attribute accepts, and a value. The editor writes the
  rule back in words so you can check it: "App version is 1.4.0 or later", "Platform is one
  of iOS or Android", "10.00% of installations", "User ID is one of 40 values (…)".
  - For **is one of** and **is none of**, paste the values one per line; blank lines, spaces
    around a value and repeated values are dropped, and the editor counts what is left (at
    most 1,000).
  - A **percentage** is typed with two decimals (12.50) and counts installations or users.
  - A rule on **the time** takes a date and time in your time zone.
  - Under a rule on a user ID or an installation ID the editor reminds you: **Targeting is
    not access control. Anyone with your publishable key can ask for the values of any
    user.**
- A **split** divides the apps that pass its population rules (none means everyone) among
  two to five variants by weight, typed as percentages with two decimals that must add up to
  100.00% (the editor shows what remains). It has an **experiment key** your analytics sees,
  and counts installations or users.

The list shows the conditions in **priority order**, highest first, each with its kind, its
rules in words, how many parameters use it, and **Unused** when none does. Change the order by
dragging a row, or with **Move up** and **Move down** (reachable with Tab and Enter; a screen
reader announces the new position). Once apps fetch, each condition also shows its share of
the last day's fetches, "fewer than 10 fetches" when so few matched, "withheld" when the
number would give away a day with fewer than 10, or "matched no fetch";
these count fetches, not devices.

- **Reshuffle** (in a condition's editor) draws new buckets for it: once published, a 10%
  rollout reaches a different 10%, and a split assigns its variants afresh. It asks first.
- **Delete** lists the parameters whose values under the condition go with it, then asks.

### Previewing a change

**Preview as** (in the header) shows what one app would receive, before anything is
published. Fill in what you know about the app: platform, app version and build, OS version,
locale, country, user ID, installation ID, and custom attributes (a key, a type and a value
each). Leave the rest empty, as an app that does not send it. Choose the source (**the
draft**, **the active version** or **a version** by number) and **Preview**. You see:

- each parameter's value, and where it came from: the condition (and variant) that gave it,
  or "The default";
- each condition, **True** or **False**, and for a false one the first rule that failed, in
  words, or that the app carries no ID for its percentage or split;
- the experiments the app would be in;
- for the draft, anything that could not be evaluated because publishing would refuse it.

A preview is not a fetch: it counts in no reach figure and derives no country (type one in).

### Publishing

**Publish** (in the header, for a Creator or Admin) opens the review of what the draft
changes against the active version: each parameter and condition added, changed or removed,
with its values before and after (JSON indented; a long value folds behind its first line),
whether the priority order changes, and the warnings about apps that would fall back to their
in-app default (a parameter removed, or its type changed). If anything would be refused, it
is listed and the button is disabled until you fix it. Add a note saying why ("10% rollout of
the new checkout"), then choose the button, which names the version it creates: **Publish
version 15**.

Publishing creates the next version (1, 2, 3…), makes it active, and announces it in Slack
when the database's notifications are on: the version, who published it, the note and the
changed keys, never a value. Afterwards the header says **No unpublished changes** and the
draft equals the new active version. **Publish** is offered only while the draft differs from
the active version.

The review publishes exactly what it showed: if someone changed the draft while you read it,
the publish is refused and the review reloads with their change, for you to check again. If
someone published the same draft while your review was open, publishing creates nothing, and
says so; publishing the same revision twice is always harmless.

### Reading the history

The **History** tab lists every publish, rollback and unpublish, newest first, with who did
it (a person, or the label of the key an agent used), when, and the note. Each version shows
what it changed against the version active before it ("Parameters: 1 added, 1 changed."), an
**Active** badge on the one apps receive, and its share of the last 24 hours' fetches, which
count fetches, not devices. An unpublish reads "Unpublished: apps use their in-app defaults",
so the periods when nothing was active are visible. With nothing published the top of the
tab says **Nothing is published. Apps use their in-app defaults.** **Show older activity**
loads the next 50 entries.

Each version offers:

- **View**: its whole template, as text. Versions never change.
- **Compare with…**: what changes from this version to the draft, the active version or
  another version, per parameter and condition, with the values before and after.
- **Export**: its template as JSON, which an import takes back into a draft of this or
  another database, or its defaults as TypeScript or JSON.

**Export the history** at the top downloads every version with its record, the activity and
the draft as one JSON file. A Viewer reads, compares and exports; rolling back, copying and
unpublishing are for a Creator or Admin.

### Rolling back

When a version goes wrong, on an earlier version choose **Roll back to this version**. It
opens a review of what the rollback changes against the active version, with the same
warnings as a publish (a parameter it removes or whose type it changes sends the apps that
read it to their in-app default). Add a note and choose **Roll back to version 12**: this
publishes a *new* version equal to version 12 ("version 16, rolling back to version 12"),
which apps take like any publish. History only grows.

**The draft is not changed**, and the review says so: it may still hold the change you rolled
back, and the Parameters header says the draft differs from the active version. **Copy to
draft** on the version (after confirming) replaces the whole draft with its template, so you
start again from what is live; unpublished changes in the draft are lost.

### Unpublishing

**Unpublish**, at the top of History for a Creator or Admin, switches the whole config off:
type the database's exact name to confirm. Nothing is active from then on, and every app falls
back to its in-app defaults at its next fetch, at once rather than at its next launch. Every
version is kept, and publishing or rolling back puts one back.

### Moving a config from staging to production

Export the staging database's active version as a template (**Export** on the version in
History), import it into the production database's draft, which it replaces, then publish it
there after reading the review against production's active version. Conditions keep their IDs
and buckets, so the same installations are in the same rollout in both. The interface has no
import control: import through the API (`POST …/draft/import`, [API.md](API.md#the-draft)) or
ask an agent (`import_config_template`, [MCP.md](MCP.md#remote-config-tools)).

### Integrating your app

The **Integrate** tab has what a developer needs, filled in for this database:

- the **config database ID** and the project's **publishable keys**, each with a copy button
  (both are safe to ship in an app; create a key on the project page if there is none).
  Listing the project's keys is a project Admin's, so a Creator or Viewer sees the line
  "Publishable keys are managed by a project Admin. Ask one for the key to put in your app."
  instead, and the snippets carry a placeholder key;
- a snippet for each runtime (browser, React Native, Electron main and renderer, Node on a
  server and on a device, and any other runtime with `fetch`), with this deployment's address,
  a key and the ID in place. Each starts with `installationId: false` where the SDK would
  store an installation ID, and turns it on in your consent callback: you decide whether that
  ID needs consent where your users are;
- **Defaults for your code**: the active version's defaults as a TypeScript object with its
  type. Save it as `inlet-config-defaults.ts` and pass it as `defaults`, so the app reads
  sensible values before its first fetch and offline;
- **How values reach your app**: new values apply at the next launch, a live parameter as soon
  as it is fetched, and apps fetch every refresh interval; with the fetches of the last 24
  hours and the share answered from the active version;
- the reminder that **targeting is not access control**: anyone with your publishable key can
  ask for the values of any user, so never put a secret in a value.

Everything the SDK offers, runtime by runtime, is in the
[SDK README's "Remote config"](../packages/sdk/README.md#remote-config).

### When apps see a change

An app fetches at launch and every refresh interval while it runs (Settings → Delivery, 60
minutes by default). It applies a new version's values at its **next launch**, so a screen
never changes under a user, except for **live** parameters, which apply as soon as they are
fetched, and an unpublish, which sends apps to their in-app defaults at their next fetch. So
after a publish, expect running apps to pick it up within one refresh interval and to show it
at their next launch. Watch the new version's share of fetches climb in History.

The refresh interval travels with every answer, so a change to it reaches each app at its
next fetch. Shorter means a publish reaches running apps sooner and costs more fetches: a
fleet of a million installations refreshing hourly makes about five million fetches a day, a
few hundred a second at peak, which one Inlet instance answers from memory. Each app adds up
to 10% of random variation to the interval, so a fleet does not fetch in step. Lower it during
an incident and raise it back afterwards; a live parameter still waits for the next fetch,
only not for the next launch.

### Reading reach: fetches, not devices

Inlet counts, for 30 days, how many **fetches** each version, condition and variant received,
never how many devices: counting devices would mean storing their IDs, and a config fetch
stores nothing about the app that made it. An app fetches at each launch and every refresh
interval, so one device counts many times; read the figures as shares and trends, not as
users. What you get (the History, Integrate and Conditions views; `GET …/reach` in the API,
`get_config_reach` over MCP):

- each version's **share of the last 24 hours' fetches**: after a publish, watch the new
  version's share climb as apps fetch it;
- the share answered from the **active version**, and how many fetches were "not modified";
- each condition's **share of the last day's fetches**, marked when it **matched none** (a
  typo in a list, a version range nobody runs yet);
- refusals by reason (rate limits, malformed requests), in the API and over MCP.

A condition or variant true for 1 to 9 fetches shows **fewer than 10**, never the number, so
that a condition naming one person does not chart that person's use. A figure that would give
such a number away by subtraction is **withheld** too: a split's count on a day one of its
variants had fewer than 10, and a condition's last-day count when one of the two days had
fewer than 10 (it would be the total minus the other day).

### Erasure in a config database

A config database never stores an ID from a fetch. It holds one only where your team wrote it
into a condition, such as a beta list of user IDs. The project's erasure
([Honouring an erasure request](#honouring-an-erasure-request)) covers config databases: it
removes the ID from those rules in the draft and in every version, and the person is answered
by the rewritten rules from the next fetch.

### Settings

- **General.** Rename the database; its ID never changes, so integrated apps keep
  fetching. **Delete** it, which an Admin does by typing its exact name. The dialog says how
  many versions and parameters go, and offers the **history export** first: every version
  with its template, but not the reach counts, the memberships or the notification settings.
  Apps that fetch a deleted database are refused and keep the values they last received;
  unpublish first if they should use their in-app defaults.
- **Delivery.** Two settings an Admin of the database or the project changes; each applies
  to fetches answered from then on and leaves every version as it is.
  - The **refresh interval**: how long a running app waits between fetches
    ([When apps see a change](#when-apps-see-a-change)). 60 minutes by default, from 5 to
    1,440; the operator of your deployment may have changed those bounds, and the page shows
    the ones in force. A value outside them is refused with the bounds named.
  - **Country**: whether each fetch gets the country its request came from, so a condition
    can target it. On by default; the address is used for the lookup and never stored. The
    attribution of the IP-to-country data is shown below the switch.
- **Notifications.** The same Slack settings as every database. A config database
  announces publishes, rollbacks and unpublishes, never a value or a rule, so there is no
  content-level choice. **Send a test message** posts a sample publish.
- **Access.** The same panel as every database: invite someone to this config database
  alone, or give a project member another role here. A Viewer reads and previews, a Creator
  also edits and publishes, an Admin also changes the delivery settings and deletes.

## Email databases

An email database holds the people your product writes to and what each agreed to receive. Create one from
the project page with **New email database**. While it is empty it opens on **People**, where you bring your contacts in; afterwards on
**Messages**. It works at once on a test connection that delivers nothing; **Delivery** takes you from there to
[your first real message](#sending-real-mail). Your backend sends receipts and alerts through it, and you send [newsletters](#publishing-a-newsletter) and [campaigns](#sending-a-campaign). Automatic series come with a later release. [EMAIL.md](EMAIL.md) is the same
for whoever writes the code.

Five words are enough to begin:

| Word | What it is |
| --- | --- |
| **Contact** | One person at one address, with your own facts about them: tags, and attributes such as `plan` |
| **List** | Something a person agrees to receive, such as "Product updates". Unsubscribing leaves one list |
| **Consent** | The proof behind each subscription: where and when the person agreed. Inlet keeps every change |
| **Segment** | A saved question, such as "on the Pro plan, added in the last 30 days", answered each time it is used |
| **Suppression** | An address that must not be written to, whatever the list |

### Your first message in five minutes

1. **Messages → Templates and media → New template.** Choose **Receipt** and press **Create the template**. It is ready to send but for its
   example addresses.
2. Change what you like. The message is beside you as the reader will get it, and the page saves itself.
3. **Send a test** to yourself, then **Publish**. Nothing is sent with a template before it is published.
4. **Messages → Transactional → Send a message.** Type an address and the values, such as the order number. The page of the message follows it until
   it is delivered. On a new email database it goes to the test connection, which delivers nothing: the page says so.
5. **Code samples**, on the same page, has the request your backend sends, with your IDs in it. It runs as it is printed once you have put a secret
   key in `INLET_SECRET_KEY`.

### Writing a message

A template holds the words of a message, one version for each language. Your code names it by its **key**.

| To | Do this |
| --- | --- |
| Add something | **Add a block**: it goes where the cursor is, and cuts a text in two when the cursor is in the middle of one. Enter twice begins another paragraph, and once after a heading |
| Move a block | Drag its handle, press Alt, Shift and an arrow, or open its menu, which also moves it into the callout or the columns above |
| Delete one | Its menu |
| Take something back | **Undo** and **Redo** in the toolbar, or Ctrl or Cmd with Z: what you typed, moved, pasted, deleted or duplicated, saved or not |
| Bring a text from Google Docs, Word or a web page | Paste it into a text. Headings, lists, links, bold and italics come along; colours and fonts do not. A picture of a Google document has to be added from your computer, since its address stops working |
| Add a picture | Paste it, drop it, or choose it from the library. You are asked what it says, for whoever does not see it. **The file becomes public** |
| Write to each person | **Tag** adds their name or an attribute of yours. `{{first_name \| "there"}}` says "there" to whoever has no name |
| Show words to some people only | Select them and press **Condition**, or add a **Condition** block |
| Work in Markdown | **Markdown**, above the body. Nothing is lost between the two |
| Translate | **Add a language** begins with a copy, and **The English one** shows the original beside it. A language without a subject or a body is not sent: its readers get the default |

**It saves itself** a second and a half after you stop, and says so beside the name. Leave the page when you like: what you typed last is saved on the way. When it cannot be, because the network is gone
or your session has ended, a corner of the window says so, what you typed stays on the page, and it is saved by itself once it can be. A mistake is shown at its block, and is saved all the same: it
only stops the publication. If somebody else saved meanwhile, you are told and nothing is lost: compare the two, keep yours as a copy, read theirs, or replace it.

**The preview** is made by the code that sends. See it on a phone, on a dark ground, as plain text, or for one of your contacts. **Checks** lists what would
stop the message and what filters distrust.

**Expected values** are what your code gives with each message. A request without a required one is refused, so nobody receives "Order ,".

**Publish** shows what changes since the version in use. Every version stays under **Versions**, where you can compare and restore one. Under **Details** you
change the name, the format and the key: from the moment the key changes, requests that use the old one are refused, so change your code to the ID first.

### Your brand

**Messages → Templates and media → New brand**: logo, colours for light and dark, type, corners, links and footer, with a message beside them that wears it before you save.
Then choose it on a sender, under **Delivery → Domains and senders**. What is already published keeps its look, and each template offers to take the new one up.

A picture's own page says where it is used. Deleting one that a sent message shows takes it away from the mailboxes too, which the question says.

### Following what was sent

**Messages → Overview** says how much left, what became of it against the days before, who joined and left each list, and first of all what needs you. Each figure says what it is a
figure of. Messages of the test connection are in none of them: **Transactional → Test connection** has those.

**Transactional** has a report for each template and each label. Clicks are counted only for a template that asks for it, under **What is counted**.

**Log** has every message. Look for an address, a user ID or an ID, whole. A message's page says where it stands in words, what it waits for and until when, and what the provider said.
What it said opens on a press, because it is somebody's mail: its pictures load when you ask, and its links do not open. **Cancel it** works until it is handed to the provider.
**Send again** makes a new message; when nobody knows whether the first arrived, you are told that the person may receive it twice.
**Save as a template** makes a draft of a message whose text your code wrote itself, with its values as expected values and none of what this person was sent. Look for a name written in the text
itself: it is copied, and stays when the message is deleted. A message sent with a template has **Open its template** instead.

### Publishing a newsletter

**Messages → Newsletters → New newsletter.** A name, and the address of its pages; the timezone decides what "Thursday at 9:00" means. Creating one creates its list.

1. **Settings** has its sender, its look, its languages and the words of its pages, beside what readers will see. A language you do not translate is said in Inlet's words. **Save** when it is right.
2. **Share** has the address of the subscribe page, and two pieces of code for your own site: a frame that sizes itself, and a plain form. Whoever subscribes is asked to confirm, unless you turned that off on the list.
3. **Write an issue.** The editor is the one of templates. Look at it as a message and **On the web**, read the checks, and **Send a test** to yourself.
4. **Send** or **Schedule**. The button says to how many people: "Schedule for 812 people". If that number changes before you press, nothing leaves and you read the new one.
5. The issue has its page, and is in the archive and the feed, as soon as the first message has left. The page of the newsletter says what each issue did, and what its pages brought.

| To | Do this |
| --- | --- |
| Move a scheduled issue | **Change the time**, or **Back to draft** |
| Change what a scheduled issue says | Type: it is saved beside. Nothing of it leaves until you press **Update the scheduled version** |
| Publish without sending | **Publish it on the web**. You may still send it later |
| Correct an issue that was sent | **Correct its page**. The messages stay as they were, and the page says when it was corrected |
| Keep an issue out of the archive | Switch **Public** off, on its page. It works before and after it is sent. Whoever received it can still open it from their message |
| Greet whoever joins | **Write the welcome message** in the settings, publish it, then switch **Welcome whoever joins** on. Each person receives it once |
| See what leaves on the same day | **Calendar**. It compares lists: two lists may hold the same person |

The figures of the pages count visits and not visitors: Inlet does not know who reads.

### Sending a campaign

**Messages → Campaigns → New campaign.** Say who it is for: a list, narrowed by a segment or tags, without the people you choose to leave out. The number follows as you choose, with who is left out and why. Then write it, and **Send** or **Schedule**.

- **In waves** sends to a few first, such as 5%, then 15%, 30% and everyone left, four hours apart. A wave leaves by itself only while nothing is wrong. Even at once, more than 2,000 people begin with a first tenth.
- **The guard** pauses a campaign when too many messages bounce or are reported as spam, and the page says where they came from. If it was an old import, press **Go on in a copy without them**.
- **Test two versions** sends each to a part of the people; the others receive the better one, which you choose or a rule does. With few people the answer is often "Not enough people to tell", and version A leaves.
- **Set a goal** counts who did something afterwards, such as opening the feature you wrote about. **Hold some people out** sends them nothing, so that you can compare: without it you know who did it after your message, not because of it.
- **Pause**, **Hold the next wave** and **Stop** are on its page. Stopping is for good. Afterwards **Follow it up** writes to those it did not reach, and never twice to the same person without asking you.

**On hold** means that it waits for you, and the page says why: more people than you confirmed, a check that failed, no news from the provider. Read it, put it right, and confirm.

A **service** campaign tells people something about their use of the product, such as an incident or a change of terms, whatever their lists. Only an Admin sends one, and confirms that it promotes nothing.

### Bringing your contacts in

**People → Contacts → Import a CSV**, with the file your former tool exports.

1. Choose the file, or paste the rows, and press **Read the file**. Nothing is written yet.
2. **Say what each column is.** Inlet guesses from the names. A column marked "Not read" is lost, so look at
   each one. The one that matters most says who unsubscribed or bounced: choose **Status** for it.
3. **Say what each status means**, when Inlet does not know the word. You cannot start before. The page shows the words of
   the first thousand lines; add one that comes later under **A word that comes later in the file**.
4. Choose the list to subscribe them to, or nobody, and write **where they agreed**. That sentence stays on each
   person as the proof, so write "Sign-up form of example.com, 2024 to 2026" rather than "import". If you cannot say it, choose
   **Ask each of them to confirm**: you read how many people would receive a message before anything leaves.
5. Start. You can leave the page. At the end you read how many were created, updated and refused, with the line
   and the reason of each refusal.

Nobody who left comes back through an import, and no message is sent unless you ask people to confirm. Import the addresses that bounced or complained
too, from **Suppressions → Import a CSV**. Each file is deleted seven days after its import; its figures stay
under **Past imports**.

You can also add one person with **Add a contact**, or let your backend create them.

### Finding and changing contacts

Search takes any part of an address, a name, a company or a user ID. The filters add to it: a list and a state on
it, a segment, a tag, a language, a suppression, how the contact was added. The filters are in the page's
address, so you can send a view to a colleague; the search is not, since it often holds somebody's address.

Tick contacts, or press **Select all** for everything the filters match on every page, then **Change them**: add or remove tags,
subscribe, take off a list, record that they left, delete. The button names the exact number, "Subscribe 1,203
contacts". If the number changes before you press, nothing happens and you read the new one. Keep the page open while it
runs: it asks before you leave, and stops when you do. If you stop it or the connection drops, it says how far it went, and **Go on** does the rest.

A contact's page shows their fields, their lists with the proof of each, what they received, and what
your other databases hold for the same user ID: crashes, submissions, usage.

### Two ways off a list

| Choose | When | Can you put them back? |
| --- | --- | --- |
| **Take them off** | You added them by mistake | Yes |
| **Record that they left** | They asked you to stop, by phone or by reply | No. Only they can come back |

Inlet remembers who left even after you delete the contact. **Changing a person's address** carries what they
left and complained about to the new one. If somebody else has that address, Inlet names them and changes nothing.

### Lists

**Ask for a confirmation** is on for a new list: the person receives a message and is subscribed when they press Confirm.
Without it you cannot prove that the address belongs to whoever gave it. The message is in Inlet's words, in 18 languages, until you press **Write it** on the list: the
editor is the one of templates, and nobody receives your words before you publish them. **Anyone can join** shows the
list where people choose what they receive. **Also subscribe to** adds new subscribers to other lists.

Deleting a list ends its subscriptions. A list you create later with the same name does not know who left the old one.

### Segments

Pick a field, a condition and a value; the number of contacts follows as you write, with the 25 newest. Rules go in
groups, and each group holds when every rule, or at least one, is true. A mistake is shown at its rule, and never
selects everybody. Rules about clicks and opens know only the people who accepted individual tracking: the editor says how many it
can judge.

A saved segment is a filter of the contacts, and so of an export and of a change to many. If a colleague saves other rules while you
write yours, you are told before either is lost.

### Suppressions

Bounces and complaints are added by themselves, and so are those on your mail provider's own list, which Inlet reads each day. Add an address by hand with a note for your team. An Admin lifts a
suppression; for a bounce or a complaint they type the address again, because writing to it harms the delivery of all
your other mail. The same question offers to remove it from the provider's list, which would refuse it otherwise. Nobody lifts "Left everything" but the person.
People you erased cannot be listed, since only a fingerprint of their address is kept: **Lift one by its address** asks you for it.

### Sending real mail

Open **Delivery**. A list of six steps says what is done and what to do now. You can stop at any step and come back, and
somebody else can go on.

1. **Connect a mail provider.** Choose Amazon SES or Resend. The page says step by step how to make a credential there, with a policy to
   copy where there is one. Paste the credential and connect: Inlet checks it and says in words what the account may do, such
   as "in the sandbox: 200 messages a day, to verified addresses only". Only an Admin does this.
2. **Let news come back.** **Set up events** lists what would be created at the provider, by name, before anything is. If the credential may
   not create it, the same page gives a template or the steps to do it by hand.
3. **Prove that a domain is yours.** Add a name such as `mail.example.com`, and copy each record to your DNS provider with its buttons: that is where
   the domain was bought, or where its site is managed. Every record has a whole name and a short one: if your provider adds the domain itself, paste the
   short one. A DMARC record is proposed with the others when there is none. Inlet looks by itself and the page changes when it finds them. After an hour without
   success, open **What usually goes wrong**.
4. **Create a sender**: the name and address your readers see, and the postal address that marketing messages must show.
5. **Choose what leaves through it.** Until you do, everything still goes to the test connection and reaches nobody. Start with **Transactional**. Marketing belongs on another connection, or at least another domain: people
   complain about marketing, and your receipts would pay for it.
6. **See it work.** Press **Send it** under the diagnostic message of the connection. It goes to you, and two lines answer as it happens: does it leave,
   and does news come back? In the sandbox of Amazon SES, verify your own address there first, or it is refused.

"This server cannot keep a secret yet" means that whoever runs Inlet has not set `INLET_ENCRYPTION_KEY`. The page has the command that makes one.

### When mail does not leave

**Delivery → Health** begins with what needs attention, each with a link to where it is put right. What was accepted before waits in its order, and none
goes through another connection. While a connection does not work, or is paused without a known end, **new requests are refused** with `connection_not_ready`, receipts
included: your backend has to send them again. The page of the connection says how many wait, and **Pause** says all this before it stops anything.

| You see | What to do |
| --- | --- |
| **Does not work** | Open the connection. If its credential is refused, **Replace** it: the old one is never shown, and its messages and history stay |
| **Paused by your team** | An Admin presses **Resume** |
| **Paused by the provider** | Read its words on the page. With a time, it goes on by itself |
| A domain is **Paused** | Correct the records shown under "What public DNS says", or press **Resume** if they are right |
| **Not enough mail to judge** | Nothing is wrong. There is a score from 200 messages in 30 days |

**The score** starts at 100. Under it stands each thing that lowered it, how much it took off, and what to do. Gmail tells senders nothing about
complaints, so verify your domain in Google Postmaster Tools too; Health links to it.

**Inspect any domain**, under **Domains and senders**, reads the mail records of any domain, yours or not.

### A new domain: warm it up

A domain that suddenly writes to thousands ends in spam folders. **Delivery → Sending limits → Plan a warm-up**: choose the first day, the last day and
how many days, and see every day's volume before you start. Marketing and service messages beyond the day wait for the next; receipts never do. The
plan shows how many more may be sent today, and you can pause it, begin the next day at once, or end it. A plan does not go back a day. Ending it, or making it only
warn, lets everything that waits leave: the question says how many.

### How often, and at night

The same page has two limits for marketing messages. **Limit how often one person is written to** skips whoever has received so many in so many days: a campaign says how many
it will skip before you send it. **Let people sleep** keeps a message that would arrive at night for the morning of whoever it is for. Both are off until an Admin turns them on.

### What waits for a person

An API key may put people on a list, and the list may welcome them. When keys cause more of these messages than their limits, the messages wait, and Slack, the Overview and the
page of the list say so. **Settings → Keys and agents → What waits for a person** shows who they are for: a Creator sends them or drops them, all or chosen, and the button has the number of
people. Whoever left meanwhile receives nothing. Turning **Let keys and agents send to many people** off also holds the issues and campaigns that a key was sending, and the question names them. Turning it on
again lets none of that go: read each, then decide.

### Clicks and purchases in one funnel

**Settings → General → Linked analytics database** copies what happens to messages, from then on, to an analytics database of the same project. The link needs an Admin of both. Changing it deletes the copied clicks, and names the
issues and campaigns whose goal would end.

### What each mailbox provider did, week by week

**Delivery → Health → By recipient domain** draws how many messages each large provider took, delivered, refused or reported in the last 90 days. A line that jumps under **Refused for good** says who changed their mind, and when. It
needs the event store that analytics uses, and says so without it.

### Telling your own programs

**Settings → Webhooks** sends a signed request to a program of yours when somebody subscribes or leaves, or a message bounces. Whoever runs
Inlet first lists its address in `INLET_WEBHOOK_ORIGINS`. The secret is shown once, so copy it before you leave or reload the page. If it is lost, **Rotate the secret** gives another. **Send a test** says
within a second or two whether your program took it; each delivery shows what your program answered, and can be sent again. [EMAIL.md](EMAIL.md#telling-your-own-programs-webhooks)
has the events and a function that checks the signature.

### What is counted about readers

**Settings → Tracking and consent**. By default Inlet counts clicks in total and openings not at all: you know how often a link was followed, and not by whom.
"Also know who clicked" applies only to people who agreed, and no setting changes that.

**Settings → Notifications** switches each kind of Slack message by itself, **Keys and agents** says what an API key can do, and **Activity** says who changed what.

### After a restore from a backup

A yellow panel over every page says that nothing is sent. Waiting loses nothing, so take the time to read it. It gives the last activity in the backup: people who
unsubscribed after it are not known here. If you have them elsewhere, import them under **Suppressions** first, and erase again whoever was erased since. Then an Admin presses **Release it** and types the label shown. The panel also names the issues and campaigns that the backup brought back. Releasing sends none of them: open each and say whether it had left. What waited in the backup may have left
already, so none of it is sent by itself. [DEPLOYMENT.md](DEPLOYMENT.md) says how the operator starts a restored server.

### Who may do what

| | Viewer | Creator | Admin |
| --- | --- | --- | --- |
| Read, search and export | Yes | Yes | Yes |
| Add, edit, import, subscribe; write lists and segments; suppress | | Yes | Yes |
| Write and publish templates, brands and confirmation messages; add pictures; send a message, cancel one, send one again | | Yes | Yes |
| Write, send, schedule, pause and stop issues and campaigns; create a newsletter and change it | | Yes | Yes |
| Delete contacts, lift a suppression; delete a newsletter, or the report of what was sent; send a service campaign; set the cap and the quiet hours, and exempt a campaign | | | Yes |
| See the health, the domains and their records, the activity; inspect a domain | Yes | Yes | Yes |
| Add domains and senders, plan a warm-up, check or pause a connection, send a diagnostic message | | Yes | Yes |
| Connect a provider, replace a credential, resume a connection, choose the streams, webhooks, tracking, retention | | | Yes |

## Support databases

A support database holds the conversations people open in your application or [by email](#writing-with-people-by-email). Create one from the project page with **New support
database**: it opens on **Channels**, which has the code for whoever builds your application. The first message shows in the **Inbox** within
seconds. [SUPPORT.md](SUPPORT.md) is the page for whoever writes that code.

### Answering

1. **To answer** holds what waits for your team, the longest wait first. The other views are on the same list, each with its count.
2. Open a conversation. The panel beside it shows what is known of the person: who they are, the crashes they met, and [the rest](#what-stands-beside-a-conversation). Where it says **claimed, not verified**, nothing proves that this ID, name or address is theirs: do not tell
   them about an account on that alone.
3. Write in the **Reply** box, which goes to the person, or in the **Note** box, which only your team sees.
4. **Send** makes the conversation wait for the person. **Send and solve** closes it. Either way you have ten seconds to take the reply back. If the person writes again, it returns to To answer.

If a colleague or the person wrote while you were typing, or a colleague changed who receives the reply, it is not sent. You see what is new, and decide.

| To | Do |
| --- | --- |
| Set it aside | **Snooze** it until a time, until they write, or until a crash it is linked to is fixed |
| Give it to somebody | Choose them in **Assigned to**. Replying to one that nobody has assigns it to you |
| Write the same answer often | **Settings, Replies**: a saved reply has a shortcut and a text for each language |
| Choose the name people see | **Settings, Replies**. It is "Support" until you do |
| Find one | Search for words, a number, a name, a whole address or a user ID. Search does not look in **Filtered** unless you ask |
| Get rid of spam | Mark it as spam. It goes to Filtered, and is deleted 30 days after |
| Stop somebody | **Block** them from one of their conversations. They can still read, and cannot write. What a blocked address or domain sends goes to Filtered |
| Write first | **Write to somebody**, to a user ID or an address |
| Answer a response to a form | On the page of the response, **Open a conversation** |
| Join two conversations of one person | Merge them. It cannot be undone, and is refused for two different people. You are warned when the person will then read more in your application than before |

Over the reply box you read who will receive your answer, and how: in your application, by email, or by email if they have not read it after some minutes. Without email set up, people read it when they open your application, and not before.

### Figures, the reply target, ratings and webhooks

- **Reports**, beside the inbox, shows what was opened, solved and reopened, how long people waited and whether they said they were helped, against the days before. [SUPPORT.md](SUPPORT.md#reports) says what each figure counts.
- **Settings, General, Reply target** marks a conversation **Late** when its person has waited too long, and tells Slack once. **Settings, General, Ratings** asks people whether your answer solved their problem. Both are off until you switch them on ([the target](SUPPORT.md#the-reply-target), [ratings](SUPPORT.md#ratings)).
- **Settings, Webhooks** tells your own programs what happens ([webhooks](SUPPORT.md#webhooks)).

### Writing with people by email

An Admin sets it up under **Channels, Email**, which shows the steps and which are done. [SUPPORT.md](SUPPORT.md#answering-by-email) explains each, with the forwarding of a Gmail or Microsoft 365 mailbox.

- **Look at who wrote.** "Sender not verified" means that anybody may have written this under that address: tell them nothing about an account. "Not part of this conversation" means that somebody else answered, who receives nothing from you unless you add them.
- **People in copy** receive nothing either. **Add somebody** in the panel makes them take part: they receive your replies from then on, and none of the earlier ones.
- **Under each reply** stands what became of its email. When it bounced, the conversation comes back to you. Correct the address in the panel if it was wrong, then press **Send again**.
- **If it is not known whether an email left**, Send again asks first, since the person may receive it twice.
- **Pictures of a message** are not loaded by themselves: loading them tells its sender that somebody looked. Open no file you did not expect.
- **Look in Filtered now and then.** Spam, automatic answers and mail from blocked addresses are there for 30 days. **Bring back** what does not belong there.

Your own signature, the common one, the delay before a reply is emailed and the acknowledgement are in **Settings, Replies**. **Channels, Forms** has the rules by which responses to a form open conversations by themselves.

**After a restore from a backup**, a panel says that no reply leaves by email. An Admin reads it and presses **Release it**. It then lists the replies of which nobody knows whether they had left. For each, open the conversation and press **Send again**, or solve it to say no. The email database has a panel of its own, and is released apart.

### What stands beside a conversation

The panel looks in the other databases of the project: **Crashes**, **Linked crashes**, **Other conversations**, **Usage**, **Submissions**, **Email** and **What their app receives**. You see what you may open anyway, and a part
that has nothing is not there. A part that is late or failed says so, with **Show** or **Try again**. **Look again**, at the top, asks for all of it anew.

Crashes of this conversation's own session come first: most often that is the one the person writes about. When you expect a crash and see none, the crash and the message may have no ID in common:
[SUPPORT.md](SUPPORT.md#what-your-application-must-send-for-a-crash-to-be-found) says what the application must send. Find it under the crash database, then use **More actions, Link a crash…**.

**To hear when it is fixed**: press **Link** on the crash, then **Snooze, Until the crash is fixed**. When the group is resolved, the conversation is back in To answer, and says in which release. Several people who wait for one crash are one click away on the page
of its group: "3 conversations, 2 wait for this" opens the inbox with them, where you can select them all.

Found by an ID that is only claimed, a crash or a submission may be somebody else's. The panel says so. Use it to understand the problem, and put nothing of it in your answer.

### A proposed reply

An agent can prepare a reply. It shows above the box with **Use**, **Edit** and **Discard**. What you send leaves under your name. Read it first, and where its links lead: the agent has read what strangers wrote.
Agents cannot write to people by themselves unless an Admin allows it in **Settings, Keys and agents**.

### Who may do what

| | Viewer | Creator | Admin |
| --- | --- | --- | --- |
| Read, search and export | Yes | Yes | Yes |
| Reply, write first, send again, write notes, assign, tag, snooze, merge, block, mark spam; add people, change an address; open a conversation from a response; write tags and saved replies; test a support address | | Yes | Yes |
| Delete a conversation; download the original of an email; change what people see, retention, user tokens, key replies, the reply target and ratings; add webhooks; link email (an Admin of the email database too), add support addresses and rules for forms; release after a restore; delete the database | | | Yes |

## Honouring an erasure request

When someone asks you to delete their data, erase their user ID, their email address, or the installation ID of their
device, across the project: **Project → Settings → Erase a person’s data**. From an
analytics profile, an Admin's **Erase** opens the same erasure over the profile, with the ID filled
in, that analytics database selected and the preview shown — the way in for a database Admin who is
not a member of the project.

1. **Find the ID.** The user ID is the one your app sets after sign-in; paste it into an analytics
   database's **Users**, or read it on a crash report or a submission. Without analytics, the
   crash and feedback screens filter by user ID too.
2. **Preview.** Choose **User ID**, **Installation ID** or **Email address**, paste it and choose **Preview**. It
   lists every crash, feedback, analytics, config, email and support database of the project that you administer,
   with what the erasure would delete in each: crash reports, the user's place in each crash group's
   affected users, submissions and their screenshots, analytics events and installations, and
   the config rules that name the ID in the draft and across the versions, in an email database the contact
   and their messages, and in a support database their conversations. An address is looked for in email and support databases only: when somebody with it has a user ID, the panel
   offers to preview that ID in the other databases.
3. **Select** the databases to erase in, **type the ID** again, and choose **Erase**. The panel
   shows what each database lost.

What it does:

- It **matches the identity fields only**: the installation ID and user ID the SDK attaches. An
  ID someone wrote into a submission's context, a crash report's context or an event's params is
  not found; search those yourself.
- **A user ID takes its installations with it**: in each analytics database, the installations
  on which it is the only user ever seen, and the server installation its backend events
  created — with their crash reports and submissions, so a crash from before the person signed
  in goes too. A device shared with another signed-in user stays, now showing that other user.
- **Crash groups keep their counts**: their reports carrying the ID go, each group loses the
  person from its affected users, and a group whose latest report went shows its newest
  remaining one.
- **Crash reports and submissions are gone at once.** Analytics events disappear from every
  screen at once; the server deletes them from the event store within minutes, and from its
  files on disk within 30 days (your operator may shorten that).
- **In a config database the rules are rewritten.** A config database never stores an ID from a
  fetch; it holds one only where your team wrote it into a condition, such as a beta list. The
  erasure removes the ID from those rules in the draft and in every version: out of the list, or,
  for a rule that was "user ID equals" the ID, an empty list that matches no one ("not equals"
  becomes an empty "not in", which matches everyone). Nothing else in a version changes — its
  number, who published it, its note — and the active version stays active: from the next fetch,
  the person is answered as the rewritten rules say, no longer as a named member of the list. If
  the draft named the ID it moves to a new revision, so reopen it before you publish.
- **In an email database** the contact goes with what their messages said, their webhook deliveries and
  imported files. Messages stay in the reports without an address, and what the person unsubscribed from is
  remembered as a code that names nobody, so that an import cannot subscribe them again
  ([EMAIL.md](EMAIL.md#forgetting-a-person)). The dialog that deletes a contact opens this erasure too.
- **In a support database** whole conversations go, with their files, their received mail and what the email log said of their messages. An address that
  took part in the conversation of somebody else is taken out of it, with what it wrote and what the emails of others quote of it; the conversation stays. **Erase the address too**: a user ID does not reach
  what the person wrote by email. Some quotes can stay, and the answer says which ([SUPPORT.md](SUPPORT.md#the-personal-data-it-holds)). By user ID, the preview counts apart those that
  only claim it: anybody can type an ID, so somebody else may have written them, and they go too. When the same device
  also wrote conversations without the ID, the preview gives their numbers, and they stay: delete by hand what is this
  person's. Conversations from before they signed in go too, when analytics knows the
  installation as theirs alone. Somebody you blocked stays blocked, and the note of the block goes. The block names nobody once
  their user ID is erased. After an address, the panel offers the user ID your backend gave with it. When the preview says that
  somebody signed in under another one, that may be somebody else, who typed the address: do not erase it for that alone.
- **Each erasure is recorded** with who did it, when and what it deleted in each database, never
  the ID or the address itself.

What it does not do:

- It does **not stop the app sending again**. If the person keeps using your app, new events,
  crash reports and submissions carrying the same IDs arrive and are kept. To stop an app
  sending, have it call `setEnabled(false, {forget: true})`, which also forgets its installation
  ID.
- It does **not reach backups, files you exported earlier, Slack messages already sent, the logs and lists of your
  mail provider, or webhooks your programs received**.
  Deal with those separately if your policy requires it.

A database Admin sees and erases only the databases they administer; a project Admin covers
all of them. If the analytics event store is not running or is unreachable, the preview says
which analytics databases it could not reach; select them anyway and the erasure is recorded
there, to apply as soon as the event store answers. Crash reports and submissions are erased
either way.

## Sharing access

**Settings → Access**, or the project's own Access tab. Invitations are single-use links
you send yourself — there is no public sign-up.

| Role | Can |
| --- | --- |
| **Admin** | Everything in their scope, including access and deletion |
| **Creator** | Build and publish forms, configs and email templates, send messages, answer people, read responses, configure collection |
| **Viewer** | Read responses, configs, contacts, conversations and history, and export. Change nothing |

Grant at the project level for someone working across it, or at a single database for
someone who should only see one form or one config. A database-level grant can widen or
narrow what a project role gives — except for a project Admin, who cannot be narrowed.

## Exporting and deleting

**JSON** keeps the structure, including the definition of every version referenced, so
an export is readable years later without Inlet. **CSV** flattens one response per row
for a spreadsheet, with UTF-8 and a byte-order mark so Excel does not mangle accents.

Neither includes screenshot files. Both say so inside the payload.

Deleting a response deletes its screenshots with it. Deleting a feedback database or a
project takes everything inside it — you are shown the counts first and have to type
the name to confirm. Deletion is permanent; there is no trash.

## Working with Claude and other AI agents

Inlet ships an MCP server, so an AI agent can read and manage it in your own words —
"summarise this week's feedback and group it by theme".

```bash
claude mcp add --transport http inlet https://inlet.example.com/v1/mcp \
  --header "Authorization: Bearer isk_your_secret_server_key"
```

Your deployment serves it at `/v1/mcp`, so nothing needs installing. The same tools also
run as a local process, for a deployment your client cannot reach:

```bash
npm install && npm run build

claude mcp add inlet \
  --env INLET_URL=https://inlet.example.com \
  --env INLET_SECRET_KEY=isk_your_secret_server_key \
  -- node "$PWD/apps/mcp/dist/server.js"
```

It authenticates with a secret server key and exposes 293 tools: feedback, crash reports, analytics, remote config and, once the project has a database of the type, email and support. Read-only tools are
marked as such, so an agent can explore without changing anything, and the destructive
ones require confirmation. Full list in [MCP.md](MCP.md).

A secret server key carries project Admin authority. Give an agent one for the project
you want it working in, not one for everything. Whoever holds one can also invite an address of their own
as a member, and then act as a person: give it to nobody you would not make an Admin.

**When a key may have leaked**, do this in this order: (1) revoke it; (2) remove the members and open invitations you do not recognise, in the project and in each of its databases;
(3) revoke every secret key of the project, your own too, and give your servers new ones; (4) look at the members and invitations again, and while somebody is new there, remove them and do (3) and (4) again;
(5) end the user tokens; (6) check where each database sends things, the Slack webhook and the webhooks of email and support databases, and that key replies are as you left them.
[Who should hold a secret key](SUPPORT.md#who-should-hold-a-secret-key) says why.
