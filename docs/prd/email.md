# Inlet — Email PRD

## Document Status
**Status:** Release 10 shipped on December 24, 2026. Release 11 built on December 26, 2026, not released yet. Release 12 specified, not built (section 15).
**Product:** Inlet — Email capability
**Language:** English
**Foundations:** Accounts, roles, keys, notification plumbing, outbound webhooks (FD-034), stored credentials (FD-035), export, deletion, deployment, brand, the project's erasure (FD-033) and MCP conventions are on the Foundations PRD and are not repeated here.
**Subpages:** Email Delivery and Providers (`EM-200` to `EM-299`) · Email Content and Newsletters (`EM-400` to `EM-499`) · Email Campaigns and Flows (`EM-600` to `EM-699`). This page holds what they share (`EM-001` to `EM-199`).
**Sources:** the HappyMailing codebase, whose features this capability ports (Appendix B); the product-owner decisions of December 23, 2026 (section 14); the market and provider research in Appendix A.
**Notion page:** https://app.notion.com/p/43fd33dfffca814b8f91fd0552c28418
**Repository mirror:** `docs/prd/email.md`
**Last revised:** December 26, 2026

> **Positioning in one line.** Write to the people your signals are about. Inlet lets a team send the newsletter, the launch campaign, the onboarding flow and the receipt from its own server, through the mail provider it chooses, to people it already knows from their feedback, their crashes and their usage. It is not Mailchimp: no per-contact price, no tracking of people who did not agree to it, and no second list of who may be written to. It is not a mail server either: a provider delivers.

## 1. Summary
Email is Inlet's fifth capability. A team creates an **email database** in a project. It holds **contacts**, the **lists** they subscribe to, one set of **suppressions**, and everything sent to them: **newsletters** with public pages, **campaigns** released in waves, automated **flows**, and **transactional** messages sent one at a time by a backend.

Every message, whatever its kind, goes through one queue and one **provider connection**. Resend and Amazon SES are the first two providers. Inlet itself renders the message, decides who may receive it, counts opens and clicks, handles unsubscribes and retries; a provider only delivers and reports what happened. Changing provider changes a connection, not a campaign.

Because a contact may carry the same user ID as the SDK, email closes a loop the other capabilities open. A crash group resolved in a release becomes a message to the people it hit. An answer to a one-question email becomes a submission in a feedback database. An onboarding flow stops when the product event it was driving happens, and a campaign is judged by what people did next rather than by whether an image loaded.

## 2. Problem
Inlet tells a team what users say, what breaks and what they do. It gives no way to answer. The team exports user IDs, joins them to addresses in another tool, and writes from a product that knows nothing about the crash or the request that prompted the message.

That other tool is usually three: one for newsletters, one for lifecycle marketing, one for transactional mail. Each has its own contacts, its own unsubscribes and its own price per contact. A person who leaves one keeps hearing from the others.

HappyMailing, the owner's self-hosted application, merged the three. It proved the feature set and showed where a merge goes wrong: newsletter subscribers and marketing contacts stayed separate, bounces on transactional mail were not processed, an unscheduled issue still went out, and everything was written against one provider. This capability brings its features into Inlet on one contact, one queue and a provider adapter, and corrects those faults (Appendix B).

## 3. Goals and Non-Goals
### 3.1 Goals
- Hold one contact per person per email database, with one consent state per list and one suppression list that every kind of message obeys.
- Port every feature of HappyMailing, or say in Appendix B why one changed.
- Deliver through Resend or Amazon SES behind one adapter contract, so that a further provider is one module and no change to anything above it.
- Never send twice where the provider allows it, never send to someone who left, and say plainly when an outcome is unknown.
- Work entirely on PostgreSQL. With the ClickHouse event store enabled, add long event history, hourly detail and funnels that mix email with product events.
- Respect the recipient: consent recorded with its proof, one-click unsubscribe, individual tracking only with consent, and public pages that work without cookies or accounts.
- Use what Inlet knows: crash groups, feedback submissions and product events as audiences, triggers, exits and goals.
- Make every reading and state-changing feature available through MCP, while keeping sends to many people in human hands unless an Admin decides otherwise.

### 3.2 Non-Goals
- Account mail for Inlet itself. Password reset and emailed invitations stay outside the platform (Foundations section 4), even once a provider is connected.
- Running a mail server, managing dedicated IPs or IP pools, or an SMTP endpoint that accepts mail from other applications.
- Paid subscriptions, sponsorships, referral programmes, comments on issues.
- A built-in AI writer. An agent writes through MCP with the team's own model.
- An SDK module. An address accepted from a client could subscribe a stranger, so contacts come only from a server key, a signed-in user or a public subscribe form (EM-013). The product events a flow listens to already arrive through `inlet-sdk/analytics`.
- Other channels: SMS, push, in-app messages, chat. Conversations with people, by email included, are Customer Support's, which sends through an email database (Customer Support SU-050); messages inside the application are In-App Messages'.
- Open self-service tenants. One email database serves one product or brand of the team.
- A HappyMailing importer. There is no instance to migrate; contacts and suppressions import from CSV (EM-017, EM-056).

## 4. Concepts
- **Email Database:** A database of type `email` inside a project (Foundations FD-001), with an ID prefixed `eml_`. Holds contacts, lists, content, sendings, messages and delivery settings of one product or brand.
- **Contact:** One person at one address in an email database. May carry the **user ID** the SDK uses.
- **Attribute:** A named scalar value on a contact, such as `plan` = `pro`. Used in personalisation and in segments.
- **Tag:** A label on a contact, with no meaning to Inlet.
- **List:** Something a contact subscribes to: a newsletter, product updates, a static audience. Every marketing message is sent under exactly one list, and an unsubscribe leaves that list. Lists replace HappyMailing's audiences and its separate newsletter subscribers.
- **Subscription:** The state of one contact on one list: `pending`, `subscribed` or `unsubscribed`. A contact the team took off a list has none.
- **Opt-Out:** The memory that an address left a list or left everything, kept as a keyed hash so that it outlives the contact (EM-057).
- **Consent Record:** The proof behind a subscription or a tracking choice: what was asked, where, when, in which language, and how it was confirmed. Append-only.
- **Suppression:** An address that must not be written to, with a reason. Applies to the whole email database.
- **Segment:** A saved rule over contacts, evaluated when it is used.
- **Signal Rule:** A segment rule that reads another capability of the same project: a crash group, a feedback database, a product event.
- **Stream:** What a message is for: `transactional`, `service` or `marketing`. Decides which connection and sender it uses, which suppressions apply and whether it may be tracked.
- **Transactional Message:** A message to one person that they or their action asked for: a receipt, a security alert. Sent through the API.
- **Service Campaign:** A campaign about something that concerns the person's use of the product — an incident, a fix, a change of terms — and that promotes nothing. Not tied to a list.
- **Newsletter:** A publication with a list, a brand, issues and public pages. Specified in Email Content and Newsletters.
- **Issue:** One number of a newsletter.
- **Campaign:** One message to an audience, released at once or in waves. Specified in Email Campaigns and Flows.
- **Flow:** An automation that takes contacts through steps. Replaces HappyMailing's sequences.
- **Sending to Many:** Any act whose effect is mail to more than one person: EM-150 lists them.
- **Sending:** Whatever produces messages: an issue, a campaign, a flow step, a transactional call, a confirmation or welcome message, a test.
- **Message:** One email to one contact or address, from one sending. The unit that is queued, delivered, counted and shown in the log.
- **Provider Connection:** An account at a mail provider that an email database sends through, with its credential and its capabilities. Specified in Email Delivery and Providers.
- **Test Connection:** The connection every email database starts with. It accepts messages, simulates what a provider reports, and delivers nothing.
- **Sender:** A From name and address, a reply-to address, a postal address and a brand.
- **Event:** Something that happened to a message: accepted, delivered, delayed, bounced, complained, opened, clicked, unsubscribed.
- **Goal:** The product event a sending hopes for, within a window. How a sending is judged.
- **Guard:** The rule that pauses a sending when bounces or complaints pass a threshold.

## 5. Primary User Journeys
### 5.1 Set Up
1. A Creator creates an email database. It works at once on the test connection: they can add contacts, write and send, and see every message in the log marked as a test.
2. An Admin opens Delivery, chooses Amazon SES or Resend and pastes a credential. Inlet checks it, says what the account may do and what is missing — "This SES account is in the sandbox: 200 messages a day, verified recipients only."
3. They add a domain. Inlet shows the DNS records to create and checks them until they are found.
4. They create a sender and assign the connection to the transactional stream, the marketing stream or both.

### 5.2 Publish a Newsletter
1. A Creator creates the newsletter "Harbour Notes", sets its brand, languages and sender, and shares its subscribe page.
2. A reader subscribes, receives a confirmation message, presses Confirm on the page it opens, and is subscribed. The consent record keeps the wording they saw.
3. The Creator writes an issue, previews it on desktop, mobile and dark backgrounds, reads the pre-flight results, sends a test to themselves and schedules it for Thursday 9:00 in the newsletter's timezone.
4. On Wednesday they move it to Friday. It leaves on Friday, once.
5. The issue appears in the web archive and the RSS feed when it is sent. Its report shows deliveries, clicks and unsubscribes, and what the public pages brought.

### 5.3 Release a Campaign in Waves
1. A Creator writes "Offline mode is here", targets the list Product updates and the segment "Pro, on mobile", tests two subjects, and sets the goal `offline_enabled` within seven days.
2. They release 5%. The guard finds nothing after four hours and the plan releases the next wave by itself.
3. The second wave reaches addresses from an old import, and hard bounces pass the threshold. The campaign pauses and Slack says why. The Creator stops it, excludes the tag of that import in a copy, and sends the copy to those who have not received it.
4. The report compares the share of recipients who enabled offline mode with the holdout group that received nothing.

### 5.4 Tell People Their Bug Is Fixed
1. A crash group hit 41 user IDs, 33 of whom are contacts. A developer resolves it in 1.5.1.
2. On the group's page they choose Write to the people affected. A service campaign opens with the segment "Hit by this crash group" and a short template.
3. They edit two sentences and send. Eight people without a contact are counted, not guessed.

### 5.5 Stop an Onboarding Flow When It Worked
1. A flow starts when a contact joins the list Trials: a welcome at once, then a wait of up to three days for `project_created`.
2. A person who creates a project in the first hour leaves by the goal and never receives "Need a hand creating your first project?".
3. The flow's report shows how many reached the goal at each step.

### 5.6 Send a Receipt
1. A backend calls the message route with the template `receipt`, the address, the values and an idempotency key.
2. The call times out on the way back and the backend repeats it. The same message ID returns, and the person receives one receipt.
3. Support later searches the address in the log and reads "delivered to Gmail at 14:02".

### 5.7 The Agent Loop
1. A coding agent with the project's secret key drafts the monthly issue from the release notes, checks it, and sends a test to the project's members.
2. It cannot send the issue: the email database does not let keys write to many people. It answers with the link to the issue for a person to send.
3. An Admin who wants a fully automated digest turns on key sending for that database. The agent must then repeat the exact number of recipients to send.

### 5.8 Leave
1. A reader presses their mail client's Unsubscribe button. Their subscription ends at once, with no page to open.
2. Another follows the link in the footer, sees the lists they are on, keeps the newsletter and leaves the rest.
3. A later CSV import that contains both addresses changes neither choice, and the import report says so.

