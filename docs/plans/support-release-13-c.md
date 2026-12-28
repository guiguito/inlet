# Release 13, stage C: the email channel. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People write to a support address and are answered by email, in the same inbox and the same conversation as those who write from the application; and a submission can become a conversation that someone can answer.

**Architecture:** The email capability learns to receive: an adapter hands over the original message and the provider's verdicts, a ledger keeps it until it is dealt with, and a consumer takes it. Support is the first consumer. In the other direction a reply becomes a message of the existing email queue that holds no text: what it says is read from the timeline when it leaves. The email side never locks a conversation: it marks a row of support's, and two passes carry the news.

**Tech Stack:** as stages A and B, with two new packages, `postal-mime` and `@aws-sdk/client-ses` (the owner agreed, December 27, 2026).

**Spec:** `docs/prd/customer-support.md`: SU-050 to SU-071, SU-074, SU-081, SU-083, and the email halves of SU-003, 004, 017, 018, 032, 073, 082, 130, 140 to 142, 151, 153, 154; sections 7 to 12. `docs/prd/email-delivery.md`: EM-210, 212, 245, 247, 289, 297. `docs/prd/email.md`: EM-095. Research: `.superpowers/sdd/support-release-13-c/code-map.md` (not in git).

**Status: written December 26, 2026, and corrected on December 27 against main at 7513155, which has Release 11 (see "What Release 11 changed"). Reviewed by the owner on December 27, 2026; being built.**

## Global Constraints

Those of `support-release-13.md`, except "No new dependency", with these:

- Built on Release 11, on main since December 27, 2026.
- A verdict is the provider's. One written in the message's own headers is ignored (SU-055).
- Neither a subject nor a conversation's number ever attaches a message (SU-056).
- Only a member makes someone a participant (SU-057, SU-058).
- An email never quotes the earlier exchange (SU-066).
- No interface, API, tool, export, log line or error shows a reply address (SU-067).
- What a stranger sends changes nothing that the person's application shows (Decisions).
- `services/email` never imports `services/support`. Support registers itself, as the consumer of what arrives and as the source of what its messages say. Email may read support's tables (which sender is in use), and writes two columns there: `support_emails.moved_at` and `provider_message_id` (DECISIONS 38.43).
- Locks: conversation, then email database, address, contacts, sending, connection, messages, counters. Whoever holds a message never asks for a conversation.
- A migration after 0000 only adds, and asks nothing of rows that are there: `migrations.test.ts` refuses the rest.
- Anything that arrives is untrusted: bounded before it is parsed, never rendered outside the sandboxed frame, never opened in the interface.
- An application, a support database and an email database that do not use the channel behave as before. The image before still runs on the migrated database.
- Values: 5 receiving domains an email database; 10 addresses a support database; 20 files and 25 MB an inbound message; 10 added participants; delay 10 minutes, 0 to 1,440; fetches for 24 hours; originals 30 days; 20 conversations an hour from one address; acknowledgement once a day an address and 200 an hour a database; reply attachments 10 and 10,000,000 bytes in all.
- No test contacts SES, Resend, S3 or a mailbox. The live check of Task 16 is the owner's to allow, with the domain they give.
- Implementers never use `pkill` or `killall`.

## Review Focus

1. **A message with two `From` addresses, or none.** Providers then say that DMARC was not evaluated, and DKIM may pass for one of them. Expected: not verified, and attached by reply address alone (Tasks 1, 7).
2. **The provider deletes what Inlet took, and Inlet stops before it is stored.** Expected: the original is in Inlet's storage and its row committed before the provider's copy goes; at worst it is taken twice and kept once (Task 5).
3. **A second reply is sent while the email of the first is leaving.** Expected: both arrive, together or apart, and neither twice nor never (Task 10).
4. **The person reads the reply in the application at the moment its email is claimed.** Expected: cancelled or sent, and the timeline says which (Task 10).
5. **An old charset.** A message in ISO-8859-1, Windows-1252, Shift_JIS or GB18030. Expected: readable text, or an entry that says it could not be read with the original to download; never a page of wrong characters without a word (Task 1).

## Decisions

Recorded in `docs/DECISIONS.md` section 38 by the task that carries them out.

**Confirmed by the owner on December 27, 2026**

- **Two packages.** `postal-mime` (MIT-0, no dependency of its own) reads messages: writing a MIME parser ourselves for hostile input would be worse. `@aws-sdk/client-ses` is the same AWS family as the four already used: receipt rules exist only in the first version of the SES API.
- **The application shows what its person wrote, and nothing else that arrived by email.** An entry is theirs when it came from their own address and is verified. A colleague's answer, a stranger's, an unverified or a folded one is for the team. Otherwise anyone who was forwarded a reply could put text in somebody's application. Cost: a person whose domain signs nothing sees in the application the team's replies and not their own emails.
- **SU-075, answers to newsletters and campaigns, is not in this stage.** The PRD gives it to whichever of Releases 12 and 13 comes later, and it needs EM-660, which Release 12 builds. Piece C5 moves there. The consumer list of Task 5 is what it will use.

**Technical**

