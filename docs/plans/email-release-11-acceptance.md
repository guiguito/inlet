# Release 11 (Newsletters and Campaigns): acceptance matrix

**Task 20, part B, December 26, 2026, branch `guiguito/mail_campaigns`.** Every acceptance criterion due in Release 11, split where a bullet makes several claims, and every requirement of the plan's coverage table, each with its status and its evidence,
so that somebody who did not build this can check it. The criteria are those of section 12 of `docs/prd/email.md`, section 6 of `email-delivery.md`, section 6 of `email-newsletters.md`, and "Campaigns" in section 6 of `email-campaigns.md`.
It continues [the document of Release 10](email-release-10-acceptance.md): what passed there and did not change is not repeated, and each row left there as "later (R11)" has its row here, under its number there.

## How to read it

- **pass**: a test asserts the claim. Its body was read, to confirm that it asserts the claim itself, with its figures and states.
- **fixed**: the claim failed, and this audit fixed it. The failing test came first (section 6).
- **partial**: part of the claim is proven; the row says which part is not.
- **[20A]** marks what was measured on the bundled stack in Docker, or by hand on a running container (section 4a, and DECISIONS 39.20).
- **°** after a test: found by its title, its body not read again for this audit. Its task's review read it.
- **[20B]** marks a test written for this audit.

| | Rows | pass | fixed | partial | not verifiable here |
| --- | --- | --- | --- | --- | --- |
| Hub, section 12 | 16 | 16 | | | |
| Delivery, section 6 | 8 | 8 | | | |
| Newsletters, section 6 | 14 | 13 | | | 1 |
| Campaigns, section 6 | 18 | 18 | | | |
| Requirements, by row | 89 | 84 | 2 | 2 | 1 |

**Short names.** `sendings.test` is `apps/api/test/integration/email-sendings.test.ts`, and so on for every file of that folder that begins with `email-`; `unit/` is `apps/api/test/unit/`, `mcp/` is `apps/mcp/test/`, `ui/` is `e2e/ui/`. Test names are quoted exactly, or cut with "…".

## 1. Acceptance criteria

### 1.1 Email PRD, section 12

| # | Claim | Status | Evidence |
| --- | --- | --- | --- |
| P6a | An unsubscribe between staging and sending leaves the message `skipped`, for an issue | pass | **[20B]** `acceptance-sendings.test` "one click on the last issue, once the next is staged, leaves its message skipped (hub section 12)" (the header of a message that left, posted as a mail client does; `not_subscribed`) |
| P6b | …for a campaign | pass | `sendings.test` "leaves the list between staging and sending: skipped, not_subscribed". For a flow: Release 12 |
| P9a, P9b | The address of a person who left, typed into a form with single opt-in: a confirmation, and nobody subscribed | pass | `subscribe.test` "who left this list is asked to confirm, whatever its setting" (by the real form; whoever left everything too) |
| P11b | Deleting a segment used by a scheduled campaign is refused | pass | `sendings.test` "a segment used by a scheduled campaign is not deleted, nor a list it names anywhere" (`segment_in_use`, `list_in_use` for the list in a rule, in a segment and in an exclusion) |
| P12a | A hard bounce on a transactional message stops the next newsletter to that address; a transient one does not | pass | **[20B]** `acceptance-sendings.test` "a receipt that bounces for good stops the next issue to that address, and one that bounces for a while does not (hub section 12)" (the issue counts 2 of 3, and says 1 suppressed) |
| K1e | With key sending off, the program that tries every route: scheduling, editing what a person scheduled, the brand of a scheduled issue, 1,000 events, 1,000 contacts one by one | pass | `acceptance.test` "with key sending off, a program that tries every way a key has writes to no more people than its ceilings allow (EM-150, EM-153, EM-079)": nine acts on ten sendings of a person and two of its own, each `key_sending_disabled`; plans, ends of pauses, content, follow-ups, copies, brand, list, welcome; nothing with its words reaches anybody. At the figures of the criterion, with `INLET_ACCEPTANCE_FULL=1`: 39,566 calls, 11,100 people reached for the 12,100 that the ceilings allow, 2,450 messages waiting for a person. Publishing into a flow: Release 12 |
| K2b | With double opt-in, 150 customers a key signs up in an hour receive, after confirming, their welcome | pass | `automatic.test` "150 customers signed up by a key in an hour each get their confirmation, and after confirming their welcome, with key sending off" |
| K3 | Turning key sending off holds the unreleased waves of a campaign a key started | pass | `automatic.test` "turning key sending off holds what a key started, the wave on its way included, and nothing a person did" |
| K4 | With it on, a wrong count is refused and the answer gives the right one | pass | `sendings.test` "a wrong number is refused with the right one, also after the segment was edited between the two" (`5` in the details; the second attempt with the old number refused too) |
| R1 | With ClickHouse stopped, sending, unsubscribing and every report work, and the copy catches up, each event once | pass | `sending-reports.test` "with ClickHouse stopped every report works"; `analytics-link.test` "with the store stopped sending goes on, and the copy catches up", "a one-click POST, a withdrawal, a hard bounce and an erasure finish at once, and nothing of who left remains"° |
| R2 | An exclusion of an earlier campaign holds after the retention of its messages | pass | `audience.test` "an exclusion holds after the messages of that campaign are deleted" |
| R3 | A funnel in the linked database goes from `email_clicked` to a product event of the same user ID | pass | `analytics-link.test` "a funnel goes from `email_clicked` to a product event of the same user ID" (the real query: 2 entered, half converted) |
| R4 | Counters equal the events of a sending whose events arrived late, twice and out of order | pass | `sending-reports.test` "a campaign’s figures by wave, version, language, link and domain equal its messages, whatever the order of the events" (another history at each run, its seed in the message of a failure) |
| E1 | After an erasure no table, export or webhook log holds the address, the counts are unchanged, and an import cannot subscribe it | pass | `erasure.test` "an erased person is in no new table, and an import cannot subscribe them again" (every table searched; names, rules, goals and versions of campaigns) |
| DP3c | A restored backup sends again nothing that had left: a campaign that was only scheduled then | pass | **[20A]** a copy of the volumes taken in the middle of a campaign, started under `INLET_EMAIL_HOLD`: no attempt before an answer, and nobody written to twice after it. `restore.test` "a restored campaign that was only scheduled sends nothing until a person says whether it had left", "one half sent goes on without writing twice" |
| T3 | A transactional message leaves within two seconds while a campaign of 100,000 is sent | pass | **[20A]** Handed over within 83 to 131 ms at the 95th percentile beside a real campaign of 100,000, and 73 to 164 ms beside its staging, in four runs; 0.5 s with 100 crash reports a second as well. The order is proven: `quiet-hours.test` "those who wake together leave a receipt its place"°, `waves.test` "that follows the warm-up: on day 3 …" (a receipt beside a wave) |

