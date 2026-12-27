# Inlet — Email Campaigns and Flows PRD

## Document Status
**Status:** Campaigns, custom events and reports (sections 3.1 to 3.6 and 3.9, but EM-632) built in Release 11, on December 26, 2026, not released yet; flows and signals (sections 3.7 and 3.8, and EM-632) specified, not built, in Release 12.
**Product:** Inlet — Email capability
**Language:** English
**Parent:** Email PRD, whose concepts, credential matrix, error codes, decisions and release plan apply here. This page holds `EM-600` to `EM-699`.
**Sources:** the HappyMailing codebase (Email PRD, Appendix B); the market research of December 23, 2026.
**Notion page:** https://app.notion.com/p/43fd33dfffca814c904dcaed8e7f5f55
**Repository mirror:** `docs/prd/email-campaigns.md`
**Last revised:** December 26, 2026

> **Positioning in one line.** Send the right message to people you already understand, a few at first, and stop when it has worked. It is not a journey canvas with forty nodes: seven kinds of step, and every one can be explained in a sentence.

## 1. Summary
A **campaign** is one message to an audience, released at once, at a time, or in waves that grow while nothing goes wrong. A **flow** takes each contact through steps, starting when they join a list or when something happens in the product, and lets them go when the goal is reached.

Both are judged by a goal: the thing the message was meant to bring about. Both can keep back a holdout group, so that the difference can be seen. And both can start from what Inlet already holds: the crash a person hit, the feedback they sent, the feature they have not tried.

## 2. Concepts
- **Audience:** Who a campaign is for: a list or the whole base for a service campaign, narrowed by a segment and by exclusions.
- **Staging:** Fixing the audience: one message per person, in random order, before the first leaves.
- **Wave:** A part of a staged audience released together. **Plan:** the sizes of the waves and what releases the next one.
- **Variant:** One of two versions tested against each other.
- **Holdout:** People in the audience who deliberately receive nothing, for comparison.
- **Goal:** A custom or product event, and the time a person has to do it after the message.
- **Frequency Cap:** How many marketing messages a person may receive in a period. **Quiet Hours:** the night, at the contact's place, when marketing messages wait.
- **Custom Event:** Something a backend reports about a contact (EM-630).
- **Trigger:** What brings a contact into a flow. **Step:** what happens next. **Enrolment:** one contact's passage through a flow. **Exit:** what ends it early.

## 3. Functional Requirements
### 3.1 Campaigns
- **EM-600:** A Creator or Admin shall be able to create a campaign with a name, a stream (marketing or service), a list for a marketing one, an audience, a sender, a sender name in place of the sender's own, content in one or more languages, and the settings of this section. It moves through the states of EM-217, whether it leaves at once or in waves.
- **EM-601:** The audience of a marketing campaign shall be the subscribers of its list, narrowed by a saved segment or rules written in place, by tags to include, and by lists, segments, tags, imports, recipient domains or earlier issues and campaigns, their follow-ups included, to exclude — "people who received Offline mode". The editor shows the count as it is built, how many are left out and why, and the languages they read.
- **EM-602:** A **service campaign**, and a flow on the service stream, shall reach contacts whatever their lists, except those who hold nothing but an unconfirmed subscription, and still obey every suppression, "leave everything" included. Only a signed-in Admin sends, schedules, releases, resumes, activates or publishes one, after confirming the sentence "This message concerns how these people use the product and promotes nothing." It names no list, is not subject to the frequency cap, and links to the preference centre.
- **EM-603:** A list or a segment that disappears from a draft makes the campaign invalid (EM-037). It never means everyone.
- **EM-604:** Staging shall fix the audience when the campaign starts: people are drawn in an order that is random and kept, each with the values the content reads. Those who join the list later are not added. Those who leave it, are suppressed or are deleted before their turn are skipped. Content and audience are frozen from then on; the plan, the guard and the end of a pause remain adjustable, and an attempt to change anything else is refused, not ignored. An end given to a pause makes it leave again, so only who may resume it can give one.
- **EM-605:** A campaign can be duplicated with all its settings but an exemption from the cap, from any state, and deleted while in draft, scheduled, held or failed before any message left. A started one is archived, and its report kept, until an Admin deletes it. Its follow-ups are deleted with it (EM-218).
- **EM-606:** A campaign may add `utm_source`, `utm_medium` and `utm_campaign` to its links, on by default with `inlet`, `email` and the campaign's key, in every format and language, without touching a link that already has them, merge tags in it, or a link marked to be left alone. The links of the brand in the footer are left alone too. Issues and flows offer the same.