- **Both adapters answer the original message.** SES writes it to S3; Resend gives an address to download it. One reader of ours then serves both, and Resend's own parsing is not used.
- **Verified** = DMARC `pass`; or DMARC `gray` and DKIM `pass`. Both providers say `gray` where there is no usable DMARC record, and give DKIM `pass` only when the signing domain matches the `From`. Never when the message has not exactly one `From` address.
- **Received mail has a queue of its own in SES,** `inlet-{connectionId}-mail`, where EM-289 says the same queue. Today's reader deletes from the queue what it does not know, so going back to an older image would lose mail for good. Existing connections and their queue are not touched. An amendment of EM-289 is proposed.
- **Resend's `email.received` is asked for only on a connection with a receiving domain.** If it were in the common list, every webhook that exists would be judged incomplete and marketing would stop.
- **A support email holds no text.** `email_messages` gets the kind `support`, with `sendingId`, `contactId` and `replyTo` null and `storeContent` false; `support_emails`, by message ID, holds the conversation, the subject, headers and signature frozen when queued; the replies are read from the timeline when it leaves. The text is then in one place (SU-069), a joined reply is one more delivery row, and the bytes stay equal when a doubtful batch is sent again. The reply address is computed at that moment and stored as a hash; in clear it is only in the ledger of what arrived, as the recipient, for its 30 days, and nothing shows it.
- **The kind identifies them, not the label.** Any caller of the API may set the label `support`. The kind decides that the log hides the content, that they are not sent again there, and not told by the email database's webhooks.
- **Null `sendingId`,** or the counters would keep rows for each conversation for good, its ID included after it is deleted. **Null `contactId`,** or deleting a contact would drop a reply that waits, and the reply would be copied to the linked analytics database. The contact's page already lists the conversations (SU-104). **`storeContent` false,** or the log would keep the subject (`recordAttempt`).
- **Passes carry the news.** `writeMessages` sets `support_emails.moved_at` for a message of this kind, in its own transaction; a support pass reads those every 2 seconds and copies the state to the deliveries, so that it outlives the message in the log. No state is final: since Release 11 a `canceled` or `skipped` message that had been attempted may turn out delivered. Another cancels, 24 hours after they were due, the messages that could not leave (SU-050): the email queue never gives up on a paused connection.
- **`support_attachments.width` and `height` are 0 for a file that is not an image** and null in every answer. The migration then only adds. The SDK's type becomes `number | null`, which breaks nobody: 0.6.0 is not published.
- **A ceiling on what arrives:** 1,000 messages an hour and 1 GB a day a support database, set by the operator. Beyond, a new conversation is filtered with the reason `too_much_mail`, and a message to an existing one is kept without its files, which are named. Section 10 promises that no message is lost, and says nothing of a flood.
- **Support has a hold of its own,** beside that of the email database: a reply leaves when both are released. While support is held no email of its is queued, so the email queue needs no new filter; what was waiting when the backup was taken becomes `unknown`, queued or not, and what was accepted since leaves once both are released. While held, posts of Resend are still taken, and the SES queue is not read, as for events: a copy restored beside the original would take its mail.

- **The ceiling of a key (EM-079) is counted when its reply is written,** where `rate_limit_exceeded` can still be answered. It is asked again when the message is queued, in a savepoint: refused there, that delivery is `failed` with the reason, and the reply still reaches the application. Without it, a refusal would keep the replies of that conversation back, once a second, until midnight.

## What Release 11 changed (read on December 27, 2026, at 7513155)

The adapters, provider events, domains and attachments are as the research found them, so Part 1 stands, but for the rule on migrations. What the plan now takes into account:

| In main | Consequence | Task |
| --- | --- | --- |
| `migrations.test.ts` refuses a unique index on a table that exists | `reply_hash` is a new column, null everywhere: let through by its name, with that reason | 4 |
| Migration `0003_newsletters_and_campaigns.sql` | Ours is `0004_support_email.sql` | 4 |
| `assignStream` refuses a connection where a sender in use is not verified (`othersUsing`) | The sender of a linked support database is one of them | 7 |
| `messageContent` and `loadAttachments` know templates and `email_attachments` alone, and `doubtful.ts` builds a batch again from both | One source for the kind `support`, used in both places, files included | 10 |
| `skipped` and `canceled` may become `accepted`, `delivered` or `bounced` | The timeline follows; a reply joins only a message never attempted | 10, 11 |
| `queueMessage` may throw: a contact gone, a sample sender, a key's ceiling | No contact is given; a savepoint around it | 10 |
| The project's erasure does the email databases, then support, in one transaction | It would hold messages and wait for a conversation, while a release holds the conversation and waits for the message. The conversations are locked first | 14 |
| The erasure cleans every text of the email database, and its test reads every column | The tables of what arrives are added to both | 5, 14 |
| Lists held by hand: `LATER_CODES`, `LATER_TOOLS`, `ADDED_11` | Changed as each thing is built | 4, 6, 7 |
| Resending refuses every kind but `transactional` | Nothing to do | |

## What was looked up (December 26, 2026)