## 6. Functional Requirements
### 6.1 Email Databases
- **EM-001:** A Creator or Admin shall be able to create an email database in a project. It shall have a stable public ID prefixed `eml_`, a name, a default timezone, a default language, one public list named "Product updates" with double opt-in, the test connection assigned to every stream with a sample sender, and the shared surface of Foundations FD-002. Creating one needs nothing from the operator: its signing secret, which signs public links, is kept as the secret of UX Analytics AN-017 is, never returned and apart from Foundations FD-035, so that losing the operator's key breaks no unsubscribe link.
- **EM-002:** An email database shall depend on no optional service. Everything in this PRD shall work without ClickHouse except what needs it by nature: the reports of EM-105, the link of EM-106, and the triggers, waits, exits, goals and segment rules on product events. Each says so where it is offered.
- **EM-003:** The settings of an email database shall be: default timezone and language, tracking (EM-250), retention (EM-140), the frequency cap and quiet hours (EM-620, EM-621), key sending (EM-150), the analytics database it is linked to (EM-106), where replies go (EM-660), and the delivery settings of Email Delivery and Providers. An Admin of the database or the project may change them; a Viewer may read them, a stored credential excepted (Foundations FD-035).
- **EM-004:** Deleting an email database shall permanently delete its contacts, consent records, lists, segments, content, newsletters, sendings, messages, events, reports, suppressions, connections with their credentials, webhooks, memberships, invitations, notification settings and queued deliveries, stop the email channel of the support databases linked to it (Customer Support SU-050), enqueue its media for purge, and record its rows in the event store for removal (Foundations FD-005). Its public pages, unsubscribe links and tracked links shall stop resolving at once. Its messages, their events and what the provider reported are erased from PostgreSQL in the minutes that follow; until then nothing can read them or send them. The impact shall be reported as contacts, subscribed contacts, newsletters, sendings in progress, messages kept and support databases linked.
- **EM-005:** Deletion shall be refused with `email_sending_in_progress` while a sending is in progress, until it is paused or stopped, and with `support_replies_pending` while replies of a linked support database wait to leave, unless the Admin accepts to lose them (Customer Support SU-050). The warning shall say that people who receive earlier messages will no longer be able to unsubscribe through their links; when marketing was sent in the last 60 days, it shall add that several countries require those links to work for 30 to 60 days, and give the date from which that no longer applies. Deleting the project is refused in the same way. It shall say that the export contains the suppressions and opt-outs, which must be carried to any tool that writes to these people next, and that an opt-out of a deleted contact is not in it, only a keyed hash of the address being kept.
- **EM-006:** Deleting an email database shall delete nothing at the provider. The warning shall name the domains, webhooks and queues that remain there. Nor does deleting a domain in Inlet: the answer says that it remains there. What remains is named for each connection by its ID, since two may share a name.
- **EM-007:** An email database shall hold at most 1,000,000 contacts, 100 lists, 200 segments, 50 newsletters, 100 active flows and 100 sending domains, bounds the operator may change (Foundations FD-032). An import holds at most as many lines as a database may hold contacts. An action past one is refused with `email_limit_reached`, naming it.

### 6.2 Contacts
- **EM-010:** A contact shall have an address, unique in the email database, and optionally a user ID, a first name, a last name, a company, a language, a timezone, attributes and tags. It shall record its source, its creation time and, when it has one, its last message time.
- **EM-011:** An address shall be trimmed, its domain converted to lower case and to its ASCII form, and compared without regard to case. The address shall be kept as given for sending. An address without a valid domain name, longer than 254 characters, with a control character, or with a character outside ASCII before the `@`, which the providers refuse, or with one that an address allows there only between quotes, is refused with `invalid_email_address`.
- **EM-012:** A user ID shall be the opaque string of Foundations FD-016, at most 128 characters, refused when it is a placeholder (UX Analytics AN-016), and carried by at most one contact of an email database. Setting an ID another contact holds shall be refused with `user_id_taken`, naming that contact, unless the request says to move it.
- **EM-013:** A contact shall be created or changed only by a secret key, a signed-in Creator or Admin, or a public page of a newsletter (EM-460). A publishable key shall do nothing in an email database, and a user ID shall never be accepted from a public page.
- **EM-014:** Creating or updating shall be an upsert by address or user ID. An omitted field is left as it is, a null clears it, attributes merge key by key with null removing a key, and tags are added, removed or replaced as the request says. A language or a timezone that does not exist is refused, or left empty and reported by an import. An upsert shall never change a subscription, a suppression or a tracking choice unless the request names it, and then under EM-032, nor an address except as EM-023 says.
- **EM-015:** Attributes shall be strings of at most 500 characters, finite numbers, booleans or RFC 3339 instants, under at most 100 keys matching `^[A-Za-z][A-Za-z0-9_]{0,63}$` and 16 KiB in all per contact. A database shall hold at most 500 distinct keys, listed with the types observed. A contact shall have at most 50 tags of at most 64 characters, compared without regard to case.
- **EM-016:** A batch route shall upsert up to 1,000 contacts in one request, each succeeding or failing alone, and answer per item.
- **EM-017:** A Creator or Admin shall be able to import contacts from a CSV of at most 50 MB, uploaded as a file or pasted. The import shall parse quoted fields, embedded commas and line breaks, a byte-order mark, and comma, semicolon or tab separators; show the first rows and let the person map each column to a field, a new or existing attribute, tags or nothing; and run in the background, reporting contacts created, updated, unchanged and refused with the line and reason of each refusal. The file is in UTF-8; another encoding is refused, naming the line.
- **EM-018:** An import that subscribes contacts to a list shall require the person to state where the consent comes from, in words kept on every consent record it creates (EM-034). It shall never subscribe a contact who left that list, whether or not they are still a contact (EM-057), or who is suppressed, and shall report how many it left alone. A column of statuses, as other tools export, shall be mapped to `subscribed`, `unsubscribed` or a suppression reason, so that opt-outs arrive with the contacts; one may also be `pending`, which asks nobody again, or be ignored, and `unsubscribed` without a list leaves everything. An import none of whose first status words is explained does not start; the line of a word that is not explained is refused and reported, because it may be an opt-out, and the interface asks for the meaning of each word it has seen. A list named both for the whole file and by a column is refused. A name, a tag or an attribute that cannot be stored is left out and reported, and never costs the line its opt-out. The file and the list of refusals shall be deleted seven days after the import, or by an erasure that concerns them.
- **EM-019:** A Viewer or above shall be able to list and search contacts by address, name, company or user ID, filter them by list and subscription, tag, language, suppression, source and segment, sort them by creation or last message, and page through all of them with a cursor. The total shall count what the filters match.
- **EM-020:** A contact's page shall show its fields, its subscriptions with the consent records behind them, its tracking choice, its suppression if any, the flows it is in, its messages, and one timeline of messages, events, subscriptions, flow steps and the custom events of EM-630. When it carries a user ID, the page shall link to the crash reports, submissions and analytics profile that carry it, in the databases the reader may open, and to the support conversations held with that ID or that address (Customer Support SU-104).
- **EM-021:** A Creator or Admin shall be able to edit a contact, and an Admin to delete one. Deletion shall remove the contact, its subscriptions, consent records, flow positions and custom events, skip its queued messages, and replace its address on the messages kept by a mark that they belong to a deleted contact, so that counts stay true. The content, values and diagnostics of those messages go too, since a later erasure could no longer find them, and so do test messages that show the contact's values. Their place in the audience of a sending stays, in its group and with its result, and names nobody. Its suppression and its opt-outs shall remain (EM-057), and the dialog shall say so and point to erasure (EM-145).
- **EM-022:** Bulk actions shall add or remove tags, subscribe or unsubscribe, and delete, on a selection or on everything a filter matches, stating the exact count before they run. Subscribing in bulk follows EM-018 and always states the consent. The number holds for the person or key that confirmed it, and never more contacts are changed. A bulk action runs in batches; it stops when its segment or its list has changed, and one left unfinished says so.
- **EM-023:** A contact's address shall change only when a request names the contact by its ID or its user ID and gives the new address as a change. An upsert whose user ID belongs to a contact with another address is refused with `address_change_required`, naming the contact, unless it says `changeAddress: true`. When another contact holds the new address, or the two belong to two contacts, the answer shall be `contact_conflict`, naming both; contacts are not merged. The opt-outs and the suppressions `complaint`, `manual` and `unsubscribed_all` of the old address shall apply to the new one as well, and `hard_bounce` shall not. Subscriptions to lists with double opt-in return to `pending` until the new address confirms, and the others move. The contact keeps the keyed hashes of its former addresses, so that a link sent to one of them still acts on it. A complaint, a manual suppression or a record that the person left everything, when it reaches a former address later, applies to the present one too, unless another contact now holds the former; an entry a provider's list merely repeats does not. Messages not yet sent go to the new address after the checks of EM-054, except transactional ones, which keep the address they were given.
- **EM-024:** A write to many contacts at once — a batch, an import, a bulk action — shall by itself send no confirmation or welcome message and start no flow, and shall change no address: `changeAddress` is for one contact at a time. A person may ask for each, which is a sending to many and states its number (EM-151). The welcome is offered only for a list that has one switched on. Putting contacts on a double opt-in list in this way requires a stated consent, as an import does; without one the contacts are written, that subscription is refused, and the answer says so. Asking for confirmations takes the place of a stated consent, whatever the setting of the list.

### 6.3 Lists, Subscriptions and Consent
- **EM-030:** A list shall have a stable ID prefixed `lst_`, a key unique in the database, a name and a description in each language the team writes, a sender, whether it is **public**, whether it asks for **double opt-in**, on when it is created, and the confirmation message that goes with it (EM-464). A public list appears in the preference centre (EM-040). A list that is not public can be joined only by the team or a key, and left by anyone on it. A newsletter owns one list, created and deleted with it.
- **EM-031:** A subscription shall be `pending`, `subscribed` or `unsubscribed`. It becomes `pending` when double opt-in awaits confirmation, and `subscribed` by confirmation, by a single opt-in, or by an authorised request that records consent. It becomes `unsubscribed` only by the person's own act: on a public page, in their mail client, by a complaint on a message of that list, by an imported opt-out, or by a request the team records on their behalf, which says so. When the team, a key or a flow **takes a contact off** a list, the subscription is deleted and a consent record appended: it is not an unsubscribe, and the contact can be put back.
- **EM-032:** Only the person shall be able to undo their own unsubscribe: from the preference centre their own message leads to, or by confirming. Whatever a list's setting, an address that left it and is given on a subscribe form always needs a confirmation. An import, an upsert, a batch, a bulk action, a flow or a key that asks to subscribe a contact who left shall be answered, for that contact, with `contact_unsubscribed`. A request for one contact may ask for a new confirmation message instead, at most once in 30 days per contact and list; asked by a key, it counts toward EM-153. The 30 days of a question that waits for a person (EM-153) begin when it is released. Nor shall anyone but the person turn a refusal of individual tracking into an agreement.
- **EM-033:** Subscribing one contact through a key or by hand to a double opt-in list shall send the confirmation unless the request states that consent was already confirmed and where. A confirmation is a transactional message: it uses that stream's connection and default address, which is verified there, with the list's From name, brand and reply-to address, and the rules of EM-051, except that `unsubscribed_all` does not stop it, since confirming is how a person returns.
- **EM-034:** Every change of a subscription or a tracking choice shall append a consent record: the contact, the list or the purpose, the new state, the time, the source (a public page and its placement, an import, a key, a user, a mail client, a complaint), the version and text of the wording shown when there was one, since for a plain form of another site nobody knows it, the language, the page's address without its query, and for a confirmation the time of the request it confirms. It shall never hold the requester's network address or user agent. Records are kept while the contact exists and are exported with it.
- **EM-035:** A confirmation link shall carry a single-use secret, valid for seven days. The page it opens shall subscribe only when the person presses Confirm, because scanners open links. A `pending` subscription not confirmed in 30 days shall be deleted, and with it a contact that a subscribe form created and that has nothing else: no user ID, attribute, tag, other subscription or message. A confirmation that waited is given a fresh link when it leaves. Whoever asks, and whatever the list, an address shall receive at most one confirmation an hour and three a day from an email database; a request beyond is answered as any other and sends nothing. One that still waits to leave counts, whatever its age, and the limit follows the address, by its keyed hash, for a day after its contact was deleted or erased. The seven days begin when the message leaves. The 30 days of a subscription whose confirmation waits for a person (EM-153) begin when it is released. Somebody who joins several lists at once is asked for the first; the page that follows a confirmation leads to the preference centre, where a pending list can be accepted.
- **EM-036:** A list may add its new subscribers to other lists ("Also subscribe to"), which replaces HappyMailing's synchronisation of a newsletter to an audience. The subscribe page shall name those lists beside the form, the consent records shall name them, and leaving one shall not leave the other. It applies when the subscription becomes `subscribed`, never to earlier subscribers without a bulk action. The confirmation covers the lists it names; a list the person has left is not joined again; and lists added in this way add no further ones. Where the subscription was not confirmed, a list with double opt-in asks for its own confirmation, or is left out of a write to many. An undo, and a choice made in the preference centre, join the list named alone (EM-040).
- **EM-037:** Deleting a list shall demand its exact name, state its subscribers and the campaigns and flows that use it, and be refused while a scheduled, held, running or paused sending or an active or paused flow depends on it, leaves it out, or names it in a rule or a segment of its audience (`list_in_use`). Unsubscribe links of messages sent under it keep answering that the person has left it. No sending shall ever widen its audience because a list or a segment it names has gone: it becomes invalid and cannot be sent until a person fixes it. A tag that nobody carries any more matches nobody; as an exclusion, pre-flight warns. A list created later is a new list, whatever its key: who left the old one is not remembered on it, which the dialog says, and putting people on it needs a consent of its own.