### 3.2 Waves
- **EM-610:** A campaign shall be released to everyone at once, with the first tenth of EM-262, or following a plan.
- **EM-611:** A plan shall list the size of each wave, in percent of the whole audience or in people, and end with "everyone left". The plans offered are 5, 15, 30 then the rest; 10, 25 then the rest; 20 then the rest; 2, 8, 20, 35 then the rest; and one that follows the domain's warm-up. The sizes can be edited.
- **EM-612:** Each step of a plan shall be released **by hand** or **by itself**, when a time has passed since the wave before was handed over, or since its last message left when some waited for quiet hours or were sent again — four hours by default — and under the conditions of EM-262. A wave is handed over when every message of it has been attempted, those that wait for quiet hours apart; one that waits for a warm-up day, a quota or a winner is not. While nothing of the campaign was accepted and some of what was released waits for quiet hours, the next wave does not leave by itself. A first step by hand waits for a person too. The page counts down to the next release and lets a person hold it or release it now.
- **EM-613:** Releasing by hand shall state a size, in people or percent, the wave that was seen, and the number of people it will reach (EM-151), which is confirmed. A release without a size is refused.
- **EM-614:** A percentage is of the staged audience, holdout excepted, rounded to the nearest person, at least one, and never more than remain. The interface always shows the number of people beside it.
- **EM-615:** Each wave shall have its own figures: released by whom, when, sent, delivered, bounced, complained, clicked, goal.
- **EM-616:** A campaign ends `sent` when nothing is left to release or attempt, and `stopped` when a person ends it early; what was not released is `canceled`.

### 3.3 Tests of Two Versions
- **EM-617:** A campaign, an issue or a message step of a flow may test two variants that differ in their subject, their sender name or their whole content, in every language they are written in. Where a variant is missing in a language, that language takes no part in the test: its readers receive the variant that exists, whichever wins, and pre-flight names it with their number.
- **EM-618:** The test shall take a share of the audience that takes part, 20% by default and up to all of it, split evenly or as set between 10 and 90. It is the first thing to leave, in one wave or in the plan's; everyone outside it waits for the winner, and the plan goes on from there. In a flow, every entrant is split until the choice, and later ones receive the winner. The winner is chosen by a person, or by a rule fixed before the start: at a chosen time after the last message of the test was handed over, one hour to seven days, the better share of people who reached the goal, or who clicked. A rule by clicks counts only people tracked individually, and pre-flight refuses it when fewer than 30 for each variant are expected; a rule by goal needs a goal. Clicks in total and openings are shown and never decide. A person chooses once the whole test was released, and a choice is not changed. Choosing releases nothing by itself: the others receive the winner when the plan says, or when somebody releases the next wave. The rule waits while the sending is paused, and while less than 80% of the test was heard of, for two hours at most, after which it is held (EM-262). A rule by a goal whose analytics database is not linked any more leaves the choice to a person.
- **EM-619:** The report shall show, for each variant, its figures and, where they are shares of people, the difference, of B over A, and its 95% interval, with the words "Not enough people to tell" when the interval includes zero. A rule that finds no clear winner sends variant A and says so. Messages sent after the choice are counted apart from the test. Clicks and opens counted in total are shown for the test until the others receive the chosen version, and not afterwards, since they cannot be told apart.