### 1.2 Email Delivery and Providers, section 6

| # | Claim | Status | Evidence |
| --- | --- | --- | --- |
| D3a | Scheduled for noon, moved to 14:00, then unscheduled: nothing leaves at any of these times | pass | `sendings.test` "scheduled for noon, moved to 14:00, then unscheduled: nothing leaves at any of these times" |
| D3b | Moved earlier, it leaves at the earlier time; a sent issue is not sent again | pass | `sendings.test` "moved earlier, it leaves at the earlier time, and a sent one is not sent again" (seven acts refused). An issue goes through the same routes and states |
| D15a | A sending to 10,000 stops after its first tenth when 3% bounces for good | pass | `guard.test` "10,000 stop after the first tenth when 3% bounce for good" |
| D15b | Resuming does not pause again for the same bounces | pass | `guard.test` "resumed, late news of the earlier ones does not pause it again, and new bounces do" |
| D15c | With the events cut off, it is held until a person makes it go on | pass | `guard.test` "with the events cut off it is held after two hours and goes on when a person says so" |
| D16 | A held, a failed and a capped sending each have a way forward that writes to nobody twice, unless a person accepts it | pass | `follow-ups.test` "each way forward writes to nobody twice" (four kinds, each asked for twice at once), "an unknown one only when a person accepts that somebody may receive it twice, …"; held: `sendings.test` "grown by more than a tenth at its time, …" |
| D19 | A domain on day 3 of a warm-up sends that day's volume and no more, and receipts still leave | pass | `waves.test` "that follows the warm-up: on day 3 its volume leaves and no more, and a receipt still does" |
| D2 | Killed at each point, nobody twice and nobody lost | pass | **[20A]** `acceptance-kill.test` with `INLET_ACCEPTANCE_FULL=1`, a real campaign of 6,000 killed 54 times for each provider while it is drawn, staged and sent, two runs: nobody twice, nobody lost, 183 and 149 `unknown` on Amazon SES and none on Resend. `waves.test` "a runner killed at any transaction of the second wave is followed by one that ends it: each person once"; `sendings.test` "a runner killed at any transaction, before it or after, …"° |

### 1.3 Email Content and Newsletters, section 6

| # | Claim | Status | Evidence |
| --- | --- | --- | --- |
| N3 | `{% if tag == "vip" %}` selects contacts with the tag in an issue and a campaign | pass | **[20B]** `acceptance-sendings.test` "a condition on a tag chooses what each reads, in an issue and in a campaign (newsletters section 6, EM-414)". A flow: Release 12 |
| N5 | An issue with a merge tag in its subject arrives with it filled | pass | `newsletters.test` "a merge tag in the subject arrives filled" |
| N6b | Changing the brand's colour changes none of a sent issue | pass | **[20B]** `acceptance-sendings.test` "another colour of the brand changes the page of an issue and not what was sent (newsletters section 6, EM-453)" |
| N7 | `fr-CA` readers receive the `fr` edition, with a French footer; each of the 18 languages has every string | pass | `newsletters.test` "`fr-CA` readers get the French edition and footer"; `unit/email-words.test` "%s has every string, the places of the English one, and its voice"; `subscribe.test` "opens in each of the 18 languages" |
| N8 | The reader and the feed show no braces, no condition and no personal link for an issue that uses all of them | pass | `reader.test` "the reader and the feed show no braces, no condition and no personal link for an issue that uses all of them" |
| N9a | The subscribe page works without a script and in a frame, and sets no cookie | pass | `subscribe.test` "sets no cookie, needs no script", "framed on a listed origin and nowhere else"; in a browser, `ui/email-newsletter-pages.spec` "a visitor subscribes on the page and in the embed, in three languages, without a script, in the … theme"° |
| N9b | …and answers the same for a new, a subscribed and a suppressed address | pass | `subscribe.test` "answers the same to a new, a subscribed, a suppressed and a refused address, in the same words and status" (status, headers and body equal, and the time of the answer) |
| N10 | With the archive off, the issue, its image, the feed and the sitemap answer `404` | pass | `reader.test` "the archive off: the issue, its image, the feed and the sitemap are 404" |
| N11 | Typing in a scheduled issue, or changing its brand, changes nothing that leaves until it is updated | pass | `newsletters.test` "takes the sender, the brand and the choices of its newsletter when it is scheduled, and says when they change"; `sendings.test` "typing in a scheduled campaign, or changing its brand, changes nothing that leaves until it is updated"; `ui/email-newsletters.spec` "typing in a scheduled issue says that the scheduled version is unchanged" |
| N13 | An issue for 9:00 Europe/Paris leaves at 9:00 there, in winter and in summer | pass | `newsletters.test` "9:00 in Paris, in winter and in summer, whoever scheduled it from wherever, and a change of the newsletter’s timezone moves nothing already scheduled" |
| N14 | Two people editing one issue: the second save on an old revision is refused and nothing is lost | pass | `newsletters.test` "two people edit one issue: the second is refused and nothing is lost"; in two browsers, `ui/email-newsletters.spec` "two people change the settings, and neither loses a word"° |
| N15 | The preview of a private or unsent issue is a member's, and not counted | pass | `reader.test` "a member sees an unsent issue, not counted" |
| N16a | Compiled messages pass the accessibility checks | pass | Release 10, N16a; the pages of newsletters: `ui/email-newsletter-pages.spec`°, `reader.test` "canonical, hreflang, direction, Article data" |
| N16b | …and are read in the clients of EM-404 | not verifiable here | It needs the mail clients. Open since Release 10 |

### 1.4 Email Campaigns and Flows, section 6, "Campaigns"