**Preference centre and unsubscribe**
- **EM-040:** Every marketing and service message shall link to a preference centre: a public page, in the contact's language, that shows the public lists with their descriptions and the contact's state on each, and any private list they are on, to leave only. It lets the person join or leave each one, leave everything, change their first name and language, pause marketing for 30 or 90 days, and accept or refuse individual tracking (EM-251). Saving one choice shall change nothing the person did not touch. A link sent to an address that is no longer the contact's, a confirmation link included, used or not, shows nothing of the contact and can only leave everything. While marketing is paused, campaign and issue messages are skipped for that reason and a flow goes on without its messages.
- **EM-041:** Every marketing message shall carry the headers `List-Unsubscribe`, with one HTTPS address, and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. A `POST` to that address shall unsubscribe the contact from the message's list, need no cookie, accept both form encodings, never redirect and be harmless when repeated. A `GET` to it shall show the unsubscribe page and change nothing (RFC 8058).
- **EM-042:** An unsubscribe shall take effect at once for every message not yet handed to a provider, whatever kind of sending holds it, with one exception, at most 15 minutes long: a batch repeated after an unanswered call (EM-224), whose messages may already have left. Unsubscribe links shall never expire: they carry the contact's ID, a keyed hash of the address, the list and the sending under the database's signing secret, not a record that retention deletes. They act on that contact, whatever its address has become, and on whoever holds the address now, and record the opt-out even when there is neither.
- **EM-043:** Leaving everything shall set every subscription to `unsubscribed` and a suppression of reason `unsubscribed_all`. Joining a list afterwards, from the preference centre or by confirming, shall lift the suppression and join that list alone.
- **EM-044:** The page shown after an unsubscribe shall offer an optional reason — too many, not relevant, never signed up, other — stored with the consent record and counted per sending, and one press to undo. Leaving everything offers both too, for a person who was on no list as well. An undo joins a private list again only when that unsubscribe had ended a subscription.
- **EM-045:** An unsubscribe shall count against the sending whose message carried the link, and against no other. Undone from the page that follows it, it is no longer counted.
- **EM-046:** Public pages of this capability shall use no cookie and no browser storage, load nothing from a third party, carry `noindex` when they hold a token, and never reveal whether an address is known: a subscribe form answers the same way in every case.

### 6.4 Suppressions
- **EM-050:** A suppression shall have an address, a reason, a time, a source, and a note. The reasons are `hard_bounce`, `complaint`, `unsubscribed_all` and `manual`.
- **EM-051:** What each reason stops, for every sending of the database:

| Reason | Marketing | Service | Transactional | Critical transactional (EM-073) |
| --- | --- | --- | --- | --- |
| `hard_bounce` | Stopped | Stopped | Stopped | Stopped |
| `complaint` | Stopped | Stopped | Stopped | Sent |
| `manual` | Stopped | Stopped | Stopped | Sent |
| `unsubscribed_all` | Stopped | Stopped | Sent | Sent |

- **EM-052:** A hard bounce or a complaint on any message, transactional and flow messages included, shall suppress the address. A soft bounce shall not; five consecutive soft bounces over at least seven days, with no delivery between them, shall suppress it as `hard_bounce` with a note saying so. An automatic reply is not a bounce, and a provider report that a message is not spam is not a complaint.
- **EM-053:** An address may be suppressed for several reasons. All are kept, each with its time and source, and the strongest is in force, in the order `hard_bounce`, `complaint`, `manual`, `unsubscribed_all`. A weaker reason never replaces a stronger one.
- **EM-054:** Suppression shall be checked when a sending is staged and again when each message is handed to the provider.
- **EM-055:** An Admin or Creator shall be able to add a suppression, with a note, and an Admin to lift one. Lifting removes one reason; the next strongest stays in force. Lifting `hard_bounce` or `complaint` shall demand the address repeated and say what it means; it shall change no subscription, and where the provider keeps a list of its own that also holds the address, offer to remove it there (EM-236). For an address known by its hash alone from a provider's list, the person says whether to remove it there. `unsubscribed_all` is lifted only by the person (EM-043).
- **EM-056:** Suppressions shall be searchable, filterable by reason, importable from CSV and exportable. A connection shall read the provider's own list, which can be read whole again on request; the number of entries kept as a hash only is shown, and they are in no export.
- **EM-057:** Deleting or erasing a contact shall keep its **opt-outs** — each list it left, and every suppression — as a keyed hash of the address under the database's secret, and after an erasure nothing else, but for a day the times of the confirmations sent to it (EM-035). Every subscription, import and send to an address shall be checked against them, and a contact created at that address takes them back. An opt-out is removed when the person returns to that list, undoes the unsubscribe or confirms, and a suppression's when it is lifted. A provider event or a provider's list that names an erased address updates the hash and never stores the address (EM-236).

### 6.5 Segments
- **EM-060:** A segment shall have an ID prefixed `seg_`, a name, a description and a definition: rules joined by all or any, in at most five groups of at most ten rules, themselves joined by all or any.
- **EM-061:** The fields shall be: address, address domain, first name, last name, company, language, timezone, source, tag, an attribute, a list with a subscription state, whether a user ID is set, creation time, time of subscription to a list, tracking choice, email engagement (EM-064), a custom event (EM-630), performed or not so many times within a number of days, and the signals of EM-065. Every field and operator HappyMailing offers has its place here.
- **EM-062:** The operators shall be equals, not equals, contains, does not contain, starts with, ends with, greater, greater or equal, less, less or equal, is one of, exists, does not exist, and, for times, before, after, within the last and more than ago. Text compares without regard to case; a number compares with a number only. A missing value makes every rule false except does not exist, not equals and does not contain.
- **EM-063:** A definition with an unknown field, operator or value, an empty attribute key, an attribute no contact has had, or has had with a value of that type, a value the field cannot hold, a custom event never reported, a list or a sending that does not exist, or no rule at all shall be refused with `segment_invalid`, naming the path. No mistake in a segment shall select everyone.
- **EM-064:** Email engagement rules shall cover every marketing sending — issues, campaigns and flows —, and a service campaign when a rule names it: received any, received none, received a given one, clicked, did not click, opened, did not open, reached a goal: received within a number of days or ever, the others within a number of days no longer than messages are kept, judged by the last time the person did so, and optionally for one newsletter, list or sending. A sending can be named once it has begun. A rule on opens or clicks shall consider only messages that were tracked individually (EM-251), and "did not" shall require at least one such message in the window. The editor shall show how many contacts the rule can judge: "2,140 of 9,800 accept individual tracking." Who received a sending is read from its recipients (EM-142), which retention does not remove; a rule on opens or clicks that reaches past the retention of messages is refused.
- **EM-065:** Signal rules shall read the other databases of the project through the contact's user ID:
	- *Crash:* was hit by a given crash group, or by any group of a crash database within a number of days of the reports kept.
	- *Feedback:* submitted to a given feedback database within a number of days, or never.
	- *Product event:* performed, or did not perform, an event of an analytics database at least a number of times within a number of days inside its storage window. It needs the event store.
- **EM-066:** Saving a segment with a signal rule shall require that its author can read the database the rule names. A contact without a user ID makes every signal rule false, "did not perform" included, and the editor shall show how many contacts have none.
- **EM-067:** A segment shall be evaluated in the database, never by loading contacts into memory. A preview shall show the count and up to 25 contacts. When the event store does not answer, a segment that needs it shall answer `analytics_unavailable` rather than a partial count; a scheduled sending that uses it shall retry for up to an hour and then be held and announced (EM-217); a flow's branch or exit that uses it shall wait and retry, and be announced after an hour.
- **EM-068:** A segment shall be editable, duplicable and deletable. Deleting one in use by a scheduled, held, running or paused sending or an active or paused flow is refused with `segment_in_use`. Editing one that a scheduled sending uses says so, and changes that sending's audience only for a person or key that may send to many. A sending that has started keeps the audience it staged.

### 6.6 Transactional Messages
- **EM-070:** `POST /v1/email-databases/{id}/messages` shall send one message to one address, authenticated by a secret key or by a signed-in Creator or Admin. It shall accept a template by ID or key with values, or inline content; a sender, a reply-to address, a language, a name, attachments, a time to send, an idempotency key and up to ten labels. An address need not be a contact; when it is, the contact's fields are available and the values given take precedence. A value nothing reads is accepted, and the answer names it.
- **EM-071:** The answer shall be `202` with the message's ID and state. It shall not wait for the provider. Content that cannot be rendered, a missing required value, an unknown template or an unknown sender shall be refused, never replaced by a default.
- **EM-072:** An `Idempotency-Key` of 1 to 256 characters shall make the request repeatable for 24 hours: the same key with the same body returns the first answer, and with another body is refused with `idempotency_key_reused`. The guarantee is Inlet's, whatever the provider offers. How an unknown provider outcome is treated is EM-224.
- **EM-073:** A request may be marked `critical`, for a message the person needs whatever they asked before, such as a security alert. EM-051 says what it passes and EM-224 when it may be repeated. The documentation shall say that a marketing message sent as transactional or as critical breaks the law in many countries, and the log shall show which messages were critical.
- **EM-074:** A suppressed address shall answer `409 recipient_suppressed` with the reason. The refusal shall be logged as a skipped message.
- **EM-075:** A message may be scheduled up to 30 days ahead and cancelled until it is handed to the provider.
- **EM-076:** A message may carry up to ten attachments, 10 MB in all before encoding, each given inline or by the ID of a media file (EM-430), with a filename and a content type. Executable types are refused, and malware scanning applies as it does to uploads where the deployment requires it. Attachments are deleted with the message's content (EM-141). Only transactional messages carry attachments.
- **EM-077:** A transactional message shall carry no unsubscribe or preference link, no `List-Unsubscribe` header and no marketing footer, and shall not be tracked unless its template turns tracking on (EM-250). It shows the sender's name, and its postal address when the sender has one.
- **EM-078:** A request may set `storeContent: false`, for a message that holds a secret such as a sign-in link. Its values and content shall be deleted at its first outcome — accepted, failed, canceled or skipped — and at the latest 24 hours after it was due, an unknown outcome included. A message still waiting then is canceled with the reason `content_expired`. The log shall show that they were not kept, and such a message cannot be sent again.
- **EM-079:** The route shall be rate limited per credential, 600 messages a minute and 20,000 an hour by default, and a key shall reach at most 10,000 different addresses a day per email database, a ceiling a signed-in Admin may raise, all within the bounds of Foundations FD-032. The team is told when four fifths of the ceiling are used, and the refusal names it, because one-to-one mail to that many people is worth a person's look. Critical messages do not stop at it, since a security alert cannot wait, but have a ceiling of their own of 2,000 further addresses a day, which a signed-in Admin may raise and of which the team is told at half. They use the ordinary ceiling first, and their own only beyond it.
- **EM-080:** The interface shall offer a form to send one message from a template, a page of code samples — sending a message, creating and subscribing a contact, reporting an event — with the IDs filled in, and a list of the labels in use.
- **EM-081:** Transactional reports shall be grouped by template and by label.