### 3.4 Frequency Cap and Quiet Hours
- **EM-620:** An email database may set a frequency cap: at most a number of marketing messages (1 to 50) to one person in a number of days (1 to 90), counting campaigns, flow steps and, if the newsletter chooses, issues. Off by default, 2 in 7 days when switched on. Each message counts once, from its last attempt, unknown outcomes included, so that two sendings at the same time cannot both pass. A campaign or a flow may be exempted by an Admin. The exemption goes when anybody but an Admin changes the content, the test, the audience or the list. A message through the test connection does not count, nor does a welcome message.
- **EM-621:** An email database may set quiet hours, from 22:00 to 8:00 by default when switched on, in the contact's timezone, else the database's. A message that falls in them waits for their end, to the minute, daylight saving included. It is never dropped. A welcome message waits too. One that waits when the hours change keeps its end.
- **EM-622:** A campaign message over the cap shall be skipped, counted under that reason, and offered afterwards as a follow-up (EM-218): "312 people were over the cap. Send to them on Monday." A flow message over the cap waits, a day at a time and at most seven, then the flow goes on without it and records it.
- **EM-623:** Transactional and service messages, confirmations and tests are outside both.

### 3.5 Goals and Holdouts
- **EM-624:** A sending or a flow may have a goal: a custom event (EM-630) or an event of the linked analytics database, with an optional value on one parameter, within one hour to 90 days of the message. It is reached once per person, by an event that comes after the message was accepted. An event counts by its own time, whenever it is reported, until a day after the last window has passed; of several, the earliest.
- **EM-625:** The report shall show how many people reached the goal, their share of those delivered, and the time it took. It shall say "after", not "because of", unless there is a holdout, whose comparison counts differently (EM-626). Whoever reached it though their message bounced is in the number and not in the share.
- **EM-626:** A campaign or a flow may hold out 1 to 50% of its audience, drawn at random and kept for the life of the sending. They receive nothing from it. The comparison takes everyone drawn into each group whose wave was released, delivered or not, those deleted since included, so that the two are alike, and both groups' time to reach the goal starts at the same moment: for a campaign, the release of the wave the person's place belongs to; for a flow, their entry. It shows the difference, its 95% interval and "Not enough people to tell" when it includes zero. The editor says beforehand how many people a given difference needs, to be seen four times in five: "To see 10% become 12%, about 3,800 in each group."
- **EM-627:** Goals on product events are computed from the event store by the contact's user ID, refreshed hourly until their time has passed and then kept. Contacts without a user ID when their wave leaves are left out of both sides of the share, and counted. While the event store is away the goal stays open past its time and says so, and the rule of a test waits. When the link is changed or removed, the figures stay as they are, for good. Goals on custom events need no event store.

### 3.6 Custom Events
- **EM-630:** A backend shall be able to report an event about a contact, named by address or user ID, with a name, up to 25 scalar parameters, a time and an event ID that makes it repeatable without effect. An unknown contact is answered `contact_not_found` unless the request asks to create it, which subscribes it to nothing. Names matching `^[a-z][a-z0-9_]{0,63}$` are accepted, 500 distinct ones a database, and those beginning with `email_` or `inlet_` are reserved. The same event ID with other data changes nothing. A time to come, or older than events are kept, is refused. Events are taken at the rates of EM-079, counted apart.
- **EM-631:** Custom events shall be kept 13 months by default from when they were reported, 1 to 60 months, listed in Settings, General, with their parameters and last use, shown on the contact's timeline, and usable in goals and segments, and from Release 12 in the triggers, waits, conditions and exits of flows.
- **EM-632:** An event of the linked analytics database shall be usable in the same places, matched to a contact by user ID once ingest has stored it. Analytics ingest refuses events while its event store is down (UX Analytics AN-018), and the SDK sends them again later: flows that listen to them wait meanwhile, and say so. The worker stores, for each linked database, the received time up to which events were matched, and after a restart or an overflow reads again from the event store from there, a minute earlier for safety; a repeated event has no effect. Such an event can come from anyone who holds the publishable key, and so can a submission or a crash report with a user ID. All three shall therefore act only on a contact that already exists, never change a contact, start the same flow for the same person at most once a day whatever its re-entry rule, and enrol at most 200 people an hour in a flow, a limit an Admin may raise. Beyond it, further entrants from that trigger wait for a person to accept or drop them, which is announced, while the people inside go on: someone who holds the public key can make newcomers wait, and cannot stop those already inside. The people of a crash group resolved by a signed-in person, who was shown their number, are outside this limit. The editor says so where such a trigger is chosen.