| # | Claim | Status | Evidence |
| --- | --- | --- | --- |
| C1 | 1,000 with the plan 5, 15, 30 and the rest: 50, 150, 300 and 500, each once, four hours apart, with nobody present | pass | `waves.test` "releases 50, 150, 300 and 500 of 1,000, four hours apart, with nobody there" (a minute before, nothing) |
| C2a | Releasing without a size is refused | pass | `waves.test` "a release without a size is refused, as is one of two sizes, …" |
| C2b | Two people pressing Release at once release one wave | pass | `waves.test` "two people press Release: one wave" |
| C3a | Pausing between a release and its first message, then resuming, sends the whole wave | pass | `sendings.test` "paused before its first message and resumed, the whole wave leaves" |
| C3b | A pause is not undone by a hundred events at once | pass | `sendings.test` "a pause stops new attempts within five seconds, and is not undone by a hundred events" |
| C4a | Deleting the segment of a draft leaves it unsendable | pass | `sendings.test` "a segment used by a scheduled campaign …" (back to draft, all deleted, then `preflight_failed`); `audience.test` "a list, a segment or a sending that is gone refuses, and never means everyone" |
| C4b | Deleting the excluded list does too | pass | The same two tests |
| C5 | Who unsubscribes, or leaves everything, between two waves receives nothing in the next | pass | **[20B]** `acceptance-sendings.test` "who leaves the list, or everything, between two waves receives nothing in the next (campaigns section 6)" |
| C6 | With a cap of 2 in 7 days, one issue that counts and one campaign: the next campaign skips the person and names them in the count | pass | `cap.test` "one issue that counts and one campaign, and the next campaign skips the person and says so", "leaves out who is over the cap now, by reason, and they are drawn all the same"° |
| C7 | At 23:00 in Tokyo and 15:00 in Paris: Paris at once, Tokyo at 8:00 | pass | `quiet-hours.test` "Paris at once and Tokyo at 8:00" |
| C8a | Two equal variants by goal: "Not enough people to tell", and A leaves | pass | `variants.test` "equal versions: not enough people to tell, and A leaves" |
| C8b | A rule by clicks is refused where nobody is tracked individually | pass | `variants.test` "a rule by clicks is refused where nobody is tracked individually, or too few" (29 of 30 refused) |
| C9 | With 20% tested and a plan of 5, 15, 30, nobody outside the test receives anything before the choice | pass | `variants.test` "with 20% tested and a plan of 5, 15, 30, nobody else receives anything before the choice" (100 hours later, nothing) |
| C10a | Held-out people receive nothing, are in no delivery figure, and count for the goal | pass | `goals.test` "held-out people receive nothing, are in no delivery figure, and count for the goal" |
| C10b | A message that changes nothing, a tenth bouncing: the shares are equal within chance | pass | `goals.test` "with a message that changes nothing and a tenth bouncing, the shares are equal within chance" (1,000 in each group) |
| C11a | A service campaign by a Creator is refused | pass | `campaigns.test` "a service campaign is refused to a Creator, and to a key even with key sending on" (`forbidden`) |
| C11b | …and with a key | pass | The same test (`insufficient_scope`, key sending on) |
| C12 | The journeys 5.2, 5.3 and 5.7 | pass | `ui/email-newsletters.spec` "creates Harbour Notes, a reader subscribes and confirms, …, moved to Friday, and leaves on Friday once; …"; `ui/email-campaigns.spec` "writes a campaign for a list and a segment, tests two subjects, sets a goal, releases 5%, …", "a bounce past the limit pauses it, the page says why, and a copy leaves out the import"; 5.7, the issue an agent drafts: `mcp/email-sending-tools.test` "with key sending off the answer of send_email_sending is the page where a person can do it (EM-150)"° |

## 2. The requirements of the coverage table