- **SES:** 22 regions receive; MX `10 inbound-smtp.{region}.amazonaws.com`; 40 MB by S3; the notice of an S3 action has no content; verdicts `PASS`, `FAIL`, `GRAY`, `PROCESSING_FAILED`; DKIM is `GRAY` when the domains differ; `receipt.recipients` are the envelope's; the object key is the message ID; 200 rules a set, 40 sets, one active; a bare domain matches all its addresses and not its subdomains; bucket encryption by the SES client cannot be read by the JavaScript SDK, so it stays off. `Message-ID` cannot be chosen; `In-Reply-To`, `References` and `Auto-Submitted` are not among the refused headers.
- **Resend:** the event has no content; `GET /emails/receiving/{id}` answers `authentication` (`pass`, `fail`, `gray`, `processing_failed`, `unknown`, or null) and `raw.download_url`, signed, on a host of CloudFront, with `expires_at`; the list takes dates and cursors, in an order that is not stated; no deletion is documented and content is kept 30 days; received mail counts in the quota; receiving is a capability of the domain, off by default, changed by `PATCH /domains/{id}`; forwarding to a domain whose MX is not verified is dropped.
- **postal-mime:** Node 20 and above; headers in order with duplicates; limits on parts, depth and header size. Its reading of old charsets is not stated: Task 1 begins with that.
- **Still open, for the live check:** which of Resend's `to` and `received_for` names the address after a forward; the empty return path as each provider shows it; the real host of Resend's download; the `Message-ID` each puts on what it sends; the permission a Resend key needs.

## File Structure

| Path | Responsibility |
| --- | --- |
| `apps/api/src/services/email/inbound/read.ts` | An original to a `ReadMail`. Pure |
| `apps/api/src/services/email/inbound/quoted.ts` | Where the quoted text and the signature begin. Pure |
| `apps/api/src/services/email/inbound/domains.ts` | Receiving domains: add, check, set up, delete |
| `apps/api/src/services/email/inbound/mail.ts` | The ledger: store, fetch, hand over, give up; the consumers |
| `apps/api/src/services/email/providers/ses-receive.ts`, `resend-receive.ts` | `receive` of each adapter |
| `apps/api/src/routes/email/receiving-domains.ts` | Their routes |
| `apps/api/src/services/support/channel.ts` | The link, the sender, the addresses, their test |
| `apps/api/src/services/support/reply-address.ts` | Deriving, hashing and removing reply addresses |
| `apps/api/src/services/support/inbound.ts` | Which conversation, which entry; the only consumer |
| `apps/api/src/services/support/inbound-rules.ts` | Automatic, spam, blocked, too many. Pure but for its counts |
| `apps/api/src/services/support/files.ts` | Files that are not images; the real type |
| `apps/api/src/services/support/deliveries.ts` | Who a reply reaches and how, `support_emails`, the two passes |
| `apps/api/src/services/support/support-mail.ts` | A leaving message to subject, headers, HTML and text |
| `apps/api/src/services/support/participants.ts` | Add, remove, change an address, attach to a user ID |
| `apps/api/src/services/support/submissions.ts` | Conversations from submissions; the rules |
| `apps/web/src/components/support/{channel-email,channel-forms,participants,email-entry}.tsx` | The screens |
| `apps/web/src/components/email/receiving.tsx` | Receiving domains |

One migration, `0004_support_email.sql`, unless main has another by the time Task 4 begins.

---

### Task 0: Meeting Release 11

- [x] **Step 1:** Put this branch on main. Read what Release 11 made of `queueMessage`, `renderOutgoing`, `ClaimFilter`, `recordMessageEvents`, `hold.ts`, `erasure.ts` and `migrations.test.ts`, and correct the interfaces of Tasks 9 to 13 in this file where they differ.
- [x] **Step 2:** The suites are not run again here: CI passed on 7513155, and this branch adds only this plan. Reviewed with the owner on December 27, 2026.

## Part 1: Receiving, in the email capability

### Task 1: Reading a message

**Files:** create `inbound/read.ts`, `inbound/quoted.ts`, `test/unit/{read-mail,quoted}.test.ts`, `test/fixtures/mail/*.eml`; modify `apps/api/package.json`.

**Produces:**
- `readMail(original: Buffer): Promise<ReadMail>`; throws `UnreadableMail`.
- `ReadMail = { from: NormalizedAddress | null; fromName: string | null; to: string[]; cc: string[]; subject: string; messageId: string | null; references: string[]; text: string; html: string | null; files: MailFile[]; automatic: boolean; list: boolean }`. `from` is null unless there is exactly one. `references` holds `In-Reply-To` first, then `References` from the last, 50 at most. `text` comes from the HTML when there is no text part.
- `MailFile = { name: string; declaredType: string; contentId: string | null; inline: boolean; bytes: Buffer }`
- `foldAt(text: string): { shown: string; folded: string }`. In doubt, nothing is folded; `shown + folded === text` always.

- [x] **Step 1:** Failing tests, one fixture each, written by hand with invented people:

```ts
it('reads ISO-8859-1, Windows-1252, ISO-2022-JP, Shift_JIS and GB18030, in the body, the subject and a file name');   // Review Focus 5
it('has no sender when From is missing, holds two addresses, or appears twice');                                         // Review Focus 1
it('takes a name with a line break, an address inside a name, and a quoted local part without being misled');
it('is automatic by Auto-Submitted other than no, and by Precedence bulk or junk');                                     // SU-062; the empty return path is the envelope's: Task 7
it('is of a list, and not automatic, by List-Id or Precedence list');
it('refuses 10,001 parts, 257 levels, and headers over 2 MB, each within a second');
it('gives a message attached to a message as one file');
it.each(['Gmail', 'Outlook', 'Apple Mail', 'Thunderbird', 'Proton'])('folds what %s quotes, in English, French, German and Spanish');
it('folds nothing when the person answers between the quoted lines');
it('folds the signature after "-- " and after "Sent from my iPhone"');
```