### 3.7 Flows
- **EM-640:** A Creator or Admin shall be able to create a flow with a name, a description, a stream and a list as a campaign has, a sender, one trigger, a re-entry rule, exits, a goal, and steps. Its states are `draft`, `active`, `paused` and `archived`.
- **EM-641:** The triggers shall be: joining a list; a custom event; a product event of the linked analytics database, each with conditions on its parameters; a submission to a feedback database of the project; a crash group resolved, for the people it hit (EM-663); and being added by hand, by a bulk action or by a key. A segment may restrict who enters. For a list with double opt-in, joining is the confirmation. An import, a batch or a bulk action that puts people on a list enrols nobody unless it asks to (EM-024). A key's enrolments are bounded by EM-150 and EM-153.
- **EM-642:** The steps shall be:

| Step | What it does |
| --- | --- |
| Message | Sends an email, with content, variants and tracking of its own |
| Wait | For minutes, hours or days; or until a weekday and an hour, in the contact's timezone |
| Wait for an event | Until a custom or product event, or a time limit, each leading on its own way |
| Branch | By conditions of a segment: up to five ways and "everyone else" |
| Random split | By shares, kept for each contact |
| Update the contact | Sets attributes, adds or removes tags, puts on a list that asks for no confirmation or takes off one, under EM-032 |
| Notify | Posts to Slack or calls a webhook endpoint of the database, by the rules of each |

The ways of a branch join again after it. A flow has at most 50 steps, and no way leads back to an earlier one.
- **EM-643:** A contact shall leave a flow when its goal is reached; when an exit happens — an event, joining or leaving a list, entering a segment, checked before each step —; when they are no longer subscribed to the flow's list or are suppressed; when they are deleted; or when a person removes them. The reason is recorded.
- **EM-644:** The re-entry rule shall be: once ever, the default; again after a number of days since the last exit; or for each event, for flows about separate things such as orders, with a parameter that tells them apart. A contact is in a flow once at a time, or once per value of that parameter.
- **EM-645:** Activating a flow, publishing a new version of it and resuming it are sendings to many (EM-150). Each shall run pre-flight on every message of it and show what will start. People already on the list or already hit are not enrolled unless the person asks for it, which states their number (EM-151).
- **EM-646:** Editing an active flow shall make a draft beside the running version. Publishing it shall let the people inside continue in the new version at the step they are on, since steps keep their identity when they are moved. When a step where people wait is removed, the person publishing chooses the step where they go on or lets them leave. Each message is attributed to the version that sent it.
- **EM-647:** Pausing a flow shall stop its messages and hold everyone where they are. New entrants are still enrolled unless the person says otherwise. Resuming shows how many messages are overdue and asks: send them over the coming hours, or skip those late by more than a chosen time.
- **EM-648:** Each step of each enrolment shall be executed once, claimed as messages are (EM-225). A step whose message fails follows EM-223, then the flow goes on and records it. A step that cannot run for a reason that will last — a deleted template, a sender without a domain — pauses the flow and announces it.
- **EM-649:** Time in a flow shall be exact to a minute in normal running, and correct after an outage: what fell due meanwhile runs in order.
- **EM-650:** A flow shall be shown and edited as one column of steps from top to bottom, branches side by side, usable by keyboard and at 390 pixels. Each step shows how many people are in it, passed and left there.
- **EM-651:** A person shall be able to try a flow on a contact without sending anything: which way they would take, when, and what they would receive, with the events they choose to pretend. HappyMailing's event simulator and its button to run due steps by hand are replaced by this and by EM-649.
- **EM-652:** The report shall show entered, inside, finished, left by reason, goal reached; for each message the figures of EM-100; and the holdout when there is one.
- **EM-653:** The people in a flow shall be listed with their step, the time of the next one and how they left, and a person can move one on, or take one out.
- **EM-654:** New flows may start from a pattern: a welcome in two messages, HappyMailing's default; trial onboarding that stops at activation; a win-back that takes people off the list when they neither answer nor use the product; a bug fixed; asking for feedback after a week.
- **EM-655:** A flow's messages may have an edition for each language, with the rules of EM-452.

