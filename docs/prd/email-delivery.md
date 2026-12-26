# Inlet — Email Delivery and Providers PRD

## Document Status
**Status:** Built in Release 10, on December 24, 2026; what concerns issues and campaigns built in Release 11, on December 26, 2026, not released yet; what concerns flows, and receiving mail (EM-247, EM-289, EM-297), specified, not built.
**Product:** Inlet — Email capability
**Language:** English
**Parent:** Email PRD, whose concepts, credential matrix, error codes, decisions and release plan apply here. This page holds `EM-200` to `EM-299`.
**Sources:** the providers' documentation read on December 23, 2026; the audit of HappyMailing's sending code (Email PRD, Appendix B).
**Notion page:** https://app.notion.com/p/43fd33dfffca81a6becec2a26e5c83c0
**Repository mirror:** `docs/prd/email-delivery.md`
**Last revised:** December 26, 2026

> **Positioning in one line.** Inlet decides, the provider delivers. Everything that makes a send safe — who may receive it, not sending twice, unsubscribes, tracking, pausing — is Inlet's and is the same whatever the provider. An adapter translates.

## 1. Summary
This page specifies how a message leaves and what comes back: the connections to mail providers and the contract an adapter meets, the queue, the events, domains and senders, tracking, and the protections of the sender's reputation.

Two providers ship in Release 10, Amazon SES and Resend, chosen because they differ in almost everything: SES has no idempotency, no batch for content we render, a quota that moves and events through queues; Resend has all-or-nothing batches, a 24-hour idempotency key and signed webhooks. A contract that fits both without a special case above it will fit the next.

## 2. Concepts
- **Adapter:** The code for one provider. It sends, reads the provider's events, checks an account and describes what the account can do. It decides nothing.
- **Connection:** One account at one provider, used by one email database: the adapter, a credential, a region where there is one, and what the last check found.
- **Capability Record:** What a connection can do, as data: batches, idempotency, how its events arrive, its limits. It belongs to the connection rather than the provider, because plans and key permissions change it.
- **Attempt:** One call to a provider for one message or one batch.
- **Outcome:** What the provider said about an attempt: accepted, rejected, retry, pause or unknown.
- **Hard Bounce:** A refusal that will not change, such as an address that does not exist. **Soft Bounce:** one that may, such as a full mailbox.
- **Link Domain:** A host name of the team's own that serves tracked links, public pages and media of an email database, in place of Inlet's public address.
- **Held:** Said of a sending that is waiting for a person, for a reason it states.
- **Guard:** The thresholds that pause a sending.
- **Warm-up:** A plan that raises a new domain's daily volume step by step.

## 3. Functional Requirements
### 3.1 Connections
- **EM-200:** An Admin shall be able to add up to five connections to an email database, each with a name, a provider, the provider's settings and a credential, stored as Foundations FD-035 says. The interface shall name the exact permissions each feature needs, offer the smallest policy that covers them, ready to copy, and work with fewer: a connection that may only send does so, and says what it cannot check.
- **EM-201:** Each stream — transactional, service, marketing — shall be assigned one connection, and a message leaves through its stream's connection. The interface shall recommend a separate connection, or at least a separate domain, for marketing. Moving a stream to another connection is refused, naming the senders, until the domains of its default sender and of those its scheduled sendings, active flows and published templates use are verified there. The sample sender serves the test connection only. It affects messages not yet attempted and is announced in the activity.
- **EM-202:** Every email database shall have a test connection. It delivers nothing, takes any sender without a domain check, and produces the events its simulated addresses ask for: `delivered@`, `bounced@`, `soft@`, `complained@`, `delayed@`, `failed@` and `unknown@test.inlet`; any other address counts as delivered. A sending made on it has its own report, guard, waves and limits, all marked "Test connection", and enters neither the Overview, the reputation score nor a warm-up, nor what a contact is said to have received. It can be duplicated and sent for real. It is also what development, load tests and automated tests use; no other code path simulates a provider.
- **EM-203:** Saving a connection shall check it, and a check shall run every 15 minutes and on demand. It shall establish whether the credential works, whether the account may write to anyone, the quota and the rate, whether events will arrive, and whether the provider would track or add an unsubscribe link of its own. A connection is `ready`, `limited` with the reasons (a sandbox, a missing permission), `paused` by a person or by the provider, or `failing`. A request on a connection that is failing, or paused with no known end, is refused with `connection_not_ready`. While a pause has a known end, such as an outage or a used-up quota, messages are taken and wait. A pause without a known end that a refused message caused ends when a message is taken, one being tried after each check, or by an Admin. The connection's page says how many accepted messages wait and that new requests are refused, and pausing asks first. A connection that cannot receive events may carry transactional messages only.
- **EM-204:** A connection shall never fall back to another one, to another credential or to a provider's sample sender. A message that cannot leave through its connection waits or fails, and says so.
- **EM-205:** An Admin or Creator shall be able to send a diagnostic message to a project member through a connection, and follow it from acceptance to the first event. It answers the two questions of a setup: does it leave, and do events come back.
- **EM-206:** A connection shall be replaceable: changing its credential keeps its history. Deleting it is refused while a stream uses it or messages sent through it await their outcome in the last seven days, unless the Admin accepts to lose their events.
- **EM-207:** Provider calls shall go only to the hosts the adapter names — the provider's API, the host from which it serves received messages and, for SES, the endpoints of the chosen region, checked against a fixed pattern — with a time limit of ten seconds, and never follow a redirect (`docs/DECISIONS.md` section 21). They run in the worker, never in a request a client or a recipient waits for, the configuration calls an Admin makes excepted.
- **EM-208:** Provider events and one-click unsubscribes shall be exempt from the platform's rate limits as Email PRD section 7.1 says. Only events that fail their proof are limited, per connection.