- [x] **Step 2:** Install `postal-mime`; read its documentation in Context7. Run the charset test first. If it cannot read them, decode with `TextDecoder` from the part's bytes; if its bytes are not to be had, use `mailparser` and say so in DECISIONS.
- [x] **Step 3:** Implement. Run both files. Expected: PASS. Commit.

### Task 2: `receive` in the contract, and Amazon SES

**Files:** create `providers/ses-receive.ts`, `test/unit/email-ses-receive.test.ts`; modify `providers/{contract,ses,ses-check,ses-clients,test}.ts`, `test/setup/{fake-ses,adapter-contract}.ts`, `apps/api/package.json`.

**Produces, in `contract.ts`:**
- `ReceivedNotice = { providerMessageId: string; recipients: string[]; returnPath: string | null; from: string | null; subject: string | null; receivedAt: Date; locator: Record<string, string> }`; `returnPath` is `''` for an empty one, null when it is not told.
- `Verdict = 'pass' | 'fail' | 'gray' | 'unknown'`; `Verdicts = { spam; virus; spf; dkim; dmarc: Verdict }`
- `ProviderClient.receive?: { pull?(signal): Promise<{ notices: ReceivedNotice[]; done(): Promise<void> }>; fetch(notice, signal): Promise<{ original: Buffer; verdicts: Verdicts }>; forget(notice, signal): Promise<void>; missed?(since: Date, signal): Promise<ReceivedNotice[]>; setUp(domain: string, others: string[]): ReceivingSetUp; mx(domain: string, signal): Promise<{ host: string; priority: number }> }`
- `ReceivingSetUp` has the form of `EventSetUp`.
- `Capabilities.receives: false | { spam: boolean; virus: boolean; dkimComparesFrom: boolean; largest: number }`; for SES `{ true, true, true, 40 MB }`, only in the 22 regions. `verified(verdicts, capabilities, read): boolean` beside it.

- [x] **Step 1:** Extend `adapterContract` with receiving, run by the test adapter and SES: a notice for each recipient; fetch gives the same bytes; forget twice is no error; a missing object is `gone`, a refused one `denied`, anything else to be tried again.
- [x] **Step 2:** SES tests:

```ts
it('reads notices from the queue for mail and never from the one for events');
it('leaves on the queue what is not a receipt of this account and this bucket');
it('adds a rule for the domain to the active set, after those that are there');
it('makes and activates a set only when none is active, and never activates another in its place');
it('gives the bucket, topic and queue policies that name this account and this rule alone');
it('offers the same as a CloudFormation template, with the two steps it cannot do said in words');   // the rule goes in the set the account has active
it('says that the region cannot receive');
it('names each missing permission, and marks sending no worse for it');
```

- [x] **Step 3:** Implement: bucket `inlet-{connectionId}-{accountId}`, public access blocked, S3's own encryption, objects expiring after 30 days in case Inlet never returns. The object is deleted by `forget`. The settings of the connection gain `mailQueueUrl` and `mailBucket`. The help of the connection page names the new permissions.
- [x] **Step 4:** Run with `email-ses*`. Expected: PASS, the existing event tests unchanged. Commit.

### Task 3: `receive` in Resend

**Files:** create `providers/resend-receive.ts`, `test/unit/email-resend-receive.test.ts`; modify `providers/{resend,resend-events,resend-domains,resend-api}.ts`, `services/email/provider-events.ts`, `test/setup/fake-resend.ts`, `test/unit/email-resend.test.ts` (its lines 62 and 264 say that the event is dropped).

- [x] **Step 1:** Failing tests:

```ts
it('turns a signed email.received into a notice, and an unsigned one into a refusal');
it('takes the recipients from received_for, to and cc, those on the receiving domain only');
it('asks a webhook for email.received only when the connection has a receiving domain');       // and bulkObstacles is as before without one
it('downloads the original from https alone, at most 40 MB, following no redirect, and never sends it our key');
it('refuses a download address whose host is a private address');
it('asks for the content again when the address has expired');
it('switches receiving on for a domain and reads the MX record that Resend gives for it');
it('finds in the list what no event told of, whatever the order of the list');
it('says that a key which may only send cannot receive');
```

- [x] **Step 2:** Implement. `forget` does nothing: no deletion is documented, which the page says with the 30 days. Verdicts of spam and virus are `unknown`; null `authentication` is all `unknown`.
- [x] **Step 3:** Run with `email-resend*` and the adapter contract. Commit.

### Task 4: Receiving domains

**Files:** create `drizzle/0004_support_email.sql` (generated), `inbound/domains.ts`, `routes/email/receiving-domains.ts`, `test/integration/email-receiving-domains.test.ts`; modify `db/{schema-email,schema-support}.ts`, `services/email/{notices,worker,connections,databases,domain-inspection}.ts`, `test/setup/harness.ts`, `test/unit/migrations.test.ts`, both upgrade tests.