### 3.8 Signals of the Other Capabilities
- **EM-660:** An email database may take **replies**. An Admin chooses one of its receiving domains (EM-247) and where replies go: a feedback database and one long text question of its form or, once Release 13 is built, a support database linked to this one and that they administer too, where each opens a conversation (Customer Support SU-075) and which needs no form. The choice is refused when another question of the form is required; when a later version of the form requires one, or drops the question, replies are kept as EM-661 says and the Admin is told, as when the support database they go to is deleted. Messages then carry a reply address of their own.
- **EM-661:** Where a feedback database was chosen, a reply shall become a submission to that database through the path every submission takes (Feedback Collection FR-145): against the published form, with the text of the reply as the answer, without the quoted message and signature when they can be told apart, the contact's user ID, and the message it answers as its source. HTML is reduced to text and attachments are not kept, which the submission says. Automatic replies, bounces and messages over 1 MB are dropped and counted. A reply that cannot be stored, because it breaks the form's rules or nothing is published, is kept for seven days on the Replies panel, announced once a day, and can be stored again from there. A reply whose whole text asks to unsubscribe, in the languages of EM-450, unsubscribes and is not stored.
- **EM-662:** A submission that came from a contact, or carries a contact's user ID, may be answered from its page by a transactional message, which appears in the contact's timeline and in the submission's. It is a message from one person to another: plain, without tracking or footer. Where the project has a support database the reader may use, the page offers to open a conversation instead, so that the answer to the answer is not lost (Customer Support SU-070).
- **EM-663:** From a crash group, *Write to the people affected* shall open a draft for the contacts whose user ID the group has recorded (Crash Reports CR-024), as a service campaign for an Admin and a marketing one otherwise, with a template that has no technical detail. Resolving a group in a release may start a flow (EM-641), at once or after a delay that lets the release reach people, for the people it hit. A group that regresses stops the messages not sent yet. Content can use the release and the group's title only when a person puts them there: exception text never reaches a customer by itself.
- **EM-664:** A **question block** shall put one question of a published form into a message: a choice of a single option among at most eleven, which covers yes or no, a rating and a score from 0 to 10. Each option is a link to the hosted form with that answer filled in (Feedback Collection FR-147), and a signed reference that lets the submission carry the contact's user ID (Feedback Collection FR-212). Nothing is recorded by opening the link, because scanners open links: the person presses Send, and can add a word. Pre-flight fails when the hosted form is off, or its published version no longer has the question.
- **EM-665:** Segments may use signal rules (EM-065) in every audience, condition and exit of this page.
- **EM-666:** Every use of another database shall respect the access of the person who sets it up, name that database in the campaign or flow, and be listed on that database's side, in the deletion impact (Foundations FD-008). When it is deleted, what reads it becomes invalid and pauses; it never widens.

### 3.9 Reports of Campaigns
- **EM-670:** A campaign's page shall be its control room: state, progress in people, the wave in hand and the next one, the guard's figures beside their limits, the reason for a pause, what is left, and the actions its state allows, refreshed by itself while something is moving.
- **EM-671:** Below, the figures of EM-100: by wave, variant, language, link and recipient domain, the goal and the holdout, the people with their state and an export of all of them. The state of a person is that of their message, or held out, deleted, or received once the message is past its retention. The export holds addresses, and is open to whoever may export contacts.
- **EM-672:** The list of campaigns shall be searchable and filterable by state, list and period, and compare campaigns by delivery, clicks, unsubscribes and goal.

## 4. API Contract Direction
Under `/v1/email-databases/{id}`:
- `/campaigns`, `/campaigns/{campaignId}`, `/audience` (count and preview, and with `compare` the people a difference needs), `/duplicate`, `/archive`; the shared `/sendings/{sendingId}/…` routes of Email Content and Newsletters, with `/release`, `/hold`, `/confirm`, `/follow-up` and `/choose-variant`
- `/flows`, `/flows/{flowId}`, `/draft`, `/publish`, `/status`, `/simulate`, `/enrolments`, `/enrolments/{enrolmentId}`
- `/events` — report a custom event; `/event-names`
- `/replies` — the reply settings and their check, the replies not stored