### 3.2 The Adapter Contract
- **EM-210:** An adapter shall implement `send`, `checkConnection` and `readEvents`, and may implement `domains`, `suppressions`, `setUpEvents` and `receive` (EM-660, Customer Support SU-051), which returns each message received with the recipient it was addressed to, its headers, text, HTML, attachments and the provider's verdicts. It shall contain no rule about consent, retries, tracking, limits or content, and shall read and write no table.
- **EM-211:** `send` shall take messages already rendered — sender, one recipient, subject, HTML, text, headers, attachments and one opaque reference — and answer one outcome per message:

| Outcome | Meaning | What Inlet does |
| --- | --- | --- |
| `accepted` | The provider took it, with its ID | Records the ID and waits for events |
| `rejected` | It will never take this message | Marks it `failed`, with the provider's words |
| `retry` | Not now, with a delay when the provider gives one | Tries again with backoff (EM-223) |
| `pause` | The whole connection, or one sending domain, cannot send, until a time when known | Pauses that connection or domain, opens an incident; the message returns to the queue untouched |
| `unknown` | The request may have arrived and no answer can be trusted | EM-224 |

A credential that is refused or lacks a permission, an account that is suspended and a quota used up are `pause` of the connection; an identity that is not verified is `pause` of the domain. A failure before the request was written — a name that does not resolve, a refused connection, a failed TLS handshake — is `retry`, never `unknown`.

- **EM-212:** The capability record shall hold: the largest batch, its largest size, whether it takes attachments, and whether one bad message refuses all of it; how long an idempotency key lasts, if there is one, and whether a repeat returns the first answer or an error; how events arrive and how they are proven; the messages a second and a day; whether tracking can be turned off per message, per domain or only per account; whether our unsubscribe headers reach the recipient unchanged; whether it can receive, and then whether it reports spam and viruses and whether its DKIM verdict compares the signing domain with that of the `From` address; the largest message and the number of custom headers. The code above the adapter shall read this record and never the provider's name. Whatever a provider allows, Inlet builds no batch above 5 MB.
- **EM-213:** Every message shall go to the provider with one recipient, its own reference — the message ID, made of letters, digits, `_` and `-` only — and no copy or blind copy. It lets a complaint be attributed, a link belong to one person and an event be matched even when the provider's ID was never received.
- **EM-214:** Inlet shall render every message itself and never use a provider's templates, contacts, lists, topics, unsubscribe handling or scheduling. Two sources of consent would disagree.
- **EM-215:** A provider's own open tracking, click tracking and unsubscribe insertion shall be turned off for each message where the provider allows it, and otherwise checked with the connection. While any of them is on, or cannot be ruled out, the connection shall not carry the marketing or the service stream: it would track people who did not agree and rewrite unsubscribe links. The same holds for a provider that replaces our unsubscribe headers.
- **EM-216:** A new adapter shall be one module that passes a shared suite of contract tests — each outcome, each event, forged and repeated events, batches, limits — and one line in a registry. It shall need no change to the schema, the queue, the reports, the API or the interface beyond its settings form, which is described by the adapter as data.

### 3.3 Sendings and the Queue
- **EM-217:** An issue and a campaign shall move through these states and no other way. Each change is conditional on the state it leaves, so that of two people or workers one succeeds.

| State | Meaning | Next |
| --- | --- | --- |
| `draft` | Being written | `scheduled`, `sending` |
| `scheduled` | Leaves at its time | `draft` when unscheduled, `scheduled` at another time, `sending`, `held` |
| `held` | Releases nothing more and waits for a person, for a stated reason: the audience grew (EM-151), pre-flight failed at its time, the event store did not answer (EM-067), events are not arriving (EM-262), key sending was turned off (EM-153), the database was restored from a backup (Email PRD section 11), or a wave was put on hold | `sending`, or `scheduled` if nothing has left, at another time or, when it was held before its time, at its own, when a person confirms; `paused` when the guard finds something in what was released; `draft` if nothing has left; `stopped` |
| `sending` | Has started; between two waves too | `paused`, `held`, `sent`, `stopped`, `failed` |
| `paused` | Stopped for now, by a person or the guard | `sending`, `stopped`; `held` when a backup is restored or key sending is turned off |
| `sent` | Nothing is left to release or attempt, and at least one message was accepted | — |
| `stopped` | Ended early, what had not left being `canceled`; or nothing was accepted and some messages are `unknown` | — |
| `failed` | Nothing is left to attempt, and no message was accepted or is `unknown` | `draft` |

Holding stops what was not released; messages already released go on, except when key sending was turned off or their domain is paused. A failed pre-flight and an event store that does not answer must be resolved before going on; a person may go on despite missing events, after a diagnostic message has shown that events arrive again, and the guard then judges only what leaves afterwards. A sending held at its time leaves at once when it is confirmed. Returning to draft removes the messages that were staged. A message that is `unknown` counts as one that may have left: such a sending cannot return to draft. A sending whose batch in doubt will be sent again under its key has not ended (EM-224). One held for more than seven days returns to draft if nothing has left. One that a restored backup brings back is held whatever it was doing, held ones included, and does not return to draft after seven days: a signed-in person says whether it had left. If so it is `stopped`, and if not it goes on, at its time if that has not come, one that was paused included.
- **EM-218:** A sending that is `sent` or `stopped` is never started again. What it left is reached by a **follow-up**: a new sending, linked to the first, with the same content and an audience taken from it — those skipped by the cap, those who joined the list since, those it was stopped before, or those whose message failed or stayed unknown, the last after the warning of EM-226. To exclude the people who received a sending excludes those its follow-ups reached. It passes pre-flight, states its number, and its report is shown with the first one's. A sending called `failed` that an event proved to have reached somebody can be followed too. A follow-up of a test sends the version that won, or A when none was chosen, and tests nothing. Deleting a sending deletes its follow-ups with it, once none is under way; a follow-up that was sent is not deleted alone. Of a sending that had begun when the backup was taken that the database was restored from, every follow-up is for a signed-in person, who confirms that some may receive it twice when nobody has said whether it had left. While a sending is still in progress, its failed messages are sent again in place (EM-226).
- **EM-220:** A message shall move through these states and no other way:

| State | Meaning | Next |
| --- | --- | --- |
| `pending` | Staged in a wave not released yet | `queued`, `skipped`, `canceled`; `unknown` only when a restored database is released |
| `queued` | May leave, once its time has come and its limits allow | `sending`, `skipped`, `canceled`; when it had been attempted, `accepted`, `delivered`, `bounced` or `failed` by an event, and `unknown` for a critical message refused before its second attempt; `unknown` as above; `pending`, for a welcome message a key asked for, when key sending is turned off (EM-153) |
| `sending` | Claimed: checked, then attempted | `accepted`, `failed`, `queued`, `unknown`; `delivered` or `bounced`, by an event that comes before the answer; `skipped` or `canceled` by the check before the call |
| `accepted` | The provider has it | `delivered`, `bounced`, `failed` |
| `delivered` | The recipient's server took it | `bounced`, when a refusal comes later |
| `bounced` | Refused, hard or soft | `delivered`, when its bounce was undetermined (EM-234) |
| `failed` | Never left, or the provider gave up | `queued`, by EM-226; `delivered`, `bounced`, by an event |
| `unknown` | It may have left | `accepted`, `delivered`, `bounced`, `failed`, by an event; `queued`, or `sending` under its key, by EM-224; `pending`, or `queued` when its wave was released, when a person says that a restored sending had not left, for a message nobody had tried |
| `skipped` | Not sent, for a stated reason | When it had been attempted, `accepted`, `delivered` or `bounced`, by an event |
| `canceled` | Withdrawn before it left | The same |

- **EM-221:** The database shall be the only queue. A schedule is a time on a row that the worker reads when it is due, so that moving or removing it leaves nothing behind that could fire. The worker shall take a sending by a conditional change of its state, so that it starts once, and shall check again at that moment its state, its time and its pre-flight.
- **EM-222:** Content shall be stored once as an immutable **content version**, and each message shall keep the values its content reads. A message is rendered when it is sent. The batch it goes in records, before the call, everything else its bytes depend on — the version of the renderer, the link host, the sender, the headers, the tracking of each message — and a hash of the whole request. No rendered copy of a bulk message is stored.
- **EM-223:** An attempt answered `retry` shall be repeated with exponential backoff and jitter from 30 seconds to one hour, at most 12 times and for at most 24 hours — one hour for a critical transactional message, whose use ends sooner —, then marked `failed`. One message's refusal shall never fail another: a batch refused because of one bad message is sent again message by message.
- **EM-224:** A message whose lease ended before an attempt was recorded returns to `queued`: it never left. On an orderly stop the worker finishes its calls and returns the rest. A message with a recorded attempt and no answer, or answered `unknown`, shall be handled by what the provider can promise:
	- *With an idempotency key,* within 15 minutes of the first attempt and while the sending is not paused or stopped, the batch is rebuilt and, when its hash is the recorded one, sent again under the same key. It completes the first attempt, so consent is not checked again: the provider may already have sent it. After 15 minutes and while the key is valid, it is repeated only if every member still passes the checks of EM-228. When one does not, when the key has expired, when the hash differs, because the renderer was updated or a member was erased, or when the provider answers that the key was used with another body, the batch is treated as one without a key. It is never sent under a new key, a critical message alone excepted. In quiet hours the repeat waits for their end, while the key is valid.
	- *Without one,* the message waits one hour for an event that carries its reference. If none comes, it stays `unknown`. A marketing or service message is never sent again on its own. A transactional message marked `critical` is sent again once after five minutes without an event, because a missing security alert is worse than a second one; the documentation says so.
	- Ten `unknown` answers or failed connections in a row pause the connection, which then tries one message at a time, with growing intervals, until one is accepted. An outage therefore delays a campaign and leaves few messages in doubt.
	- Reports show `unknown` apart, and an event that arrives later settles it.
- **EM-225:** A worker shall claim messages with a lease before it calls the provider, record the attempt and its batch first, and set the provider client to one attempt, so that no library repeats a call Inlet does not know about.
- **EM-226:** While a sending is in progress or paused, a Creator or Admin shall be able to send its `failed` messages again, once the cause is gone; afterwards EM-218 applies. Sending `unknown` ones again asks for a confirmation that some people may receive the message twice. Consent, suppression and limits are checked as for a new message.
- **EM-227:** Transactional messages shall always be claimed before others, and service before marketing. A connection shall be paced to the rate and the daily quota its record gives, across every sending that uses it, keeping one tenth of the rate and of the quota for transactional messages. Marketing and service messages leave at 400 a second at most, every connection together, so that the rest of Inlet keeps its own budgets while a campaign is sent. When the quota is used up, the rest waits for its renewal and the sending says when it expects to finish. The page of a sending says what its released messages wait for, quiet hours, a warm-up or the quota, and how many, also while its next wave is on hold. A Viewer sees the connection's name there, and that its quota is used up.
- **EM-228:** After claiming a message and before calling the provider, the worker shall check again that the sending is `sending`, or `held` for a reason that lets released messages go on (EM-217), and that the address is not suppressed for its stream; for a marketing or service message, that the contact exists; and for a marketing one, that it is subscribed to the message's list, has not paused marketing, and is within the frequency cap and quiet hours (EM-620, EM-621). The one exception is a batch repeated under EM-224.
- **EM-229:** Pausing shall stop new attempts within five seconds and leave messages `queued`; resuming continues where it stopped, waves already released included. Stopping cancels what has not left, for good. Neither may be undone by a report being updated or an event arriving: a sending's state changes only by the action or the guard that means to change it.