| Requirement | Status | Evidence |
| --- | --- | --- |
| EM-003, EM-007 | pass | `newsletters.test` "is refused past the most a deployment allows, and no list is left behind"; `cap.test` "is off, proposes 2 in 7 days, and is recorded"; `quiet-hours.test` "is off, to the minute, and is recorded"; `analytics-link.test` "is read by all, and changed by a person who is an Admin of both, in one project" |
| EM-005 | pass | `campaigns.test` "a database is not deleted while a sending goes on, until it is paused or stopped (EM-005)" |
| EM-020 | pass | `custom-events.test` "is on the timeline of the contact, and in what is exported of them" |
| EM-024 | pass | `welcome.test` "an import and a batch send none unless a person asks, with the number" |
| EM-037, EM-068 | pass | P11b; `audience.test` "a list or a segment that a sending depends on is not deleted, until it is over (EM-037, EM-068)"°, "a segment says which scheduled sendings it is for, and a key that may not send to many does not change whom they reach (EM-068)" |
| EM-061, EM-063 (custom events) | pass | `custom-events.test` "a segment of those who did, so many times, and of those who did not"° |
| EM-064 | pass | `goals.test` "a segment of those who reached the goal of a sending, or of any (EM-064)"; `audience.test` "a rule about a sending that has not begun is refused, since "received none" would hold for everyone"° |
| EM-080 | pass | `ui/email-messages.spec` "the code samples run as they are printed" (curl and Node executed; the event is on the timeline once) |
| EM-091 | pass | C6 (`frequency_cap`); C7 (`quiet_hours`, with its end); `variants.test` "each message says that it waits for the winner, and shows it once there is one"° |
| EM-100, EM-103 | pass | R4 |
| EM-101 | pass | `sending-reports.test` "of a test, clicks and openings in total are shown until the choice, and then nobody is told a wrong number"° |
| EM-102, EM-104 | pass | R4 (`machineClicks` apart); `sending-reports.test` "with ClickHouse stopped every report works" (in progress, scheduled); `ui/email-limits.spec` "the Overview leads to what is being sent, …"° |
| EM-105 | pass | `event-store.test` "adds hours, the time to a click, a comparison and recipient domains (EM-105)"°; `ui/email-limits.spec` "the trend by recipient domain is on Health, …"° |
| EM-106 | pass | R3; `analytics-link.test` "a click becomes one background event of the same user, once, however often it is copied"°, "removing or changing the link deletes the copied clicks, and those of another email database stay", "counts what is refused for good, and waits for what is not" |
| EM-107 | pass | R1 |
| EM-120 | pass | `campaigns.test` "writes in the activity what each did, without an address or a word of the content" |
| EM-121 to EM-123 | pass | `slack.test` "a pause is told once, with its figures and no address"; "a hold says what it waits for, and is told again for another reason only"°, "a sending that failed is told once, …"°, "an issue is told as one, …"° |
| EM-131 | pass | `webhooks.test` "an issue or a campaign that is paused, held, over or failed, once each with two workers, with figures and nobody in it (EM-131)"° |
| EM-140 | pass | `goals.test` "a goal still open keeps its messages, and refuses a shorter retention (EM-140)"; `sendings.test` "paused past the retention, it still knows whom it reached, and ends sent (EM-140)"°; `cap.test` "messages are kept for as long as it looks back (EM-140)"° |
| EM-142 | pass | R2 |
| EM-143 | pass | `sending-reports.test` "exports the issues of a newsletter, with what was sent or is written of each, a line for each language (EM-143)" |
| EM-145, EM-146 | pass | E1; `ui/email-erasure.spec`° |
| EM-150 | pass | K1e; `campaigns.test` "with key sending off a key cannot send, schedule, move, update, resume or confirm" |
| EM-151 | pass | K4; `sendings.test` "grown by more than a tenth at its time, it is held until somebody confirms the new number"; `cap.test` "for a time to come it is who the cap leaves then: those over it are sent to on Monday" |
| EM-153 | pass | `automatic.test` "with single opt-in the 101st welcome in an hour waits for a person, who releases or drops it" (told once), "what a key makes leave of a sending a person began is held too: …", "waits for a person as long as it takes, …"° |
| EM-154 | pass | `acceptance.test` "lists the tools of 8.3 that are due and no other, an agent calls each of them, and together they reach every route a key may call (EM-154, FD-021)"° |
| EM-156 | pass | `mcp/email-sending-tools.test` "that send to many are destructive and demand the number; the others say what they are"°, "never fill the number in, nor repeat a refusal with the number it gives (EM-151)"° |
| EM-157 | pass | `mcp/email-report-tools.test`, the four prompts° |
| Hub 11, restore | pass | DP3c; `restore.test` "holds whatever could send by itself, and nothing that is a draft or over", "two opposite answers at the same instant: one is refused, …", "a key does not get round the question by stopping it and following it up"; `ui/email-hold.spec` "answers whether a restored campaign had left"° |
| EM-201 | pass | `sendings.test` "its stream is not moved to a connection that has not verified the sender it was scheduled with (EM-201)" |
| EM-217 | pass | `sendings.test` "a state changes by a move of EM-217 and no other, …", "ends failed when none was accepted, then may be a draft again; stopped when some are unknown", "an audience that is empty at its time holds it, and a week later it is a draft again"; `sending-model.test`° (random histories against a model); `unit/email-sendings.test` "are the table’s"° |
| EM-218, EM-226 | pass | D16; `follow-ups.test` "once the cause is gone, between two waves and while it is paused: each once more, by the number of people", "to exclude who received the first excludes who its follow-ups reached", "a family is deleted together, …" |
| EM-221, EM-222 | pass | `sendings.test` "two runners at once release one wave, and write once to each"°; N11 (the frozen version) |
| EM-227 | pass | `guard.test` "says what its released messages wait for once the quota of the day is used up (EM-227)" |
| EM-228, EM-229 | pass | C3; `quiet-hours.test` "a night that begins between the claim and the attempt holds the message"° |
| EM-245 | fixed | A sender that a scheduled sending uses could be deleted (section 6). **[20B]** `acceptance-sendings.test` "a sender that a scheduled or a running sending uses is not deleted (EM-245)" |
| EM-250 | pass | `content.test` "a sending may be stricter than its database, never looser" |
| EM-256, EM-606 | pass | `content.test` "adds the parameters of the sending to what a tracked link leads to, and freezes them (EM-606)"; `campaigns.test` "sends a test of either version, with the name, the parameters and the values a reader gets"; `unit/email-sendings.test`, "link parameters (EM-606)"° |
| EM-260 | pass | D15; `guard.test` "nine bounces, or a share within the limit, pause nothing; a sending may be stricter, and never looser" |
| EM-262 | pass | `waves.test` "sent at once, more than 2,000 people begin with a first tenth, …"; `guard.test` "four fifths are enough as soon as it is due, …", "nothing accepted is not good news: …" |
| EM-263 | pass | `guard.test` "names the domains and the imports whose own share passes the limit, and no address"; `follow-ups.test` "leaves out what the guard named: …" |
| EM-266 | pass | `waves.test` "at once from a domain that is warming up: its page says how many wait for the next day (EM-266)"°; `ui/email-limits.spec` "a campaign that waits for a warm-up says when it should finish"° |
| EM-271 | pass | `unit/email-reputation.test` "says what each sending did to it (EM-271)"°; `sending-reports.test` "lists those of a kind that are still there, …"° |
| EM-422 | pass | `campaigns.test` "begins with the content of a template, and a template with that of a campaign (EM-422)"; `ui/email-limits.spec` "an issue and a campaign become templates, …"° |
| EM-440 (audience) | pass | `campaigns.test` "says of the audience that it is empty, that a list is gone, who is left out, and who has nothing for a tag" |
| EM-441, EM-442 | pass | `campaigns.test` "sends a test of either version, …"; `ui/email-newsletters.spec` "creates Harbour Notes, …" (phone, dark, desktop, on the web) |
| EM-452, EM-453 | pass | N7, N11; `newsletters.test` "leaves under the name its list had when it was scheduled, and says that there is another"° |
| EM-454 | pass | `newsletter-preview.test` "shows each page with what is typed, saves nothing and counts nobody"; `welcome.test` "is edited, checked and published as the confirmation message is, in the words of Inlet until then"° |
| EM-455 | not verifiable here | Every string exists in 18 languages. No fluent person has read them: [the words, one section a language](email-release-11-words.md) |
| EM-460 | pass | `newsletters.test` "a newsletter comes with its list, and both go together", "a changed address redirects until another newsletter takes it" |
| EM-461 | pass | N9; `subscribe.test` "shows the number of readers and the latest six issues only when they are switched on, …", "a private list, a page switched off and one that does not exist answer 404 alike, on the page, the embed and the act" |
| EM-462 | pass | N9b, P9; `subscribe.test` "somebody already subscribed is told by a message, once a day", "a filled hidden field subscribes nobody and says the same" |
| EM-463 | pass | `subscribe.test` "the box for tracking starts empty and its words are in the consent record", "a stranger’s tick grants nothing: …", "words changed since the page was opened are not agreed to" |
| EM-465 | pass | `welcome.test` "a welcome is sent once, when they confirm, and again never, even after leaving and returning" |
| EM-466 | pass | `newsletters.test` "has a page from its first message on, unless it is private, and only while the archive is on (EM-466)"; `reader.test` "a private issue is 404, and its reader still opens it from the message" |
| EM-467 | pass | N15 |
| EM-468 | pass | `reader.test` "each switch closes its own page, and nothing leads to one that is closed"; `ui/email-newsletter-pages.spec` "an issue is read in three languages, on a telephone and on a wide screen, …"° |
| EM-469 | pass | `reader.test` "canonical, hreflang, direction, Article data", "the feed holds the last 25 with stable identifiers, one per language"; `unit/email-share-image.test`° |
| EM-470, EM-471 | pass | `newsletters.test` "two issues of one title, and one with no Latin letter, have addresses of their own", "a reserved word is no address of an issue"; D3 |
| EM-472 | fixed | N11; `newsletters.test` "a correction changes the page, not what was sent, and says when", and **[20B]** "a title corrected once its sending ended before anything left keeps the text that the page shows" (section 6) |
| EM-473 | pass, the PRD amended | `sending-reports.test` "has the report of what follows it beside its own, and of an issue as of a campaign" (`joined_since`). The PRD spoke of those who subscribed "in the seven days after"; the follow-up takes whoever subscribed since, as EM-218 says |
| EM-474 | pass | `newsletters.test` "a key switches its cap and its quiet hours on, and never off (EM-474)"; `quiet-hours.test` "service, transactional, confirmations and tests leave in the night, and an issue unless its newsletter chose otherwise" |
| EM-475 | pass | EM-217 |
| EM-476, EM-477, EM-478 | pass | `newsletters.test` "an issue is published on the web without being sent", "a sent issue deleted leaves the archive and keeps its report", "is listed with what each did, by title and state (EM-478)" |
| EM-479 | pass | `sending-reports.test` "two sendings on one day are seen in the calendar"; `ui/email-newsletters.spec` "the calendar shows two sendings to one list on one day, …" |
| EM-480, EM-481 | pass | `page-figures.test` "counts views and presses with no visitor in any row, and refuses a placement it does not know", "a sign-up is a conversion once confirmed", "the report shows readers, the way from a view to a subscription, …" |
| EM-485 | pass | **[20B]** `ui/email-newsletters.spec` "creates Harbour Notes, …" (the readers of the newsletter open as the contacts of its list, with their filters) |
| EM-486 | pass | `newsletter-preview.test` "each of the 18 languages, with a sample until an issue has that edition, and Arabic from right to left"; `ui/email-newsletters.spec` "the previews show what readers will see, in 18 languages, and run nothing of what a team wrote" |
| EM-487 | pass | EM-154 |
| EM-600 to EM-603 | pass | `campaigns.test` "is counted as it is built, saved or not (EM-601)"; `audience.test` "narrows a list by a segment and tags, and leaves out lists, tags and an earlier campaign with its follow-ups", "a service campaign reaches who is on no list, and not who only awaits confirmation", "a list, a segment or a sending that is gone refuses, and never means everyone" |
| EM-604 | pass | `sendings.test` "who joins after the start is not added, and who is deleted before their turn receives nothing", "started, it takes its plan, its guard and the end of a pause, and refuses the rest by name (EM-604)" |
| EM-605 | pass | `campaigns.test` "is duplicated from any state, archived once over, and deleted while nothing has left (EM-605)" |
| EM-610 to EM-614 | pass | C1, C2; `waves.test` "three people and a plan of four waves: three waves, each person once", "edited after the second wave, it applies to the third", "nothing leaves by itself, not even the first; …"; `unit/email-sendings.test` "the four offered"° |
| EM-615, EM-616 | pass | C1 (each wave with its figures); R4 |
| EM-617 | pass | `variants.test` "the share is of those who can take part; a French reader of a test written only in English for B receives A, whichever wins"° |
| EM-618 | pass | C8, C9; `variants.test` "a person releases no further than the test, and then is told to choose first", "a clear winner by goal goes to the rest: %s", "silence: no rule decides on what nobody heard of, and it is held for a person" |
| EM-619 | pass | C8a; `variants.test` "what leaves after the choice is not in the figures of the test"; `unit/email-statistics.test` "Newcombe on Wilson"° |
| EM-620 | pass | C6; `cap.test` "is given by a signed-in Admin, before it starts, and by nobody else", "goes when anybody else rewrites what an Admin exempted, and the answer says so" |
| EM-621, EM-623 | pass | C7; the test of EM-474 |
| EM-622 | pass | D16 (`capped`); `ui/email-limits.spec` "sets a cap and a night, and the campaign says how many it will skip"° |
| EM-624 | pass | `goals.test` "an event before the message, after the window, or of another name reaches nothing", "a parameter narrows the goal", "the figures are written once every message had its time, and stay" |
| EM-625, EM-626 | pass | C10; `goals.test` "both groups’ time starts with the wave", "says beforehand how many people a difference needs" (3,841) |
| EM-627 | pass | `analytics-link.test` "a goal on a product event is found by user ID, and people without one are counted apart", "without the link it is not sent, and one whose link goes keeps its figures and says that it can go no further" |
| EM-630 | pass | `custom-events.test` "one event ID twice is one event, and the first stands", "an event for nobody is contact_not_found, and creates one only when asked, on no list", "takes 25 parameters, and a clock a little ahead, which is now" |
| EM-631 | pass | `custom-events.test` "lists the names with their parameters and last use, 500 at most", "events leave after their months, and with their contact" |
| EM-670, EM-671 | pass | `ui/email-campaigns.spec` "every state offers its acts and no other"; `sending-reports.test` "gives everybody a sending was for, with what became of their message, to whoever may export contacts (EM-671)" |
| EM-672 | pass | `sending-reports.test` "the list of campaigns compares them, by a period too (EM-672)" |
| EM-404, EM-405 for issues and campaigns | partial | Autosave, revisions and what is typed as a colleague saves: `ui/email-campaigns.spec` "two people write one campaign, and an unfinished rule never means everybody"°. Reading in the mail clients: N16b |
| One real message through each provider (hub 15) | partial | The adapters were proven in Release 10 against the real accounts. No issue and no campaign left through one: it waits for the owner's word |