**Produces:** the whole schema of the stage, so that it is generated once:
- `email_receiving_domains`: ID `rcd_`, email database, connection, `name` unique in the deployment, MX expected and found, state, checked and found times, unknown mail count.
- `email_inbound_mail`: connection, provider message ID, recipient (unique together), notice, verdicts, storage key, state `stored | fetched | done | failed`, attempts, next attempt, outcome, consumer, received time.
- `support_databases`: linked email database, sender, receiving domain, `emailDelayMinutes`, acknowledgement by language, common signature, hold columns; `support_members.signature`.
- `support_addresses`, `support_emails`, `support_deliveries`, `support_submission_links`, `support_submission_rules`; `support_emails` by message ID, without a foreign key since the log forgets its messages first, with `moved_at` and a partial index on it; on participants `reply_hash` (unique, and let through by name in `migrations.test.ts`), `added_by`, `added_at`, `removed_at`, `merged_from`; on entries `verdict`, `automatic`, `folded_reason`, `cc`, `html_key`, `inbound_id`, `email_message_id`, `left_out`, `signature`.
- Enum values: channel `email`; source `email`, `submission`; certainty `verified`; message kind `support`. None is used in the migration. It is generated again if a later task needs a change, until this branch is merged.

- [x] **Step 1:** Failing tests: five an email database; one owner in the deployment, refused without saying whose; only on a connection that can receive; warns of the mail records it would replace and proposes `help.` before the name; found, lost, incident opened and closed; every minute, then daily; not deleted while an address or a linked support database uses it, naming them; a Viewer reads, an Admin or a key does the rest as EM's matrix says.
- [x] **Step 2:** Implement. The incident kinds `receiving_domain` and `receiving` join `IncidentKind`. Deleting a connection that receives is refused as one that sends.
- [x] **Step 3:** Run with `upgrade-to-*`, `migrations`, `email-domains`. Commit.

### Task 5: The ledger of what arrived

**Files:** create `inbound/mail.ts`, `test/integration/email-inbound.test.ts`; modify `services/email/{worker,provider-events,provider-pulls,erasure,retention}.ts`, `env.ts`.

**Produces:**
- `storeNotices(ctx, connectionId, notices): Promise<void>`, before the provider is answered.
- `MailConsumer = { claims(tx, recipient: string): Promise<boolean>; take(ctx, mail: InboundMail): Promise<{ outcome: string }>; lost(ctx, notice, reason): Promise<void> }`; `registerConsumer(consumer)`, called in `server.ts`.
- `InboundMail = { id; recipient; returnPath; verified: boolean; verdicts; original: Buffer; storageKey; receivedAt }`

- [x] **Step 1:** Failing tests:

```ts
it('keeps one of a notice told three times, and one for each recipient of ours');
it('deletes at the provider only once the original is stored and its row committed');        // Review Focus 2: stop before, between and after
it('tries for 24 hours, then hands the notice over as lost and opens an incident');
it('deletes unread, and counts, what no consumer claims');                                    // EM-247
it('leaves alone what is addressed to a domain that is not registered on that connection');
it('takes the same mail again after a stop, with one entry in the end');
it('reads one large message at a time');                                                      // two of 40 MB together do not double the memory
it('posts are taken while held, the queue is not read');
it('an erasure finds who wrote in what waits');                                               // `prepareEmailErasure`, `forgetInTexts`, and the planted rows of `email-erasure.test.ts`
```

- [x] **Step 2:** Implement: `for update skip locked`, a lease of five minutes, 2 s doubled to 1 h; fetches with a limit of 60 s, not the 10 s of other calls. The original goes to object storage, kept once for all its recipients, and the provider's copy goes after every one of their rows is committed. A consumer that keeps it takes it over; otherwise it is purged. `runMissed` asks `missed` once an hour.
- [x] **Step 3:** Run with `email-provider-events`, `email-erasure`. Commit.

### Task 6: Receiving on screen and for agents

**Files:** create `components/email/receiving.tsx`, `e2e/ui/email-receiving.spec.ts`; modify the pages of domains and connections, `apps/mcp/src/email-tools.ts`, the lists of `mcp.test.ts` and `email-acceptance.test.ts`.

- [x] **Step 1:** Failing specs: add a domain, copy its MX record, warned that `example.com` has mail, take the subdomain offered, see it found; set up by button and by template; the counts of unknown mail; the region that cannot; 390 pixels, both themes, keyboard.
- [x] **Step 2:** Implement; tools `list_email_receiving_domains`, `check_email_receiving_domain`, taken out of `LATER_TOOLS`. Look at the screenshots. Commit.

## Part 2: Email becomes conversations

### Task 7: The link and the addresses

**Files:** create `support/channel.ts`, `support/reply-address.ts`, `test/integration/support-channel.test.ts`, `test/unit/reply-address.test.ts`; modify `support/{databases,activity,notices}.ts`, `services/email/{senders,connections,databases}.ts`, `services/projects.ts`, `routes/support/databases.ts`, `packages/shared/src/{errors,notifications}.ts`.

**Produces:**
- `GET`, `PUT`, `DELETE …/channel`; `GET`, `POST …/addresses`; `PATCH`, `DELETE …/addresses/{id}`; `POST …/addresses/{id}/test`.
- `replyAddress(database, participantId, domain): string`, `r` and 26 characters of base32; `replyHash(localPart): string` (of the local part alone, so that an answer still arrives when the receiving domain of the link has changed); `withoutReplyAddresses(text: string, domain: string): string`.
- `channelOf(tx, database): Promise<Channel | null>` with what forbids sending, if anything.