### 3.4 Events
- **EM-230:** Provider events shall be normalised to `accepted`, `delayed`, `delivered`, `bounced` with a class (`hard`, `soft`, `undetermined`), `complained`, `suppressed` by the provider, `failed`, and `informational`. An event Inlet does not know is kept as informational and changes nothing. A bounce of undetermined class counts as soft, except as EM-234 says. `suppressed` marks the message `bounced` and suppresses the address for the provider's reason, or as `hard_bounce` when it gives none. It is left out of the bounce rate, unless the provider counts it against the account, as SES does for its global list (EM-285).
- **EM-231:** An event shall be accepted only when it is proven to come from the connection's own account: by the signature over the raw body and its time, for a webhook; by the credential that reads the queue, for a queue; and for a provider that signs nothing, by a long secret in the address, in which case an event can never do more than its message's state and a suppression. Without its proof configured, a webhook connection accepts no event and is not `ready`. An unproven event is refused and never stored, and counted up to the limit of EM-208.
- **EM-232:** An authentic event shall be written before it is answered, once per connection and provider event ID, and processed afterwards. Processing shall be repeatable without effect.
- **EM-233:** An event shall find its message by our reference, else by the provider's ID. One that finds none — because it came before the send was recorded — is kept and tried again for seven days, then dropped and counted. One that carries our reference and finds no message is another email database's: what it says is deleted at once, and it is counted the same.
- **EM-234:** The state of a message shall follow from what is known, not from the order in which it arrived: a hard bounce outranks a delivery, a delivery outranks an acceptance, and an opening or a click implies delivery. A bounce of undetermined class that carries no SMTP status is outranked by a delivery: once the message is known to have arrived, whichever news comes first, it is informational, changes no state and counts in no rate and toward no suppression. Until then it counts as soft, and toward EM-052 from the address's next message on. A complaint is recorded beside the state and removes nothing from the delivered count. No event is placed before the acceptance of its message.
- **EM-235:** Events lost during an outage shall be recovered where the provider allows it: a queue keeps them; a webhook provider's list of recent events is read again, when the credential permits, after Inlet has been down for more than five minutes. Resend keeps each event of a webhook with whether it was taken; when the webhook is off or gone, the last event of each recent message is read.
- **EM-236:** Where a provider offers its suppression list, a connection shall read it daily and add its hard bounces and complaints to Inlet's, marked with their source. After the first reading, the daily one may ask only for what is new. An entry an Admin has lifted in Inlet is not added again unless the provider's entry is newer than the lift, and an address matching an erased one updates its hash only (EM-057). An account may serve other applications: an address that is no contact, and to which this database never wrote, is kept as a keyed hash only. Inlet shall write nothing to that list except, on an Admin's request, the removal of an address whose suppression they lift.

### 3.5 Domains and Senders
- **EM-240:** A Creator or Admin shall be able to add a sending domain to a connection and see the DNS records to create, exactly as the provider returns them, each with its state, a button to copy each part, and the full and the relative form of the name, since registrars disagree on which to paste. Domains the account already has can be brought in.
- **EM-241:** The states shall be `pending`, `verified`, `partial` and `failed`, whatever the provider calls them, with its reason. Pending domains are checked with growing intervals, from one minute to six hours, and on demand; verified ones daily. A verified domain that stops verifying opens an incident.
- **EM-242:** Beside the provider's records, the page shall check DMARC, the return path and alignment from public DNS, propose a DMARC record when there is none, and explain in one sentence what each record is for. The sign that a domain is ready for bulk mail is SPF, DKIM and DMARC passing with alignment, which is DMARC's: SPF or DKIM proves the domain of the From address.
- **EM-243:** A marketing or service sending shall be refused with `domain_not_verified` when its sender's domain is not verified on its stream's connection; the test connection asks for none. A missing DMARC record is a warning below 1,000 recipients and a refusal at or above it.
- **EM-244:** Where the credential does not permit domain operations, the page shall say so, show how to verify the domain at the provider, and still run the checks of EM-242. The first message the provider takes from such a domain proves it verified; a provider's own trial domain is not accepted.
- **EM-245:** A sender shall have a label, a From name, a From address on one of the database's domains, a reply-to address, a postal address and a brand (EM-425); one is the default of each stream. The From header shall be encoded so that no name can break it. A marketing message shall be refused when its sender has no postal address; any other shows it when there is one. A sender in use by a scheduled or running sending, or by a support database (Customer Support SU-050), cannot be deleted, and editing it changes nothing already scheduled or staged (EM-453).
- **EM-246:** An Admin may give an email database a link domain, chosen among those the operator lists in `INLET_EMAIL_LINK_DOMAINS`, since the operator's reverse proxy must serve it. Inlet shall say which DNS record to create and what the proxy must forward, check that the host answers as this deployment over HTTPS, and only then use it. Links already sent keep the address they were sent with, and the page says that the old host must keep answering. On a link domain only links, public pages and media answer, the newsletters being those of the email databases that have it, and the interface's own host cannot be one. A link domain in use is checked daily: when it fails, an incident opens and new messages lead to Inlet's public address until it answers again; when that address could not serve readers either, links stay on the link domain, which works again once it is back, and pre-flight refuses marketing and service messages. A repeated batch keeps the host it was first sent with.