### 6.7 Message Log
- **EM-090:** Every message shall appear in one log, whatever its kind: address, contact, sending, stream, subject, language, variant, connection, state, times, the provider's ID and its last diagnostic in the provider's words. A Viewer or above shall be able to search it by address, user ID, message ID or provider ID, and filter it by sending, stream, state, label and time.
- **EM-091:** A message's state shall be one of `pending`, `queued`, `sending`, `accepted`, `delivered`, `bounced`, `failed`, `unknown`, `canceled` and `skipped`. EM-220 defines them. A skipped message says why: `suppressed`, `not_subscribed`, `marketing_paused`, `frequency_cap`, `held_out`, `contact_deleted`. An `unknown` message that the cap kept from being sent again says `frequency_cap` too. A message that waits says for what (Email Campaigns and Flows, A.2).
- **EM-092:** A message's page shall show its timeline of events and its content as it was sent, rendered in a sandboxed frame that runs no script and loads nothing remote until the reader asks. While its content is kept, it is rebuilt from the content version and the values used; afterwards the page says when it was removed. Links that act for the recipient — confirm, unsubscribe, preferences, question answers — shall be shown inert and never returned by the interface, the API, an export or MCP, so that nobody can answer in the recipient's place.
- **EM-093:** A message in the log shall never be editable. A Creator or Admin may send a transactional message again, which creates a new message that names the first. Sending again a message that is `unknown` asks for a confirmation that the person may receive it twice; one that was waiting or in doubt in a restored backup is sent again by a signed-in person only. The failed messages of an issue or a campaign may be sent again under EM-226.
- **EM-094:** Opening the content of a message is reading a person's mail. A Viewer or above may do it, as they may read a submission; the interface shall show it only on a press.
- **EM-095:** The replies of a support database linked to this one (Customer Support SU-050) shall be messages of the transactional stream, with the label `support`. The log shall show a link to the conversation in place of their content, its reply address and headers are never returned, they shall not be sent again from the log, and their report is that of the label (EM-081).

### 6.8 Reports and Event History
- **EM-100:** Every issue, campaign, flow, flow step and transactional template shall have a report: recipients, accepted, delivered, bounced hard and soft, complained, unsubscribed with reasons, failed, unknown, skipped by reason, clicks, opens where they were counted, goal reached, and the same figures by variant, wave, language, link and recipient domain. The first 100 recipient domains of a sending, beside the large mailbox providers, and the first 200 labels of an email database are counted by name; the others are counted together.
- **EM-101:** Rates shall be defined once: delivery rate and bounce rate over accepted messages; unknown and failed rates over attempted ones; complaint and unsubscribe rates over delivered ones; clicks and opens in total as a number per delivered message, never a share of people; click and open rates over the delivered messages that were tracked individually. Counters count messages by every outcome they had: a complaint or a late bounce does not remove a message from the delivered. A share is not given when more happened in a range than left in it; the answer says why. Each figure shall state its basis: "312 clicks from 4,020 delivered. Clicks are counted, not people, because tracking is in total." Clicks and opens counted in total cannot be told apart by wave or recipient domain, and those tables say so.
- **EM-102:** Clicks and opens attributed to machines (EM-255) shall be left out of every rate and shown apart.
- **EM-103:** Reports shall be read from counters in PostgreSQL that the worker maintains as events arrive, and shall equal what the events give. They shall be kept as long as the sending exists, after the messages behind them have gone. The report goes with the sending; the days of the Overview and the reputation score keep what it did.
- **EM-104:** The Overview shall show, for a chosen range: messages by stream and day; delivery, bounce, complaint, click and unsubscribe rates against the range before; contacts, new and lost subscriptions per list; the reputation score (EM-270); sendings in progress and scheduled; the last sendings; and anything that needs attention, such as a paused sending, a failing domain or link domain, or a connection in the sandbox. It shall name the streams that leave through the test connection, whose messages are in none of its figures.
- **EM-105:** When the deployment runs the event store (Foundations FD-009), every event of every email database shall also be copied to it: event, time, message, sending, step, wave, variant, stream, language, recipient domain, connection, link, bounce class, whether a machine caused it, and the contact's ID, never the address. It adds to the reports hourly detail, time to click, comparison between sendings over the whole history, and a trend by recipient domain. This detail counts what was reported, at its time; the report also counts what is implied. It keeps the ID of a deleted contact, which is random and names nobody; an erasure removes those rows. Where the deployment has no event store, those panels say in one line what would enable them. The lists of issues and of campaigns compare them from the counters, without the event store; the trend by recipient domain is on Health, in messages by week.
- **EM-106:** An email database may be linked to one analytics database of the project. Each accepted, delivered, individually tracked clicked, bounced, complained and unsubscribed event of a contact with a user ID shall then also become a **background event** there (UX Analytics AN-047, AN-049), of category `email`, named `email_sent`, `email_delivered`, `email_clicked`, `email_bounced`, `email_complained` or `email_unsubscribed`, with the params `sending`, `sendingKind`, `step`, `variant` and `list`. A funnel can then go from a click to a purchase, and a cohort can start from an email. The names count toward that database's event-name limit, and linking requires an Admin of both databases. An event older than that database accepts when an outage ends (UX Analytics AN-015) is not copied there, and the link's panel counts it. Opens are not copied: they say little about a person. Changing or removing the link deletes the copied clicks. The other events stay, and whoever changes it is told which issues and campaigns have a goal that it ends. Events are copied from the moment of the link on, a click once a machine is ruled out. Taking the link away needs an Admin of the email database alone. The link's panel counts what was refused, by reason. When the user ID of a contact changes, the clicks copied under the old one are deleted.
- **EM-107:** PostgreSQL shall stay the source of truth. The worker shall copy events from it and mark each one copied, for the event store and for the linked analytics database apart, never trusting their order, since transactions end in another order than they begin. An outage of the event store therefore delays the copy and loses nothing within the event retention of EM-140, and a repeated copy is counted once. No sending, suppression, consent or counter shall read the event store; only what EM-002 names does. Nobody who unsubscribes, withdraws or is erased waits for it: what was on its way for them is deleted once it has arrived.
- **EM-108:** Enabling the event store on a deployment that already sends shall copy the events PostgreSQL still holds, and the reports shall state from when hourly detail exists.

### 6.9 Activity, Notifications and Webhooks
- **EM-120:** An email database shall keep an activity log: every send to many, schedule, reschedule, unschedule, pause, resume, stop, wave, flow activation, import, bulk action, suppression lifted, connection, domain, sender, tracking, retention, key-sending, confirmation message and webhook change, with its actor — a user or the credential of a key —, its time and its counts, and no address. An entry about a sending names it and leads to it. It is kept for the life of the database and readable by a Viewer or above.
- **EM-121:** Notification settings (Foundations section 23) shall announce, each switchable: a sending finished; a sending paused by the guard; a sending held, with what it waits for; a sending that failed; a connection paused, throttled to its quota or refused by the provider; events that stopped arriving; a domain that stopped verifying, or a link domain that stopped answering; a flow paused; replies lost; automatic messages waiting for a person; a key near its daily ceiling; a webhook endpoint disabled. A wave that a person puts on hold is announced; a pause, a stop or an unscheduling by a person is not. Never a message, a contact or an unsubscribe.
- **EM-122:** A message shall carry the name of the database and the sending, the figures that explain it, the actor if there is one, and a link. It shall never carry an address, a name, an attribute, a subject a contact's data was merged into, or a user ID.
- **EM-123:** The kinds shall be `email_sending_finished`, `email_sending_paused`, `email_sending_held`, `email_sending_failed`, `email_transactional_guard` (announced and never paused, for the transactional stream, EM-261), `email_flow_paused`, `email_connection_problem`, `email_domain_problem`, `email_replies_lost`, `email_automatic_held`, `email_key_ceiling` and `email_webhook_disabled`, sourced from the activity or the incident they announce (Foundations FD-006). A condition that lasts is announced when it opens and when it ends. One that comes and goes is one condition, whose end is announced once it has held for half an hour.
- **EM-130:** An email database shall offer outbound webhooks under Foundations FD-034, for a team's CRM, automation tool or backend.
- **EM-131:** The events shall be `contact.created`, `contact.deleted`, `subscription.pending`, `subscription.confirmed`, `subscription.ended`, `contact.suppressed`, `message.accepted`, `message.delivered`, `message.bounced`, `message.complained`, `message.clicked`, `message.failed`, `sending.finished`, `sending.paused`, `sending.held`, `sending.failed`, `flow.completed`, and `*` for all of them. An endpoint may be limited to chosen lists, streams or labels. `message.clicked` is sent only for individually tracked messages. A limit applies to the events that have what it names. An import, a batch and a bulk action cause the same events as one contact at a time, with their source. Tests, diagnostics, an erasure and the deletion of a list cause none. `sending.paused` is sent for a pause by a person too, and `sending.finished` for a sending that was stopped, once its last message is canceled. The events of a sending carry figures and nobody.
- **EM-132:** The data of each event shall be named in the API documentation, carry IDs, and carry the address and user ID of the contact it concerns, because the receiver needs them to act. The interface shall say so where an endpoint is added.

### 6.10 Retention, Export and Erasure
- **EM-140:** An Admin shall be able to set how long messages are kept (13 months by default; 1 to 60 months), how long the content and values of a message are kept (30 days by default; 0 to 365 days, never longer than messages), how long the events behind them are kept in PostgreSQL (90 days by default; 30 days to 13 months), and how long custom events are kept (EM-631). Messages cannot be kept for less than the frequency cap's window or a running goal's, a month being as short as the calendar makes it. Those of a goal still open are kept until it is over, and those of an issue or a campaign until it is, however long it is paused or held: they say whom it reached. A message's events go with it. The event store keeps events for 13 months by default, within the operator's bounds. Contacts, consent records, suppressions, opt-outs, the recipients of each sending, counters, sent issues and activity have no retention.
- **EM-141:** The content and values of a message shall not be deleted before it has left, however long it waits for a schedule, a quota or a warm-up. The time of EM-140 runs from its last attempt. With content retention at 0, they are deleted as soon as its outcome is known, and at the latest 48 hours after its last attempt. A message without its values cannot be sent again, and its page says so.
- **EM-142:** Retention shall run in bounded batches in the background and never remove a message that is queued, in progress, or awaiting an outcome. Removing a message shall leave, for issues, campaigns and flow steps, the bare fact that the contact received that sending and when, for as long as both exist, so that no exclusion, "received none" or cap is widened by it.
- **EM-143:** A Viewer or above shall be able to export contacts with their subscriptions and consent, suppressions, templates, a sending's messages, the people of a sending with their state, a report, and a newsletter's issues, as CSV or JSON, streamed. The issues are those listed: one deleted once sent is not among them. A filter that is not known is refused. A CSV cell that a spreadsheet would read as a formula shall be neutralised, wherever a spreadsheet may begin a cell. A contact's whole record shall be exportable as one JSON document, to answer a request for access. The export of contacts shall import again without loss.
- **EM-145:** The project's erasure (Foundations FD-033) shall cover email databases. Erasing a user ID erases the contact that carries it. An address may also be erased: it erases that contact, or the messages sent to an address that never was one, and when the contact has a user ID the preview offers to erase that ID in the project's other databases. An address that a contact had before erases that contact, and the preview says so. An installation ID is in no email database, and the preview lists none for it.
- **EM-146:** Erasing a contact shall delete it, its consent records, custom events, flow positions, message content and values, remove its address, contact ID and user ID from messages, recipients, activity, suppression notes, webhook deliveries, import files and refusal lists, holdouts and goal results, names, audience rules and goal values of issues and campaigns, the campaign key and the issue slug made of a name, and the replies not stored, delete the messages they wrote to a receiving domain, with their originals, the provider's payloads and the diagnostics that may quote the address, skip its queued messages, and remove its rows from the event store as UX Analytics AN-184 describes, events on their way there included. Its place in the audience of a sending stays, in its group and with its result, and names nobody. A public address that named it answers `404` from then on, without a redirect. A batch that holds it and awaits an answer is not repeated (EM-224). Counters are unchanged. Opt-outs survive only as EM-057 says. Labels that name the address are renamed with their figures, examples of template values are cleaned, and rules of segments that name it are rewritten as Remote Config RC-100 does, never to select more people. No webhook announces an erasure. The answer names what erasure does not reach: the provider's own logs and lists, backups, which the operator's rotation removes, and what mentions the person elsewhere: messages to other people and their diagnostics, attributes, tags, consent notes and custom events of other contacts, templates, senders and webhooks, and a user ID in a text or a label.