- [x] **Step 1:** Failing tests: an Admin of both, and never a key, links; no link without a receiving domain and a sender of that database; ten addresses, one owner, `support_address_taken`; a sender in use cannot be deleted, and the transactional stream does not move to a connection where its domain is not verified; unlinking, deleting the email database or its project are refused with `support_replies_pending` until loss is accepted; answers to earlier replies still arrive after unlinking and say that the channel is closed; the test message comes back and is no conversation; the last message received; `support_channel_problem` opens and ends once. `support_replies_pending` leaves `LATER_CODES`.
- [x] **Step 2:** The page of an address explains forwarding, and its opening starts the 24 hours of SU-062. Implement. Run with `support-databases`, `email-domains`, `email-databases`. Commit.

### Task 8: Which conversation, which entry

**Files:** create `support/inbound.ts`, `support/inbound-rules.ts`, `test/integration/{support-inbound,support-inbound-rules}.test.ts`; modify `support/{timeline,client,inbox,context,lookup,erasure,exports,behalf,key-replies,triage,merge}.ts`.

**Consumes:** Tasks 1, 5, 7. **Produces:** the consumer; `appendEntry` takes `channel`, `mail` and `toClient: boolean`; blocks of kind `address` and `domain`; `block_invalid`.

- [x] **Step 1:** Failing tests of the way in (SU-055 to 058):

```ts
it('opens a conversation, with the tags of its address');
it('finds it by the reply address, whoever writes');
it('finds it by References when the sender is verified and takes part, and not otherwise');
it('never finds it by subject or number');                                                    // "Re: [#12]" from the right address, not verified
it('marks one who is not part of it, and one who is not verified');                           // both words of SU-057
it('shows Cc and adds nobody');
it('shows the application only what its person sent, verified');                             // every client route, by everyClientAnswer
it('a reply address of a merged conversation leads to the one that is left');
it('to one solved for 31 days, opens another that names it, and the next mail to that address goes there too');
it('removes reply addresses from text, subject, HTML and quoted text');
it('keeps what cannot be read, as an entry that says so');
it('puts what was lost in the conversation its recipient names, or in Filtered');
```

- [x] **Step 2:** Failing tests of the rules (SU-062 to 064):

```ts
it('an automatic answer changes no state, no snooze and no wait, and announces nothing');     // with an empty return path too
it('filters automatic mail that would open one, but for 24 hours after the address was made or its page opened');
it('filters by verdict, block, 20 conversations an hour from one address, and too much mail');
it('folds, in a conversation that exists, what comes from a blocked sender or is spam');
it('refuses to block gmail.com as a domain, and blocks an address there');
it('gives a key no new reply for a message that is automatic, a stranger’s or not verified');  // SU-151
it('two databases that write to each other stop');
```

- [x] **Step 3:** Implement. Every place that tests `=== 'vouched'` is read again for `verified`: `grep -rn "vouched" apps/api/src` lists them, and the task's report says what each became. The list of public mailbox domains is one constant, with those of `MAILBOX_PROVIDERS`.
- [x] **Step 4:** Run every `support-*` file. Commit.

### Task 9: Files, HTML and originals

**Files:** create `support/files.ts`, `test/unit/file-type.test.ts`, `test/integration/support-mail-files.test.ts`; modify `support/{uploads,retention,triage}.ts`, `services/email/attachments.ts`, `lib/malware.ts` (a stream longer than 25 MB), `routes/support/{conversations,client}.ts`, `packages/sdk/src/support/types.ts`.

- [x] **Step 1:** Failing tests: 20 files and 25 MB, the rest named; an image re-encoded, one that cannot be is a file; the type from the bytes beside the name, `invoice.pdf` that is a program left out and named; an infected one never kept, by the provider's verdict or the scanner's; scanning required and the scanner away: the mail waits and is not lost; every file served as `attachment` with `nosniff`; the HTML served as data for the frame, `cid:` images inside it, never as a page; the original for an Admin, gone after 30 days and with its conversation.
- [x] **Step 2:** Implement. The real type is known for: the images, PDF, ZIP and the office formats, text; anything else is "unknown". No package for it.
- [x] **Step 3:** Run with `support-uploads`, `support-retention`, and the SDK's suite. Commit.

## Part 3: Replies leave by email

### Task 10: A reply becomes a message

**Files:** create `support/deliveries.ts`, `support/support-mail.ts`, `test/unit/support-mail.test.ts`, `test/integration/support-reply-email.test.ts`; modify `support/{replies,client,undo,worker}.ts`, `services/email/{outgoing,delivery,doubtful,messages-read,states,webhook-events}.ts`, `packages/shared/src/support-markdown.ts` (`replyHtml`).

**Produces, in `outgoing.ts`:** `ContentSource = { read(db: Db, messageId: string): Promise<{ from: Sender; replyTo: string; subject: string; headers: { name: string; value: string }[]; html: string; text: string; files: { storageKey: string; filename: string; contentType: string; bytes: number }[] } | null>; link(db: Db, messageIds: string[]): Promise<Map<string, string>> }`; `registerContentSource('support', source)`, called in `server.ts` and the test harness before the workers. `attempt` and `rebuild` ask it for messages of that kind; its files count in the same room as the others. `link` gives the log the conversation.

**Produces, in support:** `reach(tx, database, conversation): Promise<Reach[]>`, `Reach = { participantId; app: boolean; email: null | { address; certainty; suppressed: Reason | null; when: 'now' | 'if_unread' } }`, used by the reply box, the send and the tools; `GET …/conversations/{id}/reach`; error codes `recipient_suppressed`, and `recipient_unreachable` with email counted.