EM-067's retry when the event store does not answer needs a signal rule, and comes with Release 12, as do EM-065, EM-632 and everything on flows.

## 3. The rows of Appendix B

| HappyMailing | Demonstrated by |
| --- | --- |
| Newsletters and their settings | EM-460, EM-486 |
| Double opt-in, honeypot, welcome message | EM-462 (the field that only programs fill), EM-465 |
| Sign-up reveals whether an address is known | N9b |
| Shared and newsletter templates | EM-422; one that belongs to a newsletter: `newsletters.test` "a newsletter comes with its list, …" |
| Autosave, for campaigns too | `ui/email-campaigns.spec` "two people write one campaign, …"° |
| Pre-flight checks, at send time too | `sendings.test` "a pre-flight that fails at its time holds it, and says which check" |
| Test sends with language and variant | EM-442 |
| Issues: draft, schedule, send, duplicate, tag filter, privacy | D3, N13, EM-476 to EM-478; the filter by tag is a segment or `tags` of the audience |
| Subscribe page, embed, archive, reader, RSS, share image, icon | N8 to N10, EM-461, EM-469 |
| Reader's preview for the owner | N15 |
| Calls to action and sharing in the reader | EM-468 |
| Web funnel by placement, sources, visitors | EM-480, EM-481: no visitor |
| Campaign targeting, exclusions, tags, link tags (UTM) | EM-601, EM-603, EM-606 |
| Waves, presets, exact count, warm-up wave | C1, EM-610 to EM-614, D19 |
| Two subjects tested, winner by hand | C8, C9, EM-618; `ui/email-campaigns.spec` "a version is chosen by a person, once, and the others receive it" |
| Automatic pause | D15, EM-263 |
| Frequency cap and quiet hours | C6, C7, EM-620 to EM-623 |
| Custom events | EM-630, EM-631 |
| Outbound webhooks, the events of sendings | EM-131 |
| Dashboard, sendings | EM-104 |
| 64 MCP tools, 3 resources, 4 prompts | 263 tools in all, 108 of them of email; the four prompts of EM-157 |