### 3.6 Tracking
- **EM-247:** An Admin shall be able to add up to five **receiving domains** to an email database, each on a connection that can receive (EM-289, EM-297). The page shall show the MX record to create, warn when the domain already has mail records that it would replace, propose a subdomain, and check the record until it is found and daily afterwards; when it is lost, an incident opens. A receiving domain takes every address: one that replies (EM-660), a support address or a support conversation (Customer Support SU-051, SU-067) uses goes there, and a message to any other is deleted unread and counted. Inlet reads and deletes only what was sent to a receiving domain registered on that connection; anything else the account receives is left alone. A domain belongs to one email database of the deployment, and deleting one that replies, support addresses or a linked support database use is refused, naming them. Whichever of Releases 12 and 13 is built first builds it.
- **EM-250:** Tracking of marketing and service messages shall have two settings per email database, for clicks and for opens, each `off` or `total` or `individual`. The defaults are `total` for clicks and `off` for opens. A newsletter or a sending may be stricter, never looser. Transactional messages are not tracked, except in `total` where a template asks for it.
- **EM-251:** `total` counts and identifies no one: every recipient of a content version and language receives the same links and the same image address. `individual` applies only to a contact whose tracking choice is `granted`; everyone else is counted in total. There is no setting that tracks individuals regardless of their choice. The choice is `granted`, `refused` or `unknown`, is asked separately from the subscription (EM-040, EM-463), covers opens and clicks, is recorded with its proof (EM-034), may be set through the API or an import that states its source, and can be withdrawn without unsubscribing. From a withdrawal on, links already sent count in total only, and the individual opens and clicks already held are deleted: from messages and their events at once, and from the event store and the linked analytics database (UX Analytics AN-049) in one batch a day, which the page says, the totals and the figures behind the individual rates staying as they were. Webhook deliveries that named them leave with their log; those no receiver has taken are deleted at once.
- **EM-252:** A tracked link shall lead to Inlet's link domain with an opaque ID, never the destination, and redirect to the address stored for it, so that it cannot be used to send people elsewhere. A link whose address holds a merge tag is never tracked, because its destination would be personal and would have to be kept; the editor says so beside it. Unsubscribe, preference, confirmation and answer links, `mailto:` and `tel:` links, and links marked "do not track" (Email Content and Newsletters, Appendix A) are never rewritten.
- **EM-253:** A tracked link shall keep working as long as the email database exists, whatever retention has deleted. With Inlet unreachable, a tracked link does not work: the documentation says so, and `off` is the answer for a team that cannot accept it.
- **EM-254:** Serving a tracked link or image shall store the event, the time, the link and, when individual, the message. It shall not store or log the network address, the user agent or the referrer. The redirect is answered before its event is written, and from memory when the link is recent, else after one read by key. Events are written in batches at least every two seconds; a crash may lose those two seconds. The answer forbids caching and sets no cookie.
- **EM-255:** Clicks and opens by machines shall be recognised in memory and marked: a `HEAD` request, a known scanner or proxy, and for individual tracking a click within ten seconds of delivery or on more than half of a message's links within five seconds, whose first clicks are corrected once it is known; a message with one tracked link has no such burst. Images fetched by Apple's and Google's proxies count as machine opens, because they say nothing about a person. The rule set is versioned with the platform, and its limits are explained beside the figures.
- **EM-256:** Links may carry campaign parameters (EM-606), which are visible in the address and need no tracking.

### 3.7 Guard and Warm-Up
- **EM-260:** The guard shall watch every sending to many, and each flow, and pause it when, among the messages it had accepted: hard bounces are at least 10 and more than 2%; or complaints are at least 5 and more than 0.1% of those delivered. An Admin may change the percentages, up to 5% and 0.3%, and a sending may be stricter. These limits are Inlet's; providers publish recommendations and act by rules of their own. The minimums keep a healthy sending from being paused by chance: checked after each event, one of 10,000 messages with half the limits' rates is paused about once in seven by complaints and once in twenty-five by bounces, and resuming takes one press.
- **EM-261:** The guard shall judge a flow, and the transactional stream, over the last seven days. It never stops the transactional stream: it announces it.
- **EM-262:** An issue or a campaign sent at once to more than 2,000 people shall begin with a first tenth, at least 500 people, and continue 30 minutes after the last of them was handed over, unless the person chooses otherwise in the send dialog. Without it, everything has left before the first bounce is known. It continues, as does a plan that releases itself, only when the guard found nothing and at least 80% of the messages accepted so far have been reported delivered or bounced, or given up by the provider. When they have not two hours after the last one was accepted, the sending is held: "No news of 412 of 500 messages. Check that events arrive." A guard that hears nothing has not found nothing. Nor does it continue when none was accepted because they failed or are unknown, once none is still to be attempted. Once a person has resumed or confirmed it, only messages accepted since are asked about. Complaints often come hours later, which the dialog says and longer intervals allow for.
- **EM-263:** A paused sending shall say which limit was passed, by how much and with which domains and import sources most of it came from, and offer to resume, or to stop and go on in a follow-up that leaves those contacts out. A domain or an import is named when its own share passes the limit. A next wave that a person had put on hold stays so when the sending resumes. After resuming, the guard judges only messages accepted from then on, so that late news of earlier ones does not pause it again.
- **EM-264:** Bounces the provider's own list produced, except as EM-285 says, tests, and messages that failed for a reason of configuration — a refusal that names authentication, such as Outlook's `5.7.515` — shall not count in the guard. The last kind suppresses nobody and opens an incident instead. When it comes from a large mailbox provider, or from three recipient domains within an hour, it also pauses marketing and service messages from the sending domain until its check passes or a person resumes it. Recipient domains are counted by the organisation that holds them, and a refusal of a message already delivered is ignored. When the records were right as the pause began, an automatic check ends it after an hour at the earliest, a time that doubles up to a day each time the pause returns within a week. Transactional messages go on: anybody can own a server that refuses, and it must not be able to stop receipts.
- **EM-265:** A Creator or Admin shall be able to start a warm-up plan for a domain: the first day's volume (at least 10), the target and the number of days (5 to 45). The daily volumes grow by a constant factor, rounded, never fall and never pass the target (Appendix B.2).
- **EM-266:** While a plan runs, marketing and service messages from that domain beyond the day's volume shall wait for the next day in the database's timezone, in the order the sending drew (Email Campaigns and Flows, A.1): an order by engagement would bias tests and holdouts, and a team that wants its most active readers first sends to that segment first. The interface shall show when each sending is expected to finish, taking off the transactional mail of a usual day. A plan can be made advisory, which only warns.
- **EM-267:** A plan's day shall advance by itself when at least half of its volume was sent and the guard's figures stayed under their limits, and otherwise repeat. It can be paused, advanced by hand and ended. A paused plan repeats its day and still holds what is beyond it. The guard's figures are those of the domain over the last seven days.
- **EM-268:** Transactional messages count toward a plan's day and are never held by it.

