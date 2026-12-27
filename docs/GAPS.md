# Known gaps

What is known to be missing or weak, and is not planned in a release yet. Whoever closes one deletes its line. The plan of each release keeps its own list of what later pieces need.

## The platform

| Gap | What it means | Found |
| --- | --- | --- |
| A password cannot be changed | There is no route and no page for it. The first account keeps the one it was made with | Release 13 A |
| API keys say nothing of who made them | A key keeps working after its maker is removed, the list names no maker, and an Admin can change the value of anybody's key unseen. After a leak every key must be replaced ([SUPPORT.md](SUPPORT.md#who-should-hold-a-secret-key)) | Release 13 A |
| An Admin can remove whoever installed Inlet | As long as one Admin is left. The way back is SQL ([DEPLOYMENT.md](DEPLOYMENT.md#when-nobody-who-should-is-an-admin-any-more)) | Release 13 A |
| The ceiling of requests counts an invented key as a key | On public routes without a tighter limit. A second ceiling for each address would close it, and needs a figure that an office can live with | Release 13 A |
| Slack messages leave at about 40 a minute for all of Inlet | One busy source delays the alerts of the others | Release 13 A |

## The SDK, modules published before 0.6.0

| Gap | What it means | Found |
| --- | --- | --- |
| The error page of a proxy is taken for an answer of Inlet | While a server is replaced, crash and analytics drop what they were sending, a submission fails for good, and config stops asking until the next start. `support` tells the two apart (DECISIONS 38.23) | Release 13 A |
| An installation ID that cannot be read is replaced | On a store that fails for a moment. `support` waits instead (DECISIONS 38) | Release 13 A |

## Customer Support, stage A

| Gap | What it means |
| --- | --- |
| An open conversation is sent whole every 4 seconds | 126 KB for 200 entries, also when nothing is new. The first thing to improve |
| A firewall that always refuses one text with a page of its own holds back what is written after it | Other conversations should pass a message that keeps failing |
| A message whose answer was lost comes back as a new conversation | When the application sends it again after its conversation was deleted or erased |
| A note can be added twice after a lost answer | It has no idempotency key. The team alone sees it |
| `GET /blocks` has no pages | At most 1,000 by default |
| A reopening may be counted twice | After send and solve, a message, send and solve, and an undo within ten seconds. Settle it before the figures of stage D |
| The inbox was not tried with a real screen reader, phone or Safari | Firefox passes; WebKit does not give the focus back after a click of the mouse |

## Customer Support, stage B

| Gap | What it means |
| --- | --- |
| A crash and a message without a common ID are not matched | Above all after a restart, for somebody who is not signed in, in an application without analytics. Nothing says that a crash may be missing ([SUPPORT.md](SUPPORT.md#what-your-application-must-send-for-a-crash-to-be-found)) |
| The sessions of a conversation begin anew with another installation | With two devices, a crash of the first whose report has no user ID is not found once the second has written. An erasure could not find those sessions otherwise |
| In an opened crash report, the card of the conversations comes late | It moves the reports below it once |
| "Link a crash…" needs a role in the project | Somebody with a role in the crash database alone can link only what the panel found. No route lists the crash databases for them |
| A crash filter with no conversation has no name | It says "Linked to a crash group": no route gives the name of a group from its ID alone |
| A conversation that returns is easy to miss | It stands last in To answer, after everyone who waits, already read. Nothing in the list says that it is back, or why |
| Two people proven on one installation are each warned of | As on a shared computer. Nothing tells which of the two a crash without a user ID is of |
| The clock of a device decides what came before the message | An event that happened just after the message is shown as before it, when the clock is behind by less than a minute |
| The usage part was not measured at 10 million events a day | A late second look costs the older events alone, and says so |
| A cold disk was not measured | For an ID that 10,000 conversations carry, the lookup reads up to 10,000 pages, one by one. Past a second it says that it is not known |
| Without statistics, the preview of an erasure is slow | As after a restore, until PostgreSQL has analyzed the tables. Run `analyze` |
| A long read of the context by an agent may show an item twice | `from` is a place in a list that is read again |
| A conversation that comes back is easy to miss | In To answer it stands by how long its person has waited, and one that was replied to waits for nothing, so nothing puts it first |
| A regression may go untold | When a reply taken back in the same ten seconds restores the wait that the crash had ended |
| An MCP tool drops an argument it does not know | At the top level, for every tool of the server, without a word. Inside an object, those of support refuse it |

## Email

| Gap | What it means |
| --- | --- |
| The words in 18 languages were not read by a fluent person | [One section for each language](plans/email-release-11-words.md) to read, for newsletters. Those of Release 10 were not read either |
| No message was looked at in Gmail, Apple Mail, Outlook and Yahoo | EM-404 asks for it before a release that changes how messages are made |
| A sign-up may be lost | When something writes the same contact for more than half a minute, or the server stops while one waits. Its log counts it, nobody is told, and the person has to subscribe again |
| An event of somebody erased may come back to a linked analytics database | Only when ClickHouse hangs on a copy for longer than the erasure takes (DECISIONS 39.10). It has a user ID and no address; erasing the ID again removes it |
| The check of a link domain does not notice that a proxy keeps `/n/` back | It asks for an address under `/e/`. The pages of newsletters then answer whatever the proxy says |

## Documents

The PRDs in `docs/prd` are ahead of their Notion pages since December 25, 2026. What each page of Email, and UX Analytics and Foundations for it, has to take is in [the acceptance document of Release 11](plans/email-release-11-acceptance.md#7-notion-pending). The others:

- Customer Support: status, SU-004, SU-012, SU-015, SU-017, SU-072, SU-082, SU-085, SU-100 to SU-104, SU-110, SU-141, SU-142, SU-153, SU-162, SU-163, SU-165, SU-167 to SU-169, sections 5.7, 7.2, 7.4, 8.1, 8.3, 9.4, 12 and 13.
- Crash Reports: CR-122. UX Analytics: AN-128, AN-205.
- Foundations: status, FR-088, section 28.