Drip sequences, exits and the simulator are Release 12's.

## 4. The routes, the codes and the tools

`acceptance.test` compares the routes that the server documents with the matrix of 7.2, calls each for every role and credential, causes every code of 7.3, and compares the tools with 8.3. All of it ran on the PRDs as they are amended here.

## 4a. Load, Docker and a restore **[20A]**

The bundled stack held to 2 vCPU and 4 GB, without ClickHouse, 200,000 contacts and 2,000,000 messages; four campaigns of 100,000, each from the same seeded database, without crash reports. The budgets are those of hub 9.3 and of the plan.

| What | Budget | Measured, 95th percentile |
| --- | --- | --- |
| Staging 100,000, the draw included | 30 s | 9.3 to 16.7 s. It took 70 s before 5864987 |
| Receipt answered: nothing else running; beside the campaign; beside the staging | 100 ms | 13 to 34; 31 to 52; 58 to 82 ms, and 139 once |
| Receipt handed over beside the campaign | 2 s | 83 to 131 ms |
| A pause: the last attempt begun after the press | 5 s | 1 ms |
| Messages a second | 300 | 398 to 401 |
| An outcome in the report | 10 s | 2.1 s |
| Memory added | 150 MB | 88 to 93 MB |
| A segment counted; with engagement; a contact searched; a report | 1 s; 5 s; 300 ms; 300 ms | 291 ms; 1.2 s; 211 ms; 60 ms |

| Deployment | Seen |
| --- | --- |
| Upgrade from 87c2e79 (Release 10) and from ddfb3af (with Support), back, and forward again | Every row equal (18,599 and 85,323); the migration 0.6 s; 1.3 to 4.7 s without service; 3,000 receipts due during each exchange, none sent twice; not taken for a restore |
| A lock on the tables of email during the start | It waits and says so; past 70 s it ends, having changed nothing, and starts again. Nothing answers meanwhile |
| arm64 and amd64 images | Both started, pages, feed and sharing images served; amd64 under emulation |
| Each screen of the journey 5.2 and 5.3 in a browser on the container, 1440 and 390 pixels | No exception, no page wider than its window |

## 5. What is not proven here

- **The words in 18 languages** have not been read by a fluent person (EM-455). The content page says that "a language that was not reviewed is not offered"; all are.
- **Messages in Gmail, Apple Mail, Outlook and Yahoo** (EM-404, N16b).
- **An issue or a campaign through Amazon SES or Resend.**
- **A sign-up form on a real site**, behind a real proxy that names the client.
- **The load beside 100 crash reports a second**: receipts are answered in 179 to 494 ms for 100 asked, and once the staging took 33 s for 30. The owner has accepted it (DECISIONS 37.19). A real amd64 processor, ClickHouse running beside, and going back with a sending in progress, which DEPLOYMENT.md forbids, were not tried.

## 6. Defects found and fixed

1. **A sender that a scheduled campaign or issue uses could be deleted** (EM-245; major: the sending is then held at its time, and nobody is told before). Only the messages that waited were looked at, and a scheduled sending has none. `senders.ts`. Test: `acceptance-sendings.test` "a sender that a scheduled or a running sending uses is not deleted (EM-245)".
2. **Correcting the title alone of an issue published on the web, whose sending had ended before anything left, also changed its text** to what was going to be sent (EM-472; minor). `issues.ts`. Test: `newsletters.test` "a title corrected once its sending ended before anything left keeps the text that the page shows".
3. **A `<colgroup>` or a `<col>` in an issue written as HTML** did not end what stood open before it, as browsers do, so words that the author had hidden could show on the page and in the feed (EM-468; minor: 6 of 20,000 broken documents). `web.ts`. Test: `unit/email-render.test` "hides whatever a browser hides, in twenty thousand documents that leave tags out", with these tags and `caption` among its own.
4. **Seven sentences in Italian, Danish, Polish, Finnish, Turkish and Hindi** that a reader would find odd (EM-455): `packages/shared/src/email/words`.
5. **Staging 100,000 took 70 s of the 30 allowed** on the reference stack (hub 9.3; major). `states.ts`. DECISIONS 39.20.
6. **A campaign to a list just imported was refused, "This took more than 20 seconds"**, until PostgreSQL had looked at the list (EM-151; major, in Release 10 too). `suppressions.ts`. Test: in `audience.test`, by 3c6c746.
7. **The kill test staged its messages by hand.** It now writes and sends a campaign through the API, and kills the server while it is drawn and staged too.