### 3.8 Reputation
- **EM-270:** An email database shall show a reputation score from 0 to 100 for each sending domain and overall, over the last 30 days, from every stream, with each cause that lowered it, its figure and what to do (Appendix B.1). Below 200 messages in 30 days it shall say "Not enough mail to judge" instead of a number, and a rate of complaints or bounces lowers it only from 3 complaints or 5 bounces.
- **EM-271:** The ledger shall list the sendings of the period, issues, campaigns, flows and the transactional stream together, newest first, with their rates and their effect on the score: none, watch or harmful. Harmful is complaints of 0.1% or hard bounces of 2%, from the minimums of EM-270; watch is any smaller cause.
- **EM-272:** What Inlet cannot see shall be said: Gmail reports no complaints to senders, so the page links to Google Postmaster Tools and explains it.
- **EM-273:** A domain inspector shall read any domain's DMARC, SPF, DKIM — for the selectors of the connection — and BIMI records, show each raw, judge it, and tell a missing record from a failed lookup. A Viewer may use it. It sends queries to the deployment's resolver and nothing to the domain itself, and refuses the names of private networks.

### 3.9 Amazon SES
- **EM-280:** The adapter shall use the SES API v2 through the AWS client for Node.js, in the region the Admin enters, with an access key, or with the server's own AWS identity where the operator allows it (`INLET_EMAIL_AWS_AMBIENT`), because that identity belongs to the deployment and not to the project.
- **EM-281:** It shall send with `SendEmail` and simple content, one recipient a call, at the rate `GetAccount` gives, with our unsubscribe headers, a configuration set, and our reference as a message tag. It shall not use `SendBulkEmail`, which accepts templates only, nor SES's subscription management, which replaces our headers.
- **EM-282:** SES has no idempotency key and states that a call may fail after the message was accepted. Its record says so, and EM-224 applies.
- **EM-283:** Events shall arrive through a queue: the configuration set publishes to an SNS topic, which feeds an SQS queue that the worker reads. Nothing public is exposed, no signature has to be trusted, and an outage of up to 14 days loses nothing, where SNS over HTTPS gives up within an hour. **Set up events** creates the configuration set, the topic, the queue and their policies, in the names shown beforehand, when the credential permits, and otherwise gives a CloudFormation template that does the same.
- **EM-284:** The configuration set shall publish sends, deliveries, delays, bounces, complaints, rejections and rendering failures, not opens and clicks. The adapter shall switch SES tracking off on each message when the credential may, and otherwise check that nothing turns it on. The permission is `ses:ApplyTrackingConfigurationOverrides`; the check learns whether it is granted by a message that cannot leave, and keeps its last answer when SES does not give one.
- **EM-285:** A `Permanent` bounce is hard and a `Transient` one soft. `Transient/AutoReply` is informational: the message arrived. `Permanent/Suppressed`, the global list, is `suppressed` and counts in the guard and the score, because AWS counts it. The account's own list is `suppressed`, its reason read from that list when the credential permits; `EmailValidationSuppressed` is `suppressed` as a hard bounce. A complaint whose feedback type is `not-spam` is informational, and one of subtype `OnAccountSuppressionList` is `suppressed`, for a complaint. `Permanent/UnsubscribedRecipient` is `failed` and suppresses nobody. An event of another account or configuration set is refused, counted and deleted.
- **EM-286:** The check shall read the quota, the rate, whether production access is granted and the **enforcement status**, because AWS sends no event when it restricts an account, at most once a minute. In the sandbox the connection is `limited`: "200 messages a day, to verified addresses only", with the way to ask for production access.
- **EM-287:** Domains shall be created with Easy DKIM, their records shown with the signing zone SES returns, and a custom return path offered on a subdomain, falling back to the default when its records are missing; the domain then stays `verified`, with the reason.
- **EM-288:** Daily quota used up, account suspended, sending paused, access denied and a refused credential are `pause` of the connection; an identity or a return path that is not verified is `pause` of the domain when the error names the sender's, and `rejected` when, in the sandbox, it names the recipient; throttling is `retry`; a rejected message is `rejected`; a time-out after the request was written, a broken connection or a server error is `unknown`. An answer AWS did not write, such as a proxy's page, is `retry` when its status is a refusal, and `unknown` otherwise.
- **EM-289:** From Release 12 or 13, whichever is built first, SES shall receive replies (EM-660) and the mail of support addresses (Customer Support SU-051) in the regions that can: a receipt rule for each receiving domain (EM-247) stores each message in an S3 bucket and announces it on the same queue, and the adapter reads it, returns the message with the spam, virus, SPF, DKIM and DMARC verdicts of SES, and deletes it once Inlet has stored it. **Set up receiving** creates them, or gives the template, as EM-283 does. An account has one active set of receipt rules: Inlet adds its rule to that set, creates and activates one only when there is none, and never activates another in its place. The page says when the region cannot receive.