- [x] **Step 1:** Failing tests of who and when (SU-065): at once to who wrote last by email or has no application; after the delay to who has, unless read; fetched is not read; the address by its order, never that of a contact for a claimed user ID; another address never changes it; the three refusals; what waits is shown in the application at once.
- [x] **Step 2:** Failing tests of what it says (SU-066, 067): From, Reply-To, `Re:`, `In-Reply-To`, `References`; the fixed subject and the line of the first email in every language of EM-450, listed for a fluent reader as those of Release 11 are; nothing of the exchange; no tracking, no unsubscribe link, no web version; `{{name}}` and `{% if %}` in a reply arrive as typed; HTML and text from the same nodes; the reply address in no answer, log, export or webhook.
- [x] **Step 3:** Failing tests of the moments:

```ts
it('a second reply joins an email that still waits, and makes its own once it is claimed');   // Review Focus 3, both orders; also after an attempt that is to be tried again
it('reading cancels the email, or it leaves, and the timeline says which');                   // Review Focus 4
it('taking a reply back within ten seconds sends nothing');
it('a key at its ceiling is refused when it replies; at the queue, the email fails and the application has the reply');
it('deleting the contact at that address in the email database loses no reply that waits');
it('nothing of it reaches the linked analytics database, and no counter names a conversation');
it('a doubtful batch is sent again with the same bytes');
```

- [x] **Step 4:** Implement. The message is queued by `releaseDueReplies` in its transaction, in the order database, conversation, email database, message, with `causedBy` the author, so that EM-079 counts a key. Joining locks the message row and asks that it is still `queued` and was never attempted.
- [x] **Step 5:** Run every `support-*` file and `email-{delivery,delivery-model,transactional,webhooks,event-store,retention}`. Commit.

### Task 11: What became of it

**Files:** modify `support/{deliveries,worker,inbox,replies}.ts`, `routes/support/conversations.ts`; create `test/integration/support-delivery-states.test.ts`.

- [x] **Step 1:** Failing tests (SU-050, 068, 069): waiting, sent, delivered, bounced, failed, unknown, read; canceled on reading after a first attempt, then delivered by an event; a bounce for the requester opens the conversation, for another adds an activity, once; one reply of a joined email shows as the other; failed 24 hours after it was due, whatever held it; suppressed after it was queued; send again by a Creator and never a key, to those concerned, an unknown one after confirming; the log shows states, label and a link that a reader of the email database alone cannot follow.
- [x] **Step 2:** Implement the two passes. Run with `support-crash-wait`, whose causes they join. Commit.

### Task 12: Who takes part

**Files:** create `support/participants.ts`, `test/integration/support-participants.test.ts`; modify `support/{merge,behalf,conversations}.ts`, `routes/support/{conversations,uploads}.ts`.

- [x] **Step 1:** Failing tests: ten added, by a member and never by an email; each has their own message and address and nothing earlier; a removed one receives nothing, and what they send is added and marked; a member changes the requester's address; attach to a verified user ID, which clears the device and lets them read it (SU-032), only where the ID is verified somewhere; a conversation opened to an address (SU-073); a key's vouched address (SU-074); merging by an address verified on both, with the warning; ten attachments of any kind to who has email alone, images alone otherwise.
- [x] **Step 2:** Implement. The number of bytes is the smaller of both capabilities' limits. Run with `support-triage`, `support-client`, `support-keys`. Commit.

### Task 13: Signatures, acknowledgement, the hold

**Files:** modify `support/{library,inbound,databases,replies}.ts`; create `support/hold.ts`, `test/integration/{support-acknowledgement,support-hold}.test.ts`.

- [x] **Step 1:** Failing tests: the member's signature, or the common one, in emails and never in the application, as it was when sent; the acknowledgement off by default, in the person's language, `Auto-Submitted: auto-replied`, once a day an address and 200 an hour, to a verified sender only, never to automatic, filtered or list mail, nor to an address of any support database here; a key cannot change either text (SU-151); after a restore nothing leaves until an Admin, never a key, releases both; what waited is then `unknown`, and sent again only by a person.
- [x] **Step 2:** Implement: `releaseDueReplies` queues no email while support is held, and `hold_label` with its time is written at the start, beside `beginHold`; `GET …/hold`, `POST …/hold/release`. Run with `email-hold`. Commit.

### Task 14: Forgetting

**Files:** modify `support/{erasure,triage,retention,exports,databases}.ts`, `services/email/erasure.ts`, `services/erasure.ts`, `test/integration/support-erasure.test.ts`.

- [x] **Step 1:** Failing tests, by the words of section 12: after erasing an address, no table, export, file, original, webhook log, email log, event store or queued message holds the person's text or address. An added participant is removed with what they wrote, and the conversation stays; one who was the requester before a merge is not mistaken for one (`merged_from`). Every deletion, by an Admin, by retention, from Filtered and with the database, cleans the email log (SU-018) and cancels what waits. A block becomes a hash and still holds. Exports carry channel, verdict and names of files, and no reply address. An erasure while a reply of the same person is released: neither waits for the other for ever.
- [x] **Step 2:** Implement, one transaction a conversation as before; in the project's erasure, which is one transaction, `eraseIdentity` locks the conversations before `eraseFromEmail`. `forgetRecipient` takes the messages of support by their IDs. The planted rows of the erasure test gain every table of Task 4. Commit.

## Part 4: Submissions, screens, proof

### Task 15: Conversations from submissions