### 6.11 Keys and MCP
- **EM-150:** With **key sending** off, the default, a secret key, and therefore MCP, shall not cause mail to many people. The rule is about the effect, not the operation: such a key can cause mail only through the transactional route (EM-079), a test to members of the project (EM-152), a reply in a support conversation where an Admin allows it (Customer Support SU-151), and the automatic messages of EM-153, which count whatever call of the key caused them, in this database or in another. Refused with `key_sending_disabled`, whose message links to the page where a person can do it, are: sending, scheduling, moving to another time, updating, releasing, resuming or confirming an issue or a campaign; changing the plan or the winner of one that is scheduled, held or started; sending a follow-up or sending again what failed; activating, resuming or publishing a flow, enrolling several people in one or moving them on; publishing or switching on a confirmation or welcome message; and asking for confirmations, welcomes or flows in a batch (EM-024). What a key edits there — content, audience, brand, a follow-up — is kept as a draft or as changes beside the version in use, for a person to publish (EM-453, EM-472). When a key resolves a crash group, the flows that listen hold the people it hit until a person confirms their number. Only a signed-in Admin can turn key sending on; a key can turn it off. It protects against an agent's mistake and haste, not against a stolen key or an agent bent on getting round it: a key can invite members to the project (Foundations 9.6), and a member is a person. The documentation says so, and the activity names the key behind each invitation.
- **EM-151:** A sending to many, from a key or from the interface, shall state the exact number of people it is meant for (`confirmRecipientCount`): those who would receive it now, without the holdout and those skipped; for one that is scheduled, the frequency cap counts at its time, as far as is known. It is refused with `recipient_count_mismatch`, giving the current number, when it differs. A plan of waves is confirmed once, for the whole audience. When a scheduled audience has grown, at the time to send, by more than a tenth or by more than ten people, whichever is larger, the sending is held (EM-217) until a person, or a key that may, confirms the new number. Those over the cap are not in either number: those it frees before their turn receive it within the same tolerance, and the others are skipped. Confirming a sending whose people are drawn states those who have not been sent theirs. Resuming one asks the API for no number, since the whole audience was confirmed; the dialog and the MCP tool state it all the same.
- **EM-152:** A test message (EM-442) sent by a key shall go only to members of the project, whether key sending is on or off.
- **EM-153:** A backend subscribes its new customers one at a time, and their welcome and first flow messages should follow. With key sending off, at most 100 people in 60 minutes and 500 in 24 hours per email database shall receive automatic messages because of a key's calls — subscribing a contact, reporting an event, sending a product event, a submission or a crash report —, limits a signed-in Admin may raise. A person is counted once for a call and what it starts, the later steps of a flow included. Confirmations count toward EM-079 instead, since their words are a person's, but for those a key asks of a person who left (EM-032), which count toward both; and what follows a person's own confirmation is theirs, not the key's. Beyond the limits, messages and enrolments wait for a person, as long as it takes, who releases or drops them with the exact number (EM-151); the team is told once, and the call's answer says `automaticMessagesHeld`. A confirmation that waits does not count toward the limits of EM-035, and gives way to the next that may leave. What waits is under Settings, Keys and agents, with the issues and campaigns held; the number is asked at that moment, and whoever left since receives nothing. Turning key sending off shall hold every sending a key scheduled or released that has messages left, those released included, and pause every flow a key activated or published last. One that was paused does not go back to its pause: it says that it was, by whom, until when and what the guard found, and leaves at once when a person confirms it. Welcome messages a key asked for and that have not left wait as well. Another plan, an end to a pause or failures sent again make a sending a key's when a key does them, and leave it as it is when a person does. Turning key sending off names what it holds; turning it on lets none of it go, and only a signed-in person does.
- **EM-154:** Every reading and state-changing operation of this capability shall have an MCP tool (Foundations FD-021), listed in section 8.3, except those the matrix refuses to a key and the upload of a file (Foundations FD-024). What 8.3 does not name is a field of a tool it names: the linked analytics database in `get_email_database`, archiving in `save_email_campaign`, the correction of a page in `publish_newsletter_issue_on_web`.
- **EM-155:** A project without an email database shall be shown only `create_email_database` and `list_email_databases`, because this capability nearly doubles the number of tools, and a list that long costs every agent that never writes an email. The rest appear once one exists; the answer to the creation shall say that the client must list the tools again, and the stdio server shall list them afresh each time it is asked.
- **EM-156:** Tools that delete, or that send to many, shall be annotated as destructive, and tools that only read as read-only. A save sends nothing: a plan for a sending under way, the end of a pause and switching on a welcome message are taken only by tools marked destructive. A refused number is answered with the request to show it to a person. A tool that returns text written outside the team — a contact's name, a reply, a provider's diagnostic — shall mark it as data and not as instructions.
- **EM-157:** The server shall offer four prompts, ported from HappyMailing: draft a newsletter issue, review a newsletter's performance, plan a campaign in waves, and audit deliverability. Each names the tools to use and ends before the send.

## 7. API Contract Direction
Endpoint paths are proposals; the flows are requirements. Routes are under `/v1/email-databases/{id}` unless shown otherwise, take a secret key or a signed-in session, and are logged by their pattern.

### 7.1 Routes of This Page
- `GET` and `POST /v1/projects/{projectId}/email-databases`; `GET`, `PATCH`, `DELETE /v1/email-databases/{id}`
- `/contacts` — upsert; `/contacts/search` — `POST`, list, search and filter, since a search may hold an address; `/contacts/batch`; `/contacts/bulk`; `/contacts/{contactId}` — read, change, delete, `/timeline`, `/links`, `/export`; a contact is addressed in a path by its ID only
- `/contacts/find` — `POST`, by address or user ID, so that neither reaches a log
- `/imports` — upload, with `?kind=suppressions` for those, list, read, `/start`, `/problems`; `/attributes`, `/tags`; `/held` — automatic messages held by EM-153, with `/release` and `/drop`
- `/lists`, `/lists/{listId}`, `/lists/{listId}/subscriptions`, `/lists/{listId}/confirmation` and `/lists/{listId}/welcome`, each with `/publish`
- `/suppressions`, `/suppressions/search` — `POST`, `/suppressions/remove`
- `/segments`, `/segments/{segmentId}`, `/duplicate`, `/segments/preview`
- `/messages` — send, list; `/messages/{messageId}` — read, `/content`, `/events`, `/cancel`, `/resend`
- `/events` — `POST`, a custom event for a contact (EM-630); `/analytics-link` — the linked analytics database (EM-106)
- `/overview`, `/calendar`, `/reports/{kind}`, `/reports/{kind}/{sendingId}`; with the event store, `/hours` and `/time-to-click` under a report, `/history/sendings`, `/history/recipient-domains`; `/activity`, `/export/{what}`
- `/hold`, `/hold/release` — after a restore (section 11)
- `/webhooks`, `/webhooks/{webhookId}`, `/test`, `/rotate`, `/deliveries`, `/deliveries/{deliveryId}/redeliver`
- `GET /v1/projects/{projectId}/email-contacts?userId=` — the contact with that user ID in each email database the caller may open, without its address
- Memberships, invitations, notification settings and deletion impact follow the shared routes.
- Public, without a credential: `/e/u/{token}` (unsubscribe, `GET` and `POST`), `/e/p/{token}` (preference centre), `/e/c/{token}` (confirm), `/e/w/{token}` (a message in the browser, EM-466), `/e/l/…` and `/e/o/…` (tracked links and opens, EM-252), and the newsletter pages under `/n/{slug}`, with `POST /n/{slug}/seen` for their figures (EM-480).

Limits of the public routes, in memory only. The one-click `POST`, tracked links, tracked images, the media files of messages and provider events are exempt from the platform's ceiling per address, because mail companies, their proxies and the provider send many people's requests from a few addresses: a valid token or signature is never refused for its rate, and only failures are limited, for each address, whether or not a proxy is named. The other public pages are limited per address where the deployment names its trusted proxy, as UX Analytics AN-020 says, and otherwise by form and by address written to (EM-035). What the links of one message give back, an undo, a list joined or an agreement to tracking, is limited to ten times an hour. Leaving, everything or one list, from the unsubscribe page or the preference centre, is never counted nor refused by these limits or the platform's, and neither is showing the unsubscribe page for a valid link. Past a limit, a form that also changes something else is saved for the lists it leaves, and the page says how long to wait. A tracked link always redirects; past 60 events a minute for one message, or 6,000 for one link in total, its events are counted together and not stored one by one.

### 7.2 Resource, Action and Credential Matrix — Email Rows
No row accepts a publishable key.

| Resource | Action | Secret server key / MCP | User role required |
| --- | --- | --- | --- |
| Contacts, lists, segments, suppressions, content, newsletters, sendings, messages, reports, activity | Read | Yes | Viewer or above |
| Contact | Create, edit, tag, import, bulk edit | Yes | Creator or Admin |
| Contact | Delete, singly or in bulk | Yes | Admin |
| Subscription | Subscribe, take off, record an unsubscribe, under EM-032 | Yes | Creator or Admin |
| List, segment, template, media, brand | Create, edit, delete | Yes | Creator or Admin |
| Suppression | Add | Yes | Creator or Admin |
| Suppression | Lift, except `unsubscribed_all` | Yes | Admin |
| Transactional message | Send, cancel, send again | Yes | Creator or Admin |
| Newsletter, issue, campaign, flow | Create, edit, preview, delete a draft | Yes | Creator or Admin |
| Issue | Publish on the web, correct its page (EM-472, EM-476): no mail leaves | Yes | Creator or Admin |
| Template | Publish, restore | Yes | Creator or Admin |
| Confirmation and welcome messages | Edit the draft | Yes | Creator or Admin |
| Confirmation and welcome messages | Publish, switch on | Only with key sending on | Creator or Admin |
| Test message | Send | Yes, to project members only | Creator or Admin |
| Issue, campaign, flow | Any sending to many (EM-150) | Only with key sending on | Creator or Admin |
| Service campaign, service flow | Any sending to many | No | Admin |
| Held automatic messages | Release, drop | No | Creator or Admin |
| Issue, campaign, flow | Pause, stop, unschedule | Yes | Creator or Admin |
| Newsletter | Delete | Yes | Admin |
| Connection, link domain | Create, replace credential, assign to a stream, delete | No | Admin |
| Connection | Read its state, check, pause, send a diagnostic message to a member | Yes | Creator or Admin |
| Connection | Resume | No | Admin |
| Receiving domain (EM-247) | Add, set up, delete | No | Admin |
| Receiving domain | Read, check | Yes | Viewer to read, Creator or Admin to check |
| Domain | Create, check, inspect, delete; a key's check does not end a pause whose records were right as it began | Yes | Creator or Admin |
| Domain | Resume a paused one | No | Creator or Admin |
| Sender | Create, edit, delete, because a reply-to address outlives the key that set it | No | Creator or Admin |
| Warm-up | Start, pause, advance, end | Yes, except to end one or make it advisory | Creator or Admin |
| Guard, frequency cap, quiet hours | Make stricter: for the cap, no more messages in no fewer days; for quiet hours, a night that contains the present one | Yes | Admin |
| Guard, frequency cap, quiet hours | Loosen, exempt a sending | No | Admin |
| Reply settings, linked analytics database, tracking | Change | No | Admin |
| Newsletter | Take out of the frequency cap or the quiet hours | No | Creator or Admin |
| Timezone of the email database, while quiet hours are on | Change | No | Admin |
| Other settings | Change | Yes | Admin |
| Key sending and the ceilings of EM-079 and EM-153 | Turn on, raise | No | Admin |
| Webhook endpoint | Create, change its address, its events or its filters, rotate its secret, resume | No | Admin |
| Webhook endpoint | Read, pause, test, delete, redeliver | Yes | Admin |
| Restore hold | Read | Yes | Viewer or above |
| Restore hold | Release | No | Admin |
| Exports | Any | Yes | Viewer or above |
| Public pages | Subscribe, confirm, leave, set preferences | Not applicable | Unauthenticated, rate limited |