### 3.10 Resend
- **EM-290:** The adapter shall call Resend's HTTP API with a key. A key that may only send works for sending alone; reading domains, suppressions and past events needs one with full access, and the page says which it was given.
- **EM-291:** Messages without attachments shall be sent in batches of up to 100, with an idempotency key made of the batch's own ID. One bad message refuses the batch, which is then sent message by message, each with a key of its own (EM-223). Messages with attachments are sent alone.
- **EM-292:** A key is honoured for 24 hours and only with an identical body, which EM-222 checks. A conflict, because the first call is still running or because the body differs, is `unknown`, and EM-224 says what follows. So is any answer Resend did not write, such as a proxy's page, a `429` excepted.
- **EM-293:** Events shall arrive at `POST /v1/email-provider-events/{connectionId}`, verified against the signing secret over the raw body and refused when older than five minutes. The page gives the address and the events to select, and creates the webhook itself when the key permits. Its event ID is the one that repeats across retries. Of an event, only what is read from it is kept: Resend repeats our headers, and the unsubscribe link with them. Of a message of another application of the account, nothing is kept that says to whom.
- **EM-294:** Resend sets tracking per domain. The check shall read it, and marketing and service are refused on the connection while it is on, or while the key cannot read it and the Admin has not confirmed that it is off (EM-215). Only the domains the email database has on the connection count, and a marketing or service message leaves from a domain only once a check has read it.
- **EM-295:** A `429` is read by its kind: the rate is `retry`; the daily or monthly quota is `pause` until it renews. A `401` or a `403` is `pause`, of the domain when it names one. The remaining quota is taken from the answers' headers against the plan's limit the Admin enters, because the API does not give it. Nor does it give the month's renewal date: the connection pauses until the next day in UTC, one message is then tried, and the others follow once it is accepted.
- **EM-296:** The page shall say that Resend keeps account data in the United States whatever region sends the mail.
- **EM-297:** From Release 12 or 13, whichever is built first, Resend shall receive replies (EM-660) and the mail of support addresses (Customer Support SU-051): its `email.received` event names the message, whose content the adapter then fetches, which needs a key with full access, with its attachments and the SPF, DKIM and DMARC results of Resend. Resend documents no spam verdict, which the adapter's record says.

## 4. API Contract Direction
Under `/v1/email-databases/{id}`, except the event address:
- `/connections`, `/connections/{connectionId}`, `/check`, `/setup-events`, `/diagnostic`, `/pause`, `/resume`, `/import-suppressions`; `/streams` — the assignment
- `/domains`, `/domains/{domainId}`, `/check`, `/resume`, `/return-path`; `/connections/{connectionId}/domains` — those the account has; `/inspect-domain`
- `/receiving-domains`, `/receiving-domains/{receivingDomainId}`, `/check`, `/setup` (EM-247)
- `/senders`, `/senders/{senderId}`; `/link-domain`, `/link-domain/check`
- `/deliverability` — score, causes, ledger, incidents; `/limits` — cap, quiet hours, guard; `/warmups`, `/warmups/{warmupId}`
- `POST /v1/email-provider-events/{connectionId}` — for the provider only; authenticated by its signature, not by a project key; not open to other origins

The credential matrix and error codes are in sections 7.2 and 7.3 of the Email PRD.

## 5. Data Model
- **Connection:** ID (`ecn_`), database, name, provider, settings (`jsonb`: region, configuration set, queue address, plan limits), credential (encrypted) and its hint, signing secret (encrypted), capability record, state with reasons, last check, last event, usage of the day.
- **Stream Assignment:** database, stream, connection, default sender.
- **Domain:** connection, name, state of sending, provider ID, records, state, reason, DNS findings, last check.
- **Sender:** ID (`snd_`), EM-245.
- **Receiving Domain:** connection, domain (unique in the deployment), state, last check, last message at, messages dropped.
- **Send Batch:** ID, connection, ordered message IDs, idempotency key, what EM-222 records with its hash, attempts, first attempt time, outcome.
- **Content Version:** ID, database, the compiled template of each language and variant, the values it reads, the links it holds; immutable.
- **Link:** ID, content version, position, address, whether tracked.
- **Warm-up:** domain, volumes, day, state. **Incident:** kind, subject, opened, closed, figures.
- Message, Message Event and Provider Event are in section 9.1 of the Email PRD.

## 6. Acceptance Criteria
- The contract suite passes for the test, Resend and SES adapters. A search of the code outside the providers' directory finds no provider's name except in the registry, the settings forms and the tests.
- Killing the process at each point between claiming a batch and recording its answer, a hundred times: with Resend no one receives a message twice and none is lost; with SES no marketing message is sent twice and every doubtful one is `unknown` or settled by its event.
- (Release 11) A campaign scheduled for noon, moved to 14:00 and then unscheduled sends nothing at any of these times. Moved earlier, it leaves at the earlier time. Sending a sent issue again is refused.
- In a batch of 100 with one invalid address, 99 are accepted.
- A `429` delays and does not fail. An exhausted daily quota pauses the connection until it renews and leaves every message in the queue.
- A minute without DNS during a campaign of 10,000 leaves no message `unknown` or `failed`, and all of them leave afterwards.
- After a time-out, a renderer update and a restart, a Resend batch is not sent a second time.
- A revoked key pauses the connection and fails no message. One unverified domain does not stop receipts sent from another.
- A forged event, an event signed with another secret, one six minutes old, and any event on a connection without a secret are refused and change nothing.
- An event delivered five times counts once. `delivered` after `bounced`, a bounce after a delivery, and an event before its send was recorded each end in the right state.
- A soft bounce, an out-of-office reply and a `not-spam` report suppress nobody. A hard bounce on a flow message suppresses the address.
- SES in the sandbox shows as limited with its cause. An account AWS pauses is shown as paused within 20 minutes, and Slack says so once.
- With tracking in total, two recipients' messages hold identical links and images. A contact who refused is never tied to a click. After a withdrawal, no individual open or click remains.
- A tracked link cannot be made to lead to an address that is not in the message. The request log of the link and image routes holds no address and no token.
- (Release 11) A sending to 10,000 stops after its first tenth when 3% of it hard bounces. Resuming does not pause again for the same bounces. With the events cut off, it is held and does not continue, until a person makes it.
- (Release 11) A held sending, a failed one and one skipped by the cap each have a way forward that writes to nobody twice, unless a person accepts that for unknown ones.
- Stopping the server in the middle of a campaign on SES leaves no message `unknown` that was not being sent at that moment.
- With Resend's tracking on, marketing is refused on the connection.
- (Release 11) A domain on day 3 of a warm-up sends that day's volume and no more, and receipts still leave.
- A stored credential appears in no answer, export, log, error or activity entry.