Judged, and left:

- **No unique index on the key of a campaign.** Every act that makes one holds the email database first, and `sendings.test` has two that race. The key only fills `utm_campaign`: two alike would confuse a report, and refuse nothing.
- **The address of an issue is free again once its report is deleted.** Said in `docs/EMAIL.md` and EM-477. Only an Admin deletes a report, and keeping addresses of what is gone needs a table for a rare case.
- **Somebody erased just after a copy to the linked analytics database was tried twice.** When an insert was given up, tried again and accepted, ClickHouse may still finish the first one. If the person is erased in between and that erasure ends first, the event of the first insert would come back under their user ID, with the ID of an event and no address. It takes an insert that hangs for longer than an erasure, within ten minutes. A second erasure of the same user ID removes it. Written in DECISIONS 39.10.

## For the owner: promises that changed

What the PRDs said before Release 11 was built, and what they say now, where it is not the same promise. From `git diff ddfb3af HEAD -- docs/prd`.

| Requirement | Before | Now |
| --- | --- | --- |
| EM-473 | A follow-up could reach those who subscribed in the seven days after an issue. | It reaches everybody who subscribed since, however long ago. |
| EM-466 | An issue opened on the web once it had been sent. | It opens with its first accepted message, which may be days before the last wave. With the reader off, an issue and its image answer 404 and the feed goes on without links. The link to “View in browser” is the same for all who got that edition, and that of a test answers 410 once the test is deleted. |
| EM-463 | The tracking box of the form was itself the agreement. | With a confirmation, the box is shown again on its page, empty, and only that tick agrees. Without one, the box of the form counts only for a contact it creates. A box beside words that changed since, or on a form of another site, does not count. |
| EM-461 | The subscribe page and the embed were there whenever switched on. | They answer 404 as well while the list is private. |
| EM-468 | The reader showed buttons, cards and the article, with nothing said of HTML. | The buttons and cards lead to the subscribe page. The card in the middle is only in an article long enough. An issue written as HTML is shown without its layout. |
| EM-469 | Links for one recipient were left out; an edition had its feed. | Their label goes with them, and the lines of the footer that say why a message came. An issue without an edition in the language of a feed is there in the default one. A title in Chinese, Japanese or Korean is left off the sharing image. |
| EM-479 | The calendar showed two sendings to the same people on one day. | It compares lists, not people, and says so: the same list, or a service campaign beside anything. A later wave is shown on its own day. |
| EM-480 | Every count had its referring host or `ref`. | Only views and sign-ups have it, and 2,000 lines a day at most for a newsletter; the others are counted together. |
| EM-487 | Everything but uploads was available through the API and MCP. | The preview of pages with words that are not saved is not in MCP. |
| EM-151 | The number confirmed was who would receive it now. | The same, with more said: people over the frequency cap are not in it, and those the cap frees in time receive it within the same tolerance. For one that is scheduled the cap counts at its time. Resuming asks the API for no number. |
| EM-153 | 100 people an hour and 500 a day. Turning key sending off held what a key had sent. | In any 60 minutes and any 24 hours. A question to somebody who left counts there too. What waits, waits as long as it takes, and is released with its exact number. Welcomes a key asked for wait as well. One that was paused leaves at once when a person confirms it, and says beforehand that it was paused. |
| EM-262 | Held when 80% of the messages were not heard of after two hours. | Two hours after the last one was accepted. Messages the provider gave up count as heard of. Held too when none was accepted. After somebody resumes it, only what is accepted since is asked about. |
| EM-263 | A paused sending offered a copy without the contacts that caused it. | It is stopped, and a follow-up goes to those it had not reached, without them. A domain or an import is named only when its own share passes the limit. A wave on hold stays on hold when the sending resumes. |
| EM-612 | The next wave left a set time after the one before was handed over. | Or after its last message left, when some waited for quiet hours or were sent again. It does not leave by itself while nothing was accepted and people sleep. A first step can wait for a person. |
| EM-618 | A person could choose the winner of a test, with no moment said. | Only once the whole test was released, and once for all. Choosing sends nothing by itself. The rule waits while the sending is paused or too little is heard, for two hours, and then the sending is held. A goal on a database no longer linked leaves the choice to a person. |
| EM-620 | A message counted toward the cap when it was handed over. An Admin's exemption stayed. | It counts from its last attempt. Welcomes and the test connection do not count. The exemption goes when anybody but an Admin changes the content, the test, the audience or the list. |
| EM-146 and EM-021 | Erasing or deleting a contact did not say what becomes of their place in a sending. | The place stays, with its result, and names nobody. An erasure also cleans names, rules and goals of issues and campaigns, and the key or web address made of a name: an address already shared then answers 404. Custom events of *other* contacts that mention the person are not reached. |
| EM-140 | Messages went when their time was over. | Those of a goal still open, and of a sending that is not over, stay until it is, however long it is paused. Custom events have a time of their own. |
| EM-106 | Linking copied events to analytics, and changing the link deleted the copied clicks. | Only from the moment of the link on, a click once a machine is ruled out. Other copied events stay when the link goes. Whoever changes it is told which goals end. Taking it away needs an Admin of the email database alone. When a contact gets another user ID, the clicks under the old one are deleted. |
| EM-143 | Exports of contacts, messages, reports and issues. | The people of a sending too. An issue deleted once sent is not in the export of issues. |
| EM-218 | A follow-up of any sending that was over. | One called `failed` that reached somebody can be followed too. It sends the winner of a test, or A. Deleting a sending deletes its follow-ups; one that was sent is not deleted alone. After a restore, only a signed-in person follows up what had begun. |
| 7.2 | No row for it: an Admin changed the cap and the quiet hours. | A Creator may take one newsletter out of the frequency cap or the quiet hours. A key may not. |
| AN-185 | No erased ID was kept but by a pending erasure. | While a batch of email events is on its way to analytics, its record holds the user IDs in it, an erased one too, until it is answered or ten minutes after it was last asked. |

## 7. Notion pending

**Done on December 27, 2026:** the pages were brought to the mirror and read back equal. What follows is the record.

The PRDs live in Notion and are mirrored in `docs/prd`. Nobody could write to those pages while this release was built: **the mirror is ahead**, and each page below has to be brought to it. Take the paragraph as it is in the mirror; `git diff 87c2e79 -- docs/prd` shows every word. Then run `node scripts/prd-parity.mjs` on an export of the page.