**Files:** create `support/submissions.ts`, `test/integration/support-submissions.test.ts`; modify `services/intents.ts` (its savepoint), `routes/support/conversations.ts`, `support/worker.ts`.

- [x] **Step 1:** Failing tests (SU-070, 071): the answers each under its question as it was asked, images copied, `submission_has_conversation` naming it; user ID and address claimed; the first email has the fixed subject and never the words typed; warned when nobody can be reached; a rule for all, or for the options of one choice question; for what is stored after it was made; from the API and from a hosted form; never twice, a replay included; a rule whose question is gone opens nothing and says so; a support database that is busy, full or being deleted leaves the submission stored, as fast as before, and the conversation comes later or the page says why not.
- [x] **Step 2:** Implement. The submission's transaction writes one row, "to open"; the support worker opens the conversation and copies the images. A submission of more than 10,000 characters is several entries. Run with `submissions` and `hosted-forms`. Commit.

### Task 16: The screens

**Files:** create the components of the File Structure; modify `components/support/{channels,settings-general,settings-replies,settings-blocked,reply-box,timeline,entry-words,filters-dialog,start-dialog,conversation-dialogs,requester-panel}.tsx`, `pages/submission.tsx`, `components/email/{message,message-log,hold}.tsx`; create `e2e/ui/{support-email,support-channel,support-forms}.spec.ts`. Two commits: Channels and Settings, then the conversation.

- [ ] **Step 1:** Failing specs of Channels, Email: link, sender, address, MX, forwarding explained, test, last received, what is wrong and what to do; unlink with its warning; signatures, acknowledgement, blocks by address and domain; Forms: the rules, and one that no longer works.
- [ ] **Step 2:** Failing specs of a conversation: the reply box says who receives it and how, before a word is written; "Sent by lea@example.org, who is not part of this conversation"; "Sender not verified"; quoted text and signature folded; the HTML in the frame, where links lead, remote images on request; files with their real type; what was left out; the state for each participant; send again; add, remove, attach, each with its warning; open a conversation from a submission and see its state there.
- [ ] **Step 3:** Implement, by `DESIGN.md`. Screenshots at both widths in both themes, looked at. Expected: every new spec and `support-*` pass on both projects. Commit.

### Task 17: Agents, proof and papers

**Files:** modify `apps/mcp/src/{support-tools,email-tools}.ts`, the lists held by hand (code map, section 7), `e2e/api/support-acceptance.spec.ts`, `scripts/support-load.mjs`, `test/live/{ses,resend}.test.ts`, `docs/{SUPPORT,EMAIL,API,MCP,USING-INLET,DEPLOYMENT,DECISIONS,GAPS}.md`, `docs/openapi.json`.

- [ ] **Step 1:** Tools `list_support_addresses`, `test_support_address`, `list_support_rules`, `open_conversation_from_submission`, `get_support_hold`; `start_conversation` to an address; `block_support_sender` for an address or a domain. All that arrives by email, names, subjects and file names included, is behind the mark of data, with whether it is verified before it (SU-153).
- [ ] **Step 2:** Acceptance, by the criterion's words, for the eight lines of section 12 under Email, the two of submissions under Loop, the blocked address, the hold, and the reply address after deletion. The first, threads in Gmail, Outlook and Apple Mail, is checked by a person at Step 4.
- [ ] **Step 3:** Load: 1,000 messages an hour received while the inbox works. Expected: from the provider's event to the inbox within 10 seconds at the 95th percentile, and the budgets of stages A and B as they were. One message of 40 MB on the bundled 4 GB.
- [ ] **Step 4:** The live check. SES: a subdomain of the owner's, with leave to write its DNS records; the key needs rights on S3 and receipt rules first. Resend: no domain is ready yet. In it: one message in and one reply out with SES and with Resend, and the five open points above answered in DECISIONS.
- [ ] **Step 5:** The previous image on the migrated database and this one again; mail that arrives between them is not lost. Documentation: setting up each provider, forwarding from Gmail and Microsoft 365. The controller runs the full suites on a clone, two reviews of the whole branch, and applies the PRD's amendments: EM-289 (its own queue), SU-065 (what the application shows), SU-075 (Release 12), section 9.4 (the ceiling), SU-060 (types known).

## Coverage

| Requirement | Task |
| --- | --- |
| EM-210, EM-212, EM-289, EM-297 | 2, 3 |
| EM-247 | 4, 5, 6 |
| EM-095, EM-245 | 10, 11; 7 |
| SU-003, SU-050, SU-052, SU-053, SU-130 (channel) | 7, 11, 16 |
| SU-051, SU-054 | 2 to 5, 8 |
| SU-055 to SU-058 | 1, 2, 8, 12, 16 |
| SU-059, SU-060 | 1, 9, 16 |
| SU-061, SU-083, restore hold | 13 |
| SU-062 to SU-064 | 8, 16 |
| SU-065 to SU-067, SU-081, SU-082 | 10, 12 |
| SU-068, SU-069 | 11 |
| SU-017, SU-032, SU-073, SU-074 | 12 |
| SU-004, SU-018, SU-140 to SU-142 | 9, 14 |
| SU-070, SU-071, FR-213 | 15, 16 |
| SU-151, SU-153, SU-154 | 8, 13, 17 |
| SU-075 | Release 12, with EM-660 |
| SU-066's question, SU-125, SU-133 | stage D |