## 7. Risks and Mitigations
- **A provider changes its events or errors.** Mitigation: unknown events are kept and harmless; the contract suite runs on recorded real payloads; the last event's age is shown.
- **SES set-up is long:** a policy, a topic, a queue. Mitigation: one press or one template creates it, and the diagnostic message proves it.
- **Facts still to confirm against live accounts** before the adapters merge: whether SES's DKIM signature covers both unsubscribe headers, to be read in a message to a real mailbox. Its limit on tags and non-ASCII subjects were confirmed in December 2026.
- **Tracking through Inlet makes links depend on it.** Mitigation: EM-253, answers from memory, and clicks can be turned off.
- **Shared provider accounts:** two email databases on one account share its quota and reputation. Mitigation: the check notices and says so.

## 8. Decisions
- *Resend and Amazon SES first;* the owner's choice.
- *A small contract with outcomes as data,* `unknown` among them, because the honest answer to a time-out is that nobody knows.
- *Capabilities belong to a connection,* since the same provider differs by plan and by key.
- *SES events through SQS only,* rather than also through a public address: one way that loses nothing beats two.
- *One recipient a message on every provider,* giving up providers' personalised batches, for attribution and for one behaviour everywhere.
- *A guard for every sending, with a first tenth,* because HappyMailing's watched only waves and learned of trouble after everything had left.
- *Total counts by default, opens off.* An open is a weak signal, a mail client's proxy produces many, and the French and Italian regulators ask for consent before opens are tied to a person.
- *No failover between providers.* The second needs its own DNS, warm-up and history. A person can move a stream.
- *Warm-up holds messages.* HappyMailing's only advised.

**Recommended defaults, adjustable in technical design:** five connections; checks every 15 minutes; backoff 30 seconds to one hour, 12 attempts, 24 hours; lease two minutes; a batch repeated within 15 minutes; unknown after one hour; provider events seven days; guard 2% with 10, 0.1% with 5; first tenth, at least 500, 30 minutes, 80% heard of; batches of at most 5 MB.

## Appendix A — What Differs Between Providers
From the providers' documentation on December 23, 2026. The right-hand columns are not adapters of this release; they are here because the contract was checked against them.

| | Amazon SES | Resend | Postmark | SendGrid | Mailgun | Brevo | SMTP |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Batch of rendered messages | No | 100, all or nothing, no attachments | 500 | 1,000, one ID | 1,000, one ID | 1,000 versions | No |
| Idempotency key | No | 24 hours | Not found | Not found | Not found | 30 minutes, repeats answer an error | No |
| Events | Queue, or signed notifications | Signed webhook | Webhook, not signed | Signed webhook | Webhook, body not signed | Webhook, not signed | Bounce mails only |
| Tracking switched off | Per message | Per domain | Per message | Per message | Per message | Per account | Nothing to switch |
| Our unsubscribe headers kept | Yes, without its subscription management | Yes, without topics | Not on broadcast streams by default | Yes, once its own is off | Yes, once its own is off | To verify: may add its own | Yes |
| Suppression list | Per region | Per team | Per stream | Per account | Per domain | Partly | None |
| Quota readable | Yes | Usage in headers | Not found | Credits | Own limit | Credits | No |

A webhook without a signature needs a secret in its address (EM-231). SMTP gives no events unless the return path is read.

## Appendix B — Exact Semantics
### B.1 Reputation Score
Start from 100 and subtract, over the last 30 days. Each line counts once, at its worst step. The score never goes below 0.

| Signal | Step | Penalty |
| --- | --- | --- |
| Complaints, of delivered | 0.3% or more | 45 |
| | 0.1% or more | 22 |
| | above 0.05% | 6 |
| Hard bounces, of accepted | 5% or more | 35 |
| | 2% or more | 16 |
| | 1% or more | 5 |
| Not delivered an hour after acceptance, bounces excepted, of accepted | above 6% | 20 |
| | above 3% | 8 |
| Unsubscribes, of delivered marketing messages | 1.5% or more | 15 |
| | 0.5% or more | 6 |
| Domain with SPF or DKIM not passing | | 30 |
| Domain without DMARC | | 10 |

85 and above is healthy, provided complaints are below 0.1% and hard bounces below 2%; 65 and above is watch; 40 and above is at risk; less is critical. Messages accepted less than an hour ago are left out. Below 3 complaints or 5 bounces such a rate makes the level watch and lowers nothing. Opens are not a signal.

### B.2 Warm-Up Volumes
For day `d` of `n`, first volume `s` and target `t`: `v(d) = s × (t / s)^((d − 1) / (n − 1))`, rounded to the nearest 100 from 1,000, 50 from 200 and 10 below, never lower than the day before, and kept between `s` and `t`. From 50 to 5,000 in 14 days: 50, 70, 100, 140, 200, 300, 400, 600, 850, 1,200, 1,700, 2,500, 3,500, 5,000.

### B.3 Domain Inspection
DKIM passing 35, SPF passing 20, DMARC with `quarantine` or `reject` 40 or with `none` 20, BIMI 5; a domain with nothing scores 0. More than one SPF or DMARC record is a failure, as the standards say. A lookup that fails leaves the line unjudged and the total marked as partial.