The credential matrix and error codes are in sections 7.2 and 7.3 of the Email PRD. A route here adds `contact_not_found` (404) and `flow_invalid` (400, with each problem's step).

## 5. Data Model
- **Campaign:** ID (`cmp_`), stream, list, audience definition, exclusions, plan, test, holdout, and the fields every sending shares (Email Content and Newsletters, section 5).
- **Wave:** campaign, number, size, how it was released, by whom, times, state.
- **Holdout Member:** sending or flow, contact, place in the order, when their time started.
- **Reply Settings:** receiving domain, feedback database and question, or support database, last check. **Reply:** message, received at, text until it is stored, outcome.
- **Goal Result:** sending, contact, time.
- **Custom Event:** ID, contact, name, parameters, time. **Event Name:** name, parameters seen, last use.
- **Flow:** ID (`flw_`), state, draft, published version. **Flow Version:** number, definition (`jsonb`), author, time.
- **Enrolment:** ID, flow, version, contact, distinguishing value, step, due time, lease, values of the event, state, exit reason, times. Unique among those in progress per flow, contact and distinguishing value.
- **Step Execution:** enrolment, step, time, result; unique, so that a step runs once.
- **Event Subscription:** which event names some active flow, wait, exit or goal listens to, kept in memory, so that analytics ingest does one lookup per event and nothing when no flow listens.

## 6. Acceptance Criteria
**Campaigns**
- A campaign of 1,000 with the plan 5, 15, 30 and the rest releases 50, 150, 300 and 500 people, each person once, four hours apart, without anyone present.
- Releasing without a size is refused. Two people pressing Release at once release one wave.
- Pausing between a release and its first message, then resuming, sends the whole wave. A pause is not undone by a hundred events arriving at once.
- Deleting the segment of a draft leaves it unsendable. Deleting the excluded list does too.
- A contact who unsubscribes from the list, or leaves everything, between two waves receives nothing in the next.
- With a cap of 2 in 7 days, a person who received one issue that counts and one campaign is skipped by the next campaign and named in the count.
- At 23:00 in Tokyo and 15:00 in Paris, a campaign reaches the Paris contact at once and the Tokyo one at 8:00.
- A test decided by goal with two equal variants reports "Not enough people to tell" and sends A. A rule by clicks is refused where nobody is tracked individually.
- With a test of 20% and a plan of 5, 15, 30 and the rest, nobody outside the test receives a message before the choice.
- Held-out people receive nothing, appear in no delivery figure, and are counted for the goal. With a message that changes nothing and a tenth of the audience bouncing, the two groups' shares are equal within chance.
- A service campaign or flow by a Creator, or with a key, is refused.

**Flows**
- A contact who creates a project during the wait leaves by the goal and receives nothing more.
- Restarting the server at any moment sends no step twice and forgets none. An hour's outage is caught up in order.
- Moving a step in an active flow neither repeats nor skips it for people inside.
- A failing message step ends its attempts, is recorded and lets the flow continue. A flow whose sender has lost its domain pauses and says so once.
- The same product event sent a thousand times by a client starts a flow once. Events, submissions or crash reports naming a thousand different contacts enrol 200, leave the others waiting for a person, and disturb nobody inside.
- With the event store stopped, flows started by a list or a custom event go on. Those on product events, and goals on them, wait, say so, and catch up from what the SDKs send again. A restart just after ingest loses no trigger.
- A flow active on a list and an import of 10,000 people into it: they are enrolled only if the import asked for it, after stating the number.

**Signals**
- Resolving a crash group with 41 users, 33 of them contacts, enrols those subscribed among the 33 and counts the others. Resolved by a key, it enrols them once a person confirms.
- Opening every link of a question block with a program stores no submission. Pressing Send stores one, with the user ID and the answer.
- A reply becomes one submission with its text and without the message it quotes. An out-of-office reply does not. "Unsubscribe" as a whole reply unsubscribes.
- Deleting the feedback database that a flow listens to pauses that flow.

## 7. Risks and Mitigations
- **Flows that surprise:** a person receives three messages in a day from three flows. Mitigation: the cap, the contact's timeline, trying a flow on a contact, the calendar.
- **Too many product events for the trigger path.** Mitigation: a lookup in memory by name, a bounded queue of matches written in batches, a second reading when it overflows, and no work when nothing listens; the ingest budgets of UX Analytics 9.5 are measured with a flow active.
- **Reading statistics into chance.** Mitigation: intervals, "Not enough people to tell", rules fixed before the start.
- **A "fixed" message for a bug that is not.** Mitigation: the delay after a release, and the stop on regression.
- **Service campaigns used for marketing.** Mitigation: Admin only, a confirmed sentence, shown as such in the activity.
- **Replies bring spam.** Mitigation: the address is unguessable and tied to a message sent, rate limited, and stops working when the message leaves retention.

## 8. Decisions
- *Waves can release themselves.* HappyMailing's plans were labels: a person had to come back each time.
- *A quiet hour delays and a cap skips, in the open.* HappyMailing dropped both in silence.
- *Two variants.* A team with a few thousand contacts cannot tell more apart.
- *The test's winner is judged by people who reached the goal, or who clicked and agreed to be counted,* since opens are produced by machines and clicks in total are not people.
- *A holdout is compared with everyone who was meant to receive the message,* not with those who did, since people whose address fails differ from the rest.
- *A follow-up is a new sending,* so that nothing already sent is ever started again.
- *A flow is a column, not a canvas.* It reads on a phone and in a diff, and an agent can write it.
- *Steps cannot loop.* Re-entry covers what loops are used for.
- *Triggers act as events arrive,* rather than by asking the event store every minute, which would make the store's load grow with the number of flows.
- *A signal opens a draft or starts a flow a person activated.* Nothing in Inlet writes to customers because a crash was resolved, unless someone decided it once.
- *Replies and answers become submissions,* so that there is one place where what users say is read. A team that has a support database may send replies there, because a reply usually expects an answer; the answers to a question block stay submissions.

**Recommended defaults, adjustable in technical design:** plan 5, 15, 30, rest, four hours; test share 20%; cap 2 in 7 days; quiet hours 22 to 8; holdout none, 10% when switched on; goal window seven days; flows 50 steps, 100 active; custom events 13 months; bug-fixed delay three days; a client's event once a day per person and flow, and 200 people an hour per flow.

## Appendix A — Exact Semantics
### A.1 Drawing the Audience
Every eligible contact is given a place by SHA-256 of the sending's own random salt and the contact's ID, and places run from the lowest hash to the highest. A second hash, with another word, decides who is held out; they keep their place, so that their time can start with the wave it belongs to. Those over the frequency cap are held out in the same share, by a rank of their own. A third decides who takes part in the test, taken for held-out people too so that their wave is the one they would have had, and a fourth between which variants. Someone held out is of the test when the next person in the third order is. The test leaves first, in the order of places, then everyone else, once there is a winner, in the same order. Waves are cut from that order. A wave ends before the next person who would receive something, so that those held out behind its last person start with it. A contact's place, group and variant therefore never change, whatever is recomputed. In a flow, the same hashes are taken at entry, with the enrolment's own value where a contact may enter more than once.

### A.2 When a Message Leaves
A message leaves at the latest of: its release; the choice of a winner, when it waits for one; its scheduled time; the end of the contact's quiet hours; the day its domain's warm-up allows; for a flow, the day the frequency cap frees; the acceptance of a person, for what EM-153 or EM-632 made wait; and the connection's next free slot. Its page says which one it is waiting for. The order of checks is suppression, subscription, pause of marketing, cap, quiet hours, warm-up, quota: the first three and, for a campaign, the cap end it, and the others make it wait.

### A.3 Comparing Two Shares
For shares `p₁` of `n₁` and `p₂` of `n₂`, the difference and its interval use Newcombe's method on Wilson's intervals at 95%, which stays right for small groups. Both must be shares of people: a count of clicks has no interval. Below 30 people in either group, only the counts are shown.