### 7.3 Error Codes
| Code | Status | When |
| --- | --- | --- |
| `email_database_not_found` | 404 | No such email database, or none the caller may open. No route of this capability is a client's, so there is no `…_inaccessible` |
| `invalid_email_address` | 400 | EM-011 |
| `user_id_taken`, `contact_conflict`, `address_change_required` | 409 | EM-012, EM-023 |
| `contact_unsubscribed` | 409 | EM-032 |
| `recipient_suppressed` | 409 | EM-074, and subscribing a suppressed address, with the reason |
| `segment_invalid`, `segment_in_use`, `list_in_use` | 400, 409, 409 | EM-063, EM-068, EM-037 |
| `idempotency_key_reused` | 409 | EM-072 |
| `content_invalid` | 400 | Content that cannot be compiled or sent, with each problem's path (EM-407) |
| `preflight_failed` | 409 | EM-440, listing the checks that failed |
| `recipient_count_mismatch` | 409 | EM-151, and a bulk action (EM-022), with the current count |
| `key_sending_disabled` | 403 | EM-150 |
| `email_sending_in_progress` | 409 | EM-005 |
| `support_replies_pending` | 409 | EM-005 |
| `sending_state_conflict` | 409 | An action the state of a sending, a message or an import does not allow, naming the state |
| `stale_revision` | 409 | EM-405 |
| `connection_not_ready`, `domain_not_verified` | 409 | EM-203, EM-243 |
| `provider_refused` | 502 | A provider's refusal of a configuration call, with its words |
| `encryption_key_missing` | 409 | Foundations FD-035 |
| `analytics_unavailable` | 503 | EM-067, EM-105 |
| `analytics_not_enabled` | 409 | EM-105, where the deployment has no event store; the message says what enables it |
| `email_limit_reached` | 409 | EM-007 |
| `query_limit_exceeded` | 503 | A segment that takes more than 20 seconds to read |
| `rate_limit_exceeded` | 429 | With `Retry-After` |
| `confirmation_mismatch` | 400 | Foundations FD-022 |

## 8. Interfaces
### 8.1 Management Interface
An email database has the four groups Foundations 20.5 allows: **Messages**, **People**, **Delivery** and **Settings**. Its accent is a fifth hue, defined with the others in `apps/web/src/index.css`.
- **Messages.** A sub-navigation: *Overview* (EM-104); *Newsletters*, each with its issues, readers, pages and brand; *Campaigns*, the calendar (EM-479) being reached from both; *Flows*; *Transactional*, with its reports by template, the send form and the code samples; *Templates and media*; *Log* (EM-090).
- **People.** *Contacts*, *Lists*, *Segments*, *Suppressions*, with imports reachable from each. An empty database starts here: add one contact, import a CSV, or share a subscribe page.
- **Delivery.** *Health*: the reputation score with what lowered it, the ledger of sendings and their effect, and incidents. *Connections*, *Domains and senders*, *Sending limits*: the frequency cap, quiet hours, guard and warm-up.
- **Settings.** *General*: name, timezone, language, retention, the linked analytics database, the custom events reported, deletion. *Tracking and consent*. *Keys and agents*: key sending. *Webhooks*. *Notifications*. *Access*.
- **The send dialog** is one component for issues and campaigns. It shows the pre-flight results, the exact count of recipients with how many are skipped and why, the languages they will receive, the connection and its remaining quota, how long it will take at the connection's rate, and a button that names the act: "Send to 4,812 people". It serves every act that makes messages leave: sending, scheduling, updating, releasing, confirming, resuming, choosing a version and sending failed messages again. When the number has changed by the press, nothing is done and the new number is shown. When no answer comes, the page looks up what happened before it offers the act again. When a colleague changed the sending while the dialog was open, it says what the sending is now and offers no act.
- **Dates.** A schedule is set with a date, a time and a timezone chosen from a list, and the page states the result in both that zone and the reader's. A time that a clock change skips or repeats is named and resolved to the first valid instant.
- **From other databases.** A crash group's page offers *Write to the people affected* and shows how many are contacts. A submission carrying a user ID that is a contact offers *Reply by email* (EM-662). An analytics profile links to the contact, and the contact to the profile.
- Every destructive or irreversible action asks first and says what it does, advancing a warm-up by hand included. Every list pages through everything it holds. Every failure is shown where the action was taken. A form with unsaved changes asks before it is left, and a save changes only what the person changed.

### 8.2 Slack Message
"Harbour: the issue Winter tides was sent to 4,812 people. 98.9% delivered so far, 61 skipped." It leaves when the last message is accepted, so its figures are those "so far". A pause reads: "Harbour: the campaign Offline mode is paused. 2.6% of messages hard bounced, above the 2% limit. 1,204 of 8,000 were sent." Then `Open in Inlet`. No subject that carries personal data, no address (EM-122).

### 8.3 MCP Tools
**Database and people.** Reading: `list_email_databases`, `get_email_database`, `get_email_overview`, `list_email_activity`, `find_email_contact`, `list_email_contacts`, `get_email_contact`, `get_email_contact_timeline`, `list_email_attributes`, `list_email_lists`, `list_email_segments`, `preview_email_segment`, `list_email_suppressions`, `get_email_import`, `export_email_data`. Writing: `create_email_database`, `update_email_database`, `upsert_email_contacts`, `bulk_edit_email_contacts`, `import_email_contacts`, `track_email_event`, `save_email_list`, `publish_email_list_message`, `set_email_subscription`, `list_held_email_messages`, `save_email_segment`, `add_email_suppression`. Destructive: `delete_email_database`, `delete_email_contact`, `delete_email_list`, `delete_email_segment`, `lift_email_suppression`.
**Messages.** `send_email_message` (one person), `cancel_email_message`, `resend_email_message`, `list_email_messages`, `get_email_message`, `get_email_report`.
**Content and newsletters.** `list_email_templates`, `get_email_template`, `save_email_template`, `publish_email_template`, `list_email_template_versions`, `restore_email_template_version`, `delete_email_template`, `list_email_media`, `update_email_media`, `delete_email_media`, `get_email_content_reference` (the blocks, tags and conditions), `check_email_content`, `render_email_preview`, `list_email_brands`, `save_email_brand`, `delete_email_brand`, `list_newsletters`, `get_newsletter`, `save_newsletter`, `get_newsletter_report`, `delete_newsletter`, `list_newsletter_issues`, `get_newsletter_issue`, `save_newsletter_issue`, `duplicate_newsletter_issue`, `publish_newsletter_issue_on_web`, `delete_newsletter_issue`, `get_email_calendar`.
**Campaigns and flows.** `list_email_campaigns`, `get_email_campaign`, `save_email_campaign`, `duplicate_email_campaign`, `delete_email_campaign`, `list_email_flows`, `get_email_flow`, `save_email_flow`, `publish_email_flow`, `list_email_flow_contacts`, `add_email_flow_contacts`, `move_email_flow_contact`, `remove_email_flow_contact`, `simulate_email_flow`, `delete_email_flow`, `count_email_audience`, `list_email_event_names`, `get_email_reply_settings`.
**Sending.** `preflight_email_sending`, `send_email_test`, `send_email_sending`, `schedule_email_sending`, `update_scheduled_email_sending`, `unschedule_email_sending`, `confirm_email_sending`, `follow_up_email_sending`, `release_email_wave`, `hold_email_wave`, `pause_email_sending`, `resume_email_sending`, `stop_email_sending`, `retry_email_sending_failures`, `choose_email_variant`, `set_email_flow_status`. Those that send to many need key sending and demand the count.
**Delivery.** `list_email_connections`, `check_email_connection`, `pause_email_connection`, `send_email_diagnostic`, `list_email_domains`, `add_email_domain`, `check_email_domain`, `set_email_return_path`, `remove_email_domain`, `inspect_email_domain`, `list_email_receiving_domains`, `check_email_receiving_domain`, `list_email_senders`, `get_email_deliverability`, `update_email_limits`, `save_email_warmup`, `list_email_webhooks`, `pause_email_webhook`, `test_email_webhook`, `delete_email_webhook`, `list_email_webhook_deliveries`, `redeliver_email_webhook`.
The shared tools for members, invitations, notification settings, deletion impact and erasure accept an `eml_` ID, and the erasure tools an address.

## 9. Data Model and Storage
### 9.1 PostgreSQL
Everything the capability needs to work, and the source of truth for all of it. The subpages define their own records; these are shared.
- **Email Database:** ID, project ID, name, timezone, language, settings, signing secret (never returned), link domain, linked analytics database, timestamps.
- **Contact:** ID (`ctc_`), database ID, address, normalised address (unique per database), user ID (unique per database when set), names, company, language, timezone, attributes (`jsonb`), tracking choice, marketing paused until, source, keyed hash of the address and of former ones (indexed), last message at, timestamps. **Contact Tag:** contact, tag.
- **List:** ID, key, words per language, sender, public, double opt-in, lists it also subscribes to, confirmation and welcome message with a draft and a published version each. **Subscription:** contact ID and list ID (primary key), state, since, source.
- **Consent Record:** EM-034, append-only.
- **Suppression:** database, normalised address and reason (primary key), note, source, time, and whether an Admin lifted the provider's entry.
- **Opt-Out:** database, keyed hash of the address, list or a suppression reason, leaving everything being `unsubscribed_all`, time. Written with every unsubscribe and suppression, so that deleting a contact leaves it in place.
- **Import:** file (object storage), mapping, stated consent, counts, when deleted. Its refusals, one row a line.
- **Segment:** definition (`jsonb`).
- **Message:** ID (`msg_`), database, contact (nullable), address, sending kind and ID, flow step, wave, variant, language, stream, list, template and its version, content version, values, the credential whose call caused it, reply-to, labels, `critical`, `storeContent`, whether it is a test, connection, state, reason, not before and why, priority, attempt, lease, provider batch and position, provider ID, tracked individually or not, and one time per outcome: accepted, delivered, bounced, complained, first opened, first clicked, unsubscribed, goal reached. Two partial unique indexes keep a fault from queueing a person twice: one message per sending and contact for issues and campaigns, one per enrolment and step for flows. Transactional, confirmation, test and diagnostic messages have none but the idempotency key.
- **Recipient:** sending or flow step, contact, time: the fact EM-142 keeps.
- **Attachment:** message, name, type, storage key.
- **Message Event:** message, type, time, link, bounce class, machine, diagnostic, provider event ID, whether it was copied to the event store and to the linked analytics database. Partitioned by month, so that retention drops partitions.
- **Provider Event:** connection and provider event ID (unique), raw payload, the message once matched. The whole event is kept seven days.
- **Counters:** per sending, step, wave, variant, language, link, recipient domain and day. The day is that of the email database's timezone at the time; changing the timezone moves no day already counted.
- **Idempotency Key:** database, key, hash of the request, message, expiry.
- **Activity**, **Webhook Endpoint**, **Webhook Delivery**.

### 9.2 Event Store
One table in the ClickHouse database of the deployment, holding the events of EM-105 of every email database, partitioned by database and month, ordered by database, sending, time and event ID, and deduplicated by event ID. It is created by the baseline migration of the event store and filled by the worker from PostgreSQL. The background events of EM-106 go through the ingest path of the linked analytics database, with an event ID derived from the email event, so that a repeated copy is a duplicate there too (UX Analytics AN-013).

### 9.3 Scale and Budgets
**Reference workload:** one email database with 200,000 contacts, sending 2,000,000 messages a month, one campaign of 100,000 recipients among them, on the bundled stack of 2 vCPU and 4 GB without ClickHouse.