| Page | Changed |
| --- | --- |
| [Email](https://app.notion.com/p/43fd33dfffca814b8f91fd0552c28418) | Status, date. EM-021, EM-024, EM-032, EM-034, EM-035, EM-037, EM-061, EM-063, EM-064, EM-068, EM-091, EM-103, EM-105, EM-106, EM-107, EM-120, EM-121, EM-131, EM-140, EM-143, EM-146, EM-150, EM-151, EM-153, EM-154, EM-156. 7.1: `/lists`, `/held`, `/events` with `/analytics-link`, the public addresses. 7.2: the row "Make stricter", and three new rows, Newsletter, Timezone, and Issue, "Publish on the web, correct its page". 8.1: Messages, Settings, The send dialog. 8.2, whole. 11: Reliability. 15: Releases 10 and 11 |
| [Email Delivery and Providers](https://app.notion.com/p/43fd33dfffca81a6becec2a26e5c83c0) | Status, date. EM-217: the rows `held` and `paused`, the paragraph after the table. EM-218. EM-220: the rows `queued`, `unknown`, `skipped`, `canceled`. EM-224, first point. EM-227, EM-246, EM-262, EM-263 |
| [Email Content and Newsletters](https://app.notion.com/p/43fd33dfffca8148831ed8bbab0c9fc4) | Status, date. EM-405, EM-407, EM-453, EM-460, EM-461, EM-462, EM-463, EM-465, EM-466, EM-468, EM-469, EM-470, EM-472, EM-473, EM-476, EM-477, EM-479, EM-480, EM-481, EM-486, EM-487. Section 4: `/newsletters`, `/issues`, `/preflight` |
| [Email Campaigns and Flows](https://app.notion.com/p/43fd33dfffca814c904dcaed8e7f5f55) | Status, date. EM-600, EM-601, EM-602, EM-604, EM-605, EM-606, EM-612, EM-613, EM-618, EM-619, EM-620, EM-621, EM-624, EM-625, EM-626, EM-627, EM-630, EM-631, EM-671. Section 4: `/campaigns`. A.1 |
| [Foundations](https://app.notion.com/p/3ddd33dfffca813c87daf018eec9aeb4) | Status. The release table: 10 and 11 |
| [UX Analytics](https://app.notion.com/p/3ddd33dfffca813bb4ffc83baa908d65) | Date. AN-049, AN-184, AN-185 |

**Left pending by Customer Support** (Release 13, stages A and B), from [GAPS.md](../GAPS.md#documents): Customer Support: status, SU-004, SU-012, SU-015, SU-017, SU-072, SU-082, SU-085, SU-100 to SU-104, SU-110, SU-141, SU-142, SU-153, SU-162, SU-163, SU-165, SU-167 to SU-169, sections 5.7, 7.2, 7.4, 8.1, 8.3, 9.4, 12 and 13. Crash Reports: CR-122. UX Analytics: AN-128, AN-205. Foundations: status, FR-088, section 28.

## 8. Commands

Run on December 26, 2026, on a machine shared with another project's suites and with the measures of section 4a. Test slots 5 and 6.

| Command | Result |
| --- | --- |
| `npx vitest run test/integration --shard=1..4/4`, in `apps/api`, on `bc549cd`: the whole integration set, not run since the last changes of Tasks 18 and 19 | 138 files: 2,885 passed, 1 failed. The one that failed is the new test of defect 2, written while the shard ran and before its correction |
| `npx vitest run test/integration/email-acceptance-sendings test/integration/email-newsletters test/integration/email-schema`, before the corrections | 3 failed, 89 passed: defects 1 and 2, and a mistake of the test on the brand |
| The same with `email-connections` and `email-subscribe`, after them | 149 passed |
| `npx vitest run test/integration/email-acceptance test/integration/openapi` | 5 files, 55 passed |
| `npx vitest run test/integration/email-reader test/integration/email-newsletter test/integration/email-welcome test/integration/email-domains test/integration/email-page-figures` | 6 files, 103 passed |
| `npm run test:unit -w @inlet/api` | 55 files, 1,553 passed, 15 skipped |
| `npm run test -w @inlet/mcp` | 26 files, 207 passed |
| `npm run typecheck` | no error |
| `npm run openapi` | `docs/openapi.json` unchanged |
| `npx playwright test --project=ui e2e/ui/email-newsletters.spec.ts -g "creates Harbour Notes\|18 languages"` | 2 passed |

### The final run

The product is that of `a846cb9`, the last commit that changes it. Two commits after it change only tests: `7d56ef1`, on which everything but the browser ran, and `ba283d6`, on which the unit tests of the API and the type check ran again, then the browser.

| Command | On | Result |
| --- | --- | --- |
| `npx vitest run test/integration --exclude '**/*kill*' --shard=1..3/3`, in `apps/api`, the three at once | `7d56ef1` | 137 files, 2,898 passed |
| `npx vitest run test/integration/email-acceptance-kill test/integration/email-delivery-kill`, alone | `7d56ef1` | 2 files, 5 passed |
| `npm run test -w @inlet/mcp` | `7d56ef1` | 26 files, 208 passed |
| `npm run test -w inlet-sdk` | `7d56ef1` | 31 files, 653 passed |
| `npm run build -w @inlet/web` | `7d56ef1` | built |
| `npm run test:unit -w @inlet/api` | `ba283d6` | 55 files, 1,553 passed, 15 skipped |
| `npm run typecheck` | `ba283d6` | no error |
| `npx playwright test`: every browser test, unsharded, on one server | `ba283d6` | 466 passed, in 44.5 minutes |

Two tests were wrong, and the product was not:

- `config-databases.test`, "applies the baseline to a fresh database", passed its limit of 30 s in an earlier run. `drop database` waits for a checkpoint of PostgreSQL, which writes what the suites before left in memory: 14 s once, 0.4 s when repeated at once. It has the limit of the upgrade tests now (`7d56ef1`).
- `unit/email-media-images.test`, "stops a drawing made to take forever", failed on `7d56ef1`: its drawing takes 10.2 to 10.4 s when drawn alone, and the limit is 10 s, so it sometimes ended in time and was rightly accepted. The next test failed with it, 18 accepted of the 20 places, for the two drawings left in the queue. The drawing now takes over a minute (`ba283d6`).