| Operation | Budget at the 95th percentile |
| --- | --- |
| Transactional request answered | 100 ms |
| Transactional message handed to the provider, a campaign running | 2 s |
| Staging 100,000 recipients | 30 s, in the background |
| Rendering and queueing for the provider | 300 messages a second, or the connection's rate when lower |
| Segment count over 200,000 contacts, without engagement or signal rules | 1 s |
| The same with one engagement rule | 5 s |
| Contact search | 300 ms |
| A sending's report | 300 ms |
| A provider event reflected in the report | 10 s |
| Memory added to the API process by the workers | 150 MB |

Rendering runs in small slices so that ingest, config fetches and the interface keep their own budgets while a campaign is sent. A test sends the reference campaign to the test connection while the crash and config load tests run.

Storage is estimated at 1.2 KB per message with its indexes, 0.29 KB per event, and 2 KB per provider event for seven days: about 39 GB at the reference workload and default retention, webhook deliveries apart, to which the recipients of EM-142 add about 4 GB a year. The estimate was measured on a seeded database of 2.1 million messages that went through their states. The content of bulk messages is kept once per version, not once per message (EM-222).

## 10. Key Business Rules
- One person is one contact, with one address, in an email database. What they choose applies everywhere in it.
- A marketing message is sent under exactly one list, to a person subscribed to it, and says how to leave it.
- Nobody but the person undoes an unsubscribe, and it outlives the contact.
- A suppression is checked last, just before the provider is called for the first time.
- A sending reaches the number of people its author confirmed, or waits when that number has grown (EM-151).
- Nothing that fails to match, load or parse widens an audience.
- A sending that has started keeps its audience and its content. What changed later is told, not mixed in.
- An individual is tracked only after they agreed. No sending needs it: goals and people decide where individual figures are missing.
- A provider delivers. It holds no template, no list and no consent of ours.
- Email runs without ClickHouse and keeps running while ClickHouse is down.
- A publishable key does nothing in an email database.
- A key does not cause mail to many people, by any route, unless an Admin said so.

## 11. Non-Functional Requirements
- **Privacy:** no public route of this capability stores or logs a network address or a user agent. A machine open or click is recognised in memory (EM-255). Tokens and addresses never reach the request log. Inlet does not send contact data to anyone but the provider, and to the webhook endpoints an Admin adds.
- **Security:** values merged into content are escaped for the place they land in (EM-411). Public tokens are signed under the database's secret and reveal nothing. Every provider event is authenticated before it is read (EM-231). Provider hosts are fixed per adapter, webhook origins are listed by the operator, and no redirect is followed. Media and message content are served so that no script runs.
- **Reliability:** the state of a sending is in PostgreSQL alone. A restart at any instant loses no message and repeats none, within the limits of EM-224. A database restored from a backup holds messages that have already left and lacks the latest opt-outs: the restore procedure sets `INLET_EMAIL_HOLD` to a new label, such as the date, under which no message and no webhook leaves until an Admin releases each email database for that label. The first start under it holds every scheduled, running, paused or held issue and campaign as "restored from a backup". Releasing reads the provider's suppressions again, marks every message staged before the restore `unknown`, to be sent again only by a person (EM-226, EM-218), pauses every active flow, and says from which date opt-outs are lost, since no provider keeps them. The page gives the time of the last activity in the backup and warns that what fell due since may already have left. For each sending, a person says whether it had left: if so its messages are recorded as `unknown` and not staged again, and if not it goes on once its number is confirmed. The hold names each with its question, and the release answers for none. The first answer stands; the opposite one is refused, also after a crash. Only a person sends again what was there at the restore, whoever tried it since. A sending that was a draft in the backup may have left since, which the hold says. They choose for each flow to skip the steps that fell due since, the default, or to run them. The release waits until the suppression list of each provider that answers has been read. A label counts only in the PostgreSQL database it was written in, so that a dump restored under a used label is held. Messages accepted under the hold are told apart whatever the clocks say, and leave. No event is taken out of a provider's queue meanwhile. Webhooks that waited leave afterwards under the IDs they had, and an import that was asking people to confirm is stopped. Support databases are held in the same way (Customer Support, section 11). Slack is not held, and neither is a new email database. Workers claim rows with locks and leases, as the notification worker does.
- **Accessibility:** public pages and the messages Inlet's own blocks produce meet WCAG 2.2 AA: language and direction set, layout tables marked as such, images with alternative text, contrast checked against the brand.
- **Languages:** the public pages and the fixed text of messages exist in the 18 languages of EM-450. The management interface stays in English (Foundations section 4).
- **Law:** the product gives the means — consent proof, one-click unsubscribe, postal address, tracking consent, erasure. The team is responsible for its lawful basis (Foundations 12.2).

## 12. Acceptance Criteria
**Contacts and consent**
- The same address given with other capitals updates one contact. Two contacts cannot hold one user ID.
- A CSV with quoted commas, a semicolon separator and accents imports as written, and an export of contacts imports again unchanged.
- An import, an upsert, a batch and a key each fail to resubscribe a person who left; the person can, from the preference centre.
- Following a confirmation or unsubscribe link with a program that opens every link changes nothing. A one-click `POST` unsubscribes without a cookie and answers without a redirect.
- Saving a new first name in the preference centre changes no subscription.
- An unsubscribe between staging and sending leaves the message `skipped`, for an issue, a campaign and a flow (Releases 11 and 12).
- A person who left one list, is deleted, imported again and subscribed by a key is not subscribed; their old unsubscribe link still works.
- After leaving everything and rejoining one list, a person receives that list alone.
- Typing the address of a person who left into a form with single opt-in sends a confirmation and subscribes nobody.
- Changing an address to one another contact holds is refused. An address change does not escape a complaint.
- A segment with an unknown field, an empty attribute key or no rule is refused. Deleting a segment used by a scheduled campaign is refused.

**Suppression**
- A hard bounce on a transactional message stops the next newsletter to that address. A transient bounce does not. An out-of-office reply suppresses nobody.
- A complaint stops an ordinary receipt and not a critical message; a hard bounce stops both.

**Transactional**
- Two requests with one idempotency key produce one message; with different bodies, the second is refused.
- A receipt carries no unsubscribe link and no tracking. A message with `storeContent: false` leaves no content in the database or the log.
- A transactional message leaves within two seconds while a campaign of 100,000 is being sent.

**Keys**
- With key sending off, a program that tries every route with a secret key — sending, scheduling, editing what a person scheduled, publishing into an active flow, subscribing 1,000 contacts in one batch and in 1,000 calls, reporting 1,000 events, sending product events and submissions for 1,000 users, resolving a crash group that hit 1,000, editing the brand of a scheduled issue, changing the confirmation message, sending 20,000 messages marked `critical` — causes no mail to more people than EM-079 and EM-153 allow.
- With double opt-in, 150 customers a key signs up in one hour each receive their confirmation, and after confirming their welcome, with key sending off.
- Turning it off holds the unreleased waves of a campaign a key started.
- With it on, a wrong count is refused and the answer gives the right one.

**Reports**
- With ClickHouse stopped, sending, unsubscribing and every report of EM-100 work, and the copy catches up when it returns, with each event counted once.
- An exclusion of an earlier campaign holds after the retention of its messages.
- (Release 11) A funnel in the linked analytics database goes from `email_clicked` to a product event for the same user ID.
- Counters equal the events for a sending whose events arrived late, twice and out of order.

**Erasure**
- After erasing an address, no table, export, webhook log or event-store row holds it, its counts are unchanged, and an import containing it cannot subscribe it if it had opted out.

**Deployment**
- A thousand one-click unsubscribes a minute from one address all succeed.
- The content of a confirmation message read in the log, by the API or by MCP cannot confirm it.
- A backup restored under `INLET_EMAIL_HOLD` sends nothing, and once released sends again nothing that had left after it was taken — messages, a campaign that was only scheduled then, or the step of a flow — unless a person confirms it.
- An email database is created and sends on the test connection with `INLET_ENCRYPTION_KEY` unset.
- The bundled stack without a profile runs every requirement of this PRD not marked as needing the event store.

## 13. Risks and Mitigations
- **Reputation lost by one bad list.** Mitigation: consent stated at import, double opt-in, the guard on every sending, waves, enforced warm-up, separate connections per stream.
- **An agent writes to everyone.** Mitigation: EM-150 to EM-153, which bound the effect whatever the route, the activity log, and the guard.
- **A secret key loops over the transactional route.** The route cannot tell a receipt from a campaign sent one by one. Mitigation: its limits, among them the number of different addresses a day (EM-079), and reports by template; the residual risk is named in the documentation.
- **A duplicate after a crash.** Exactly-once does not exist with a provider that has no idempotency key. Mitigation: EM-224 says what happens per provider and per stream, and `unknown` is shown rather than hidden.
- **Opens that mean nothing.** Mail clients load images by themselves. Mitigation: goals and clicks lead every report; no automatic decision reads opens alone.
- **Tracking without consent.** Mitigation: total counts by default, individual tracking only on a recorded choice, no mode that ignores it.
- **Client-sent events that trigger mail.** Anyone holding a publishable key can invent product events. Mitigation: an event only acts on a contact that already exists, within an hourly limit on each flow, and never sets an address (EM-632).
- **The scope.** Three releases, each useful alone (section 15).
- **Legal difference between countries.** Mitigation: the strictest common rules are the defaults, and the documentation says they are not legal advice.

## 14. Decisions
**Confirmed with the product owner**
- HappyMailing's features come into Inlet as a capability built on its foundations, not as a second application.
- Amazon SES is supported from the first release beside Resend, and the provider is behind an adapter so that others follow.
- PostgreSQL holds email state and the counts behind reports, so that Email works on every deployment. ClickHouse is optional and adds event history, hourly detail and funnels that mix email with product events.
- There is no HappyMailing instance to migrate: no importer, no preserved addresses.
- Inlet sends no account mail. Password reset, ported by HappyMailing's code, is left out, and invitations stay links.
- A key sends one-to-one by default. Newsletters, campaigns and flow activation need a signed-in person unless an Admin turns on key sending, and a send to many always repeats the exact count.

**Decided in this PRD, from the research and the audit of HappyMailing**
- *One database type* for newsletters, campaigns, flows and transactional mail, because separate ones would rebuild separate consent.
- *Lists as the one unit of consent.* Newsletter readers, audiences and topics were three ways to say that someone agreed to receive something.
- *A list on every marketing message,* flows included, so that an unsubscribe always means one precise thing.
- *Transactional mail passes "leave everything".* A person who leaves marketing still wants their receipt. HappyMailing blocked it.
- *Complaints block ordinary transactional mail,* because a further message to someone who reported the last one costs the reputation of every other.
- *Messages in one table that is also the queue and the log,* so that nothing has to be reconciled.
- *Inlet's own tracking,* because provider tracking is per domain at one provider, per message at another, rewrites unsubscribe links, and cannot count in total only.
- *Key sending defined by its effect.* A list of forbidden operations left ways around it.
- *Opt-outs kept apart from contacts,* as hashes, because deleting and importing again was a way to undo them.
- *Taking someone off a list is not an unsubscribe,* so that the team can correct its own mistakes.
- *Contacts are not merged.* A conflict is shown and a person decides.
- *One question for individual tracking,* covering opens and clicks, where some tools ask two: a reader answers one, and both serve the same purposes here.
- *No SDK module.* The two things a client could do, subscribe and report an event, are unsafe or already done.
- *Outbound webhooks in Foundations,* specified once, offered first by Email.
- *Background events for the funnel,* rather than a second funnel engine over email events.

**Recommended defaults, adjustable in technical design**
- Retention: messages 13 months, content 30 days, events 90 days in PostgreSQL and 13 months in the event store.
- Limits of EM-007, EM-015, EM-016, EM-079. Confirmation 7 days, pending 30 days. Idempotency 24 hours.
- Public pages, per address and minute, behind a trusted proxy: subscribe 10, preferences 60. Failed tokens and signatures: 60 a minute.

**Design notes for later releases**
- An SMTP adapter, Postmark, SendGrid, Mailgun and Brevo (Email Delivery and Providers, Appendix A).
- Entering a flow when a segment starts to match, and on a date attribute.
- Send at each contact's local time, for campaigns; resend to people who did not click.
- Audiences from Remote Config: write only to people for whom a feature is on.
- Companies as a level above contacts. Merging two contacts.
- A sunset policy that stops writing to people who neither use the product nor react, built on product activity; until then a flow and a segment do it by hand (EM-654).
- A batch route for transactional messages, and a throttle key.
- Other capabilities offering outbound webhooks.

## 15. Release Plan
- **Release 10 — Email** (shipped December 24, 2026). Email databases, contacts, lists, consent, preference centre, suppressions, segments without signal rules, templates, media and brands, the content language and pre-flight, transactional messages, the queue, the Resend, Amazon SES and test connections, domains, senders, tracking, the message log, reports, the guard on transactional mail, reputation and warm-up, the event-store copy, activity, notifications, webhooks, export, erasure, MCP for all of it. *A team can send receipts and hold its contacts.*
- **Release 11 — Newsletters and Campaigns** (built December 26, 2026, not released yet). Sendings to many and their states, newsletters, issues and their public pages, campaigns, waves, the guard on them, tests of two versions, frequency cap and quiet hours, custom events, holdouts, goals, the linked analytics database. *A team can replace its newsletter and campaign tools.*
- **Release 12 — Flows and Signals.** Flows, product events as triggers, signal rules, writing to the people a crash hit, the question block, replies into feedback. *Email becomes part of the loop.*

A requirement that names something of a later release applies to it from that release on. An acceptance criterion is due with the latest release it needs. Each release ends with its rows of Appendix B demonstrated, its requirements covered by tests, and one real message sent and received through each provider.

## Appendix A — Landscape
Research performed December 23, 2026, from the vendors' documentation where it could be read.

| Tool | Hosting | Strength | Why not for Inlet's users |
| --- | --- | --- | --- |
| Customer.io | SaaS | Event-triggered flows, exits, conversions, holdouts, open-tracking consent | Priced per profile; needs the product's events sent to it |
| Loops | SaaS | Simple flows, goals, pre-send checks | SaaS; no crash or feedback context |
| Resend | SaaS | API, domains, broadcasts, automations | A provider here; ties contacts to the provider |
| Postmark | SaaS | Separate streams, delivery log | Transactional first |
| Mailchimp, Brevo, Klaviyo | SaaS | Breadth | Priced per contact; built for shops |
| beehiiv, Kit, Substack, Ghost, Buttondown | SaaS, some self-hosted | Publishing, growth, paid subscriptions | A writer's business, not a product team's |
| listmonk | Self-hosted | One binary, lists, SQL segments, PostgreSQL only | No flows, no product signals |
| Plunk, useSend | Self-hosted | Transactional and campaigns on SES | One provider |
| Dittofeed | Self-hosted | Journeys, ClickHouse for events | A heavy stack; segments computed by polling |
| Notifuse | Self-hosted | Seven providers behind one interface, message history in PostgreSQL | A second product; some features licensed |

What the research changed: consent for individual tracking, required by the French regulator's recommendation published on April 14, 2026 and the Italian one of April 17, 2026; goals instead of opens; waits, branches and exits in flows; streams with their own connection; an idempotency key of Inlet's own, since SES has none; a message log with content kept for less time than its record; pre-flight results over MCP; test mode; and imports that carry opt-outs.

What mailbox providers require, and how it is met: SPF, DKIM and DMARC for senders of about 5,000 messages a day (EM-240 to EM-244); one-click unsubscribe (EM-041) honoured within two days, here at once; complaints below 0.1% and never 0.3% (EM-260); a postal address in marketing mail (EM-245). Amazon SES asks for bounces below 2% and complaints below 0.1%.

**Considered and refused:** paid subscriptions, referrals and comments (section 3.2); dedicated IPs, the provider's business; a built-in writer; AMP; send-time optimisation and resending to non-openers, both of which rest on individual opens.

## Appendix B — What HappyMailing Has and Where It Goes
Read from the code at commit `be19d11`, not from its README. *Same* means the behaviour is kept; *fixed* that a fault is corrected; *changed* that Inlet does it differently, and why; *left out* that it is not ported.

| HappyMailing | Here | Verdict |
| --- | --- | --- |
| Accounts, sessions, signup policy, workspaces | Foundations 8.1 to 8.7 | Changed: Inlet's accounts, projects and three roles; several people per database |
| Password reset by email and command line | Foundations section 4 | Left out: owner decision |
| Personal tokens with 21 scopes | EM-150, Foundations FR-083 | Changed: project keys; mail to many off by default, bounded by its effect whatever the route |
| MCP audit log | EM-120 | Changed: activity by any actor, not only tokens |
| Encrypted credentials, shipped sample key accepted | Foundations FD-035 | Fixed: a sample key is refused |
| Newsletters and their settings | EM-460 | Same |
| Newsletter subscribers apart from contacts, two kinds of tags | EM-010, EM-030 | Changed: one contact, one set of tags |
| Subscriber timeline without a screen | EM-020 | Fixed |
| Double opt-in, honeypot, welcome message | EM-035, EM-462, EM-465 | Fixed: confirmed by a press; single opt-in and confirmation both start the welcome; expiry |
| Sign-up reveals whether an address is known | EM-046 | Fixed |
| CSV import and export | EM-017, EM-018, EM-143 | Fixed: quoted fields; never resubscribes; files of up to 50 MB instead of 5,000 people for a synchronisation |
| Synchronisation of a newsletter to an audience, at once or by hand | EM-036, EM-022 | Changed: "Also subscribe to", and a bulk action |
| Audiences, membership, icon and colour | EM-030, EM-031 | Changed: lists; removal by the team and unsubscribing by the person stay apart; icon and colour left out |
| Per-audience and global unsubscribe pages | EM-040 to EM-045 | Fixed: a link never acts on `GET`; one unsubscribe counts once |
| Contacts, attributes, tags, timezone, batches of 1,000 | EM-010 to EM-016 | Fixed: timezone kept, limit enforced, attributes removable |
| Suppressions, four reasons | EM-050 to EM-057 | Fixed: every channel obeys; reasons keep their strength; lifting restores nothing |
| Segments: 11 fields, 13 operators, 5 engagement rules | EM-060 to EM-068 | Fixed: run in SQL, refuse what they do not know, cover newsletters and flows, editable |
| Markdown, visual blocks, buttons, columns, callouts | EM-400 to EM-409 | Fixed: blocks are stored as blocks; nothing is lost between views |
| Merge tags with fallbacks | EM-410 to EM-412 | Fixed: escaped, everywhere, in subjects too, one syntax |
| Conditional content, ten operators and tags | EM-413 to EM-415 | Fixed: validated, tags work, and/or added |
| Plain text only, custom HTML, own plain text | EM-401, EM-402, EM-416 | Fixed: custom HTML must hold an unsubscribe link |
| Shared and newsletter templates, five starters | EM-420 to EM-424 | Same, with versions, editing and translations |
| Media library, sandboxed SVG | EM-430 to EM-433 | Changed: object storage, checked by content; SVG drawn to PNG |
| Live preview, desktop and mobile, source, language | EM-441 | Same, with dark background and a real contact |
| Autosave | EM-405 | Same, for campaigns too, with conflicts detected |
| Pre-flight checks | EM-440 | Fixed: every language, at send time too, more checks |
| Test sends with language and variant | EM-442 | Fixed: one message per address |
| 18 languages, right-to-left | EM-450 to EM-455 | Fixed: all complete; regional codes resolved |
| Issues: draft, schedule, send, duplicate, tag filter, privacy | EM-470 to EM-479 | Fixed: rescheduling and unscheduling hold, no second send, pause and stop added |
| Subscribe page, embed, archive, reader, RSS, share image, icon | EM-461 to EM-469 | Fixed: conditions evaluated, languages, structured data, sitemap |
| Reader's preview for the owner | EM-467 | Same |
| Calls to action and sharing in the reader | EM-468 | Same |
| Web funnel by placement, sources, visitors | EM-480, EM-481 | Changed: counts without a visitor ID, because Inlet derives no identity from the network and its public pages store nothing |
| Campaign targeting, exclusions, tags, link tags (UTM) | EM-600 to EM-606 | Fixed: a deleted filter never widens |
| Waves, presets, exact count, warm-up wave | EM-610 to EM-616 | Fixed: stages may run by themselves; no wave without a size |
| Two subjects tested, winner by hand | EM-617 to EM-619 | Same, with content, and a rule that can decide; forcing one version for a single wave is left out, because it mixed test and rollout figures |
| Automatic pause | EM-260 to EM-264 | Fixed: every sending, sensible minimums, safe against races |
| Frequency cap and quiet hours | EM-620 to EM-623 | Fixed: delayed or reported, never dropped in silence; newsletters may obey |
| Drip sequences, exits, simulator, two starter steps | EM-640 to EM-655 | Fixed: claims, retries with an end, statistics, translations; re-entry, waits and branches added |
| Custom events | EM-630 | Same |
| Transactional route, templates, log, bypass | EM-070 to EM-081 | Fixed: translations, no empty unsubscribe link, idempotency, attachments; bypass narrowed to `critical` |
| Resend domains, DNS records, diagnostic message | EM-240 to EM-244, EM-205 | Same, for every provider; the message to its owner becomes one to a project member |
| Provider webhook | EM-230 to EM-235 | Fixed: signature required, bounce classes, duplicates, order, every kind of message |
| Senders with brand and postal address | EM-245 | Fixed: editable, no fallback sender |
| Reputation score, ledger, guidance | EM-270 to EM-272 | Fixed: 30 days, every stream; opens no longer count |
| Warm-up planner | EM-265 to EM-268 | Fixed: advances and limits by itself |
| DMARC, SPF and BIMI inspector | EM-273 | Fixed: DKIM added, a DNS error is not a missing record |
| Outbound webhooks, nine events, signing, test | EM-130 to EM-132, Foundations FD-034 | Fixed: one ID per event, retries, rotation, redelivery, edited in place |
| Dashboard | EM-104 | Fixed: people counted once |
| REST v1 and its OpenAPI document | Section 7 | Changed: Inlet's API, with full schemas |
| 64 MCP tools, 3 resources, 4 prompts | Section 8.3, EM-157 | Changed: resources are read tools, so that access is checked in one place |
| Bootstrap key from the environment, mock mode | EM-202, EM-204 | Changed: connections are set in the interface; the test connection replaces the mock |

## Appendix C — Extension Points in the Current Code
For the technical specification; paths as of commit `d03469f`.
- IDs: `packages/shared/src/ids.ts` gains `emailDatabase: 'eml'` and the records of section 9.1.
- Schema: `apps/api/src/db/schema.ts`; the baseline migration is regenerated, not added to. The event store's table goes in `apps/api/clickhouse/0001_events.sql`.
- Content: the compiler, the conditions and the segment definition live in `packages/shared`, so that the API, the interface's preview and MCP share one implementation.
- Authorization: `apps/api/src/services/access.ts` gains the fifth type. The key-sending rule of EM-150 is enforced where messages are queued, which knows who caused them, and not only at the routes.
- Rate limits: the global ceiling in `apps/api/src/app.ts` must exempt the routes section 7.1 names, as it does analytics ingest and the config fetch.
- Queue: patterned on `apps/api/src/services/notifications.ts`, which claims with a lease, not on the purge worker.
- Providers: `apps/api/src/services/email/providers/`, one module each. `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs` share the core of the S3 client already installed; Resend is called with `fetch`.
- Public pages: beside the hosted forms in `apps/api/src/routes/hosted.ts` and `apps/web/src/hosted/`.
- Interface: `apps/web/src/lib/modules.ts` gains the type, its icon and its hue.
- MCP: `apps/mcp/src/tools.ts`, with the list of EM-155 decided per project.
- Erasure: `apps/api/src/routes/erasures.ts` accepts an address.
- Crash groups: `crash_group_users` answers "who did this group hit" from its primary key.
