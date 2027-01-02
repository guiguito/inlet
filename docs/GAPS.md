# Known gaps

What is known to be missing or weak, and is not planned in a release yet. What is planned is in [ROADMAP.md](ROADMAP.md). Whoever closes one deletes its line. The plan of each release keeps its own list of what later pieces need.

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
| An installation ID that cannot be read is replaced | On a store that fails for a moment. `support` waits instead (DECISIONS 38) | Release 13 A |

## Customer Support, stage A

| Gap | What it means |
| --- | --- |
| An open conversation is sent whole every 4 seconds | 126 KB for 200 entries, also when nothing is new. The first thing to improve |
| A firewall that always refuses one text with a page of its own holds back what is written after it | Other conversations should pass a message that keeps failing |
| A message whose answer was lost comes back as a new conversation | When the application sends it again after its conversation was deleted or erased |
| A note can be added twice after a lost answer | It has no idempotency key. The team alone sees it |
| `GET /blocks` has no pages | At most 1,000 by default |
| A reopening may be missing from the figures | After a reply that opens a solved conversation, a message, and the reply taken back, all within ten seconds, once it is solved again |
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

## Customer Support, stage C

| Gap | What it means |
| --- | --- |
| The words of support emails in 18 languages were not read by a fluent person | The [list](plans/support-release-13-words.md) to read, before they are first used |
| The mail of a domain that signs nothing is never verified | Its people are answered, and marked as not verified. Forwarding by a mailbox often leaves the signature as the only proof |
| Received mail is read one message after the other | At a busy time a message may show some minutes late. Nothing is lost by it |
| An answer that comes in without its reply address is found by its `References` alone | Where neither leads to a conversation, a new one opens |
| The MX record of a receiving domain is asked of the server's own DNS resolver | One that keeps an old answer has the page say that there is no record yet, while mail arrives. Another resolver for the server settles it |
| Not tried with real accounts: receiving through Resend, forwarding from Gmail and Microsoft 365, how mail programs show a thread | Amazon SES was ([DECISIONS](DECISIONS.md) 38.52) |
| An old Office file, or a text that is not UTF-8, may have no known type | It is offered as a download, as any other file. Nothing says whether an old Office file has macros |
| A program inside a ZIP is not looked for | Only a [scanner](DEPLOYMENT.md#malware-scanning) finds it |
| An animated image in the HTML of a message is not shown there | It is among the files |
| The acknowledgement is not in the conversation | The log of the email database has it |
| The language of a person who writes by email is what their program says | Some programs write that of the program. The acknowledgement may then be in the wrong one |
| An erasure does not find an address that somebody else wrote in the `To` of their email, nor every quote of the person in the emails of others | A quote that Inlet does not recognise, with the answer below or between its lines, or in a forwarded email. The answer of the erasure says which can stay. The original goes after 30 days |
| A user ID can be attached to a conversation only while a proof of it is here | After the conversation that held it was deleted, the person has to sign in or write again first |
| A submission may be stored without the conversation that a rule asks for | Only when a table is held for long and the server stops before it was tried again. The log names it, and a person can open one |
| A support database takes 1,000 emails an hour by default | Beyond, new conversations wait in Filtered. A team that receives more raises `INLET_LIMIT_SUPPORT_MAIL_PER_HOUR` ([operator limits](DEPLOYMENT.md#operator-limits)) |
| A provider that cannot be reached while receiving is set up answers `internal_error` | It reads as a fault of Inlet. Look at the network of the server, then set up again: it goes on from what was made |
| The dialogs that delete a crash, analytics, config or feedback database say "did not complete" when no answer came | It may be deleted all the same. Load the page again before trying once more. Those of support and email say so |
| The replies that wait are not counted before a project is deleted | The refusal says how many there are |

## Customer Support, stage D

| Gap | What it means |
| --- | --- |
| A webhook does not tell what a team changed on a conversation while it was in Filtered | Its assignee and its tags from then are not told when it comes back. A program that needs them reads the conversation |
| A figure may be of another day after a reply that was taken back within its ten seconds | When the conversation was solved just before, or opened again. The totals stay right |
| Erasing an address may take the time to first reply of a conversation that stays out of past figures | When the person began it from that address, and a member changed it since |
| A conversation snoozed at the moment its Late message leaves is not announced when the snooze ends | It is marked Late, and first in To answer |
| Somebody who is blocked is asked in the email that solves their conversation, and told on the page that the question is closed | Their answer is not taken |
| An answer to the question is not shown in the application while its conversation is in Filtered | It is there again once the conversation is brought back |
| Deleting a tag tells no webhook | It leaves every conversation that had it. A program that copies tags removes it itself |
| A webhook may give one text twice | When a key adds a message of the person to a conversation that the team opened, within its first ten seconds. The `entryId` is the same |
| A conversation that the team opened, marked as spam before its first reply left and brought back, is never told as opened | Its later messages are |
| A conversation opened and deleted by the version before, after going back to it, is in no report | It was never measured |
| A Late announcement that would leave during the ten seconds of a reply that is then taken back is not sent, and not queued again | It stays marked Late |
| A No starts no wait of the reply target, and announces nothing | The team sees an open conversation |
| A comment of a rating is in no webhook | A program that needs it reads the conversation |
| A program that presses the button of the rating page and hides what it is records an answer | It can be changed, and at worst a conversation is open for the team |

## The Godot SDK

| Gap | What it means |
| --- | --- |
| Not run on a real phone, nor on Windows and Linux with a display | An Android emulator and three browsers were used, and macOS. [What to try](godot-release-checklist.md) before the first release. Godot has no simulator library for the iPhone simulators of today |
| C# was never tried with a .NET build of Godot | The README says so. What a C# error looks like was read in Godot's source |
| An engine crash has no stack trace | The end of the run is reported at the next start, not its place (GD-046) |
| A second open window hears of a forget within a minute | And not at all when the player says yes again within that minute: it then keeps the old ID until it is closed |
| A game that is open while its machine sleeps for over an hour may be taken for dead | By one started in the minute after it wakes. One report too many |
| How long a killed game had lasted is known to the minute | One killed after 40 seconds says that it lasted none |
| Two windows that write their first message of all at the same moment make two devices | After both are closed, one of the two conversations is found |
| A message written without a network by somebody who then signed out waits while that window is open | It leaves when they sign in there again, or once the window is closed |
| On the web, a large config answer and the encoding of a picture hold a frame | The page has one thread. The README gives the times and says when to do it |
| The worst frame of a flood of different errors is 4 ms on a Mac, when every one is kept | With the usual five an hour, 1 ms |
| What `push_error` says while a phone has put the game away is written when it returns | It is lost if the system ends the game there |
| A module closed before the first frame, and never started again, loses what it held | A game that closes Inlet in its first frame |
| A hook written as a lambda of a wrong shape looks like one that drops everything | Godot does not tell the shape of a lambda. A method is checked |
| After a sign-out without a network, the next start shows the config values of who was signed in | Until the first answer. `inlet-sdk` does the same |
| What a game must declare to the App Store and to Google Play is our reading | The owner of the game checks it |

## The Flutter SDK

| Gap | What it means |
| --- | --- |
| Not run on a real phone, nor on Windows and Linux with a display | An Android emulator, an iPhone simulator in debug, macOS and three browsers were used. [What to try](flutter-release-checklist.md) before the first release |
| A crash of native code has no stack trace | The end of the run is reported at the next start, not its place (FL-046) |
| An obfuscated build makes new groups with each release | The trace in the report is read with the symbols of that build |
| WebAssembly keeps one of two functions with the same machine code | Errors in both count as one place |
| Two tabs opened at the same instant, on a first visit, may count as two installations, and two first messages as two devices | `localStorage` has no lock |
| A second window hears of a forget within a minute | As in the Godot SDK |
| An application killed during its very first upload to support holds the next first message for up to two minutes | So that one person does not become two devices |
| An iPhone copies the installation and the secret to a new one | Unless the application has the native line of the README |
| A no said on a device whose disk is completely full may be lost | Nothing at all can be written there |
| What an application must declare to the App Store and to Google Play is our reading | Its owner checks it |

## Email

| Gap | What it means |
| --- | --- |
| The words in 18 languages were not read by a fluent person | [One section for each language](plans/email-release-11-words.md) to read, for newsletters. Those of Release 10 were not read either |
| No message was looked at in Gmail, Apple Mail, Outlook and Yahoo | EM-404 asks for it before a release that changes how messages are made |
| A sign-up may be lost | When something writes the same contact for more than half a minute, or the server stops while one waits. Its log counts it, nobody is told, and the person has to subscribe again |
| An event of somebody erased may come back to a linked analytics database | Only when ClickHouse hangs on a copy for longer than the erasure takes (DECISIONS 39.10). It has a user ID and no address; erasing the ID again removes it |
| The check of a link domain does not notice that a proxy keeps `/n/` back | It asks for an address under `/e/`. The pages of newsletters then answer whatever the proxy says |

## Experiments

| Gap | What it means |
| --- | --- |
| A ClickHouse restored from a backup older than PostgreSQL counts units twice | Nothing notices it. Restore both from the same time ([DEPLOYMENT.md](DEPLOYMENT.md#backups)) |
| Nothing was measured at 10 million events a day | The budgets were, on 8 million events in all, on one Mac |
| "Less than a week of people" counts the days since the start | With a window of 7 days, a verdict on day 10 rests on the people of one or two days, and says nothing of it |
| Deleting a whole project while one of its runs is being ended or decided, or its split published | One of the two may fail on a deadlock, and has to be done again |
| An event named by a start before anybody sent it | The catalog shows a "first seen" for it, and no "last seen" until one comes |
| A day of events refused for their rate is known once it has lasted a day | Whoever matured before that is counted |
| A store away only during the two days that another interruption added | Adds no further wait |
| "Come back in" does not count the delay of an interruption | The units it touched count two days after it ended, so the last may come some days later than said |
| The time of a crash is the device's own clock | On one that is slow, an exception of the first minutes after the enrolment looks as if it came before, and is not counted. It is so alike in every variant |
| An enrolment written as the connection to ClickHouse breaks may land some seconds later | An erasure running just then would miss it |
| An erasure limited to one API key, as Email makes, also deletes the person's enrolments | Seen again, they count as new |
| A plan on user IDs reads as much with its sample as without | On a large database it may pass its ten seconds: give the figures by hand |
| The event store slow at the moment a result is read | The app versions on the chart, and the late `setExperiment` among the causes, are left out |

## Documents

The Notion pages and `docs/prd` say the same since December 27, 2026. When a change reaches the mirror alone, its page and section are listed here until Notion has it.

Not in Notion yet, from Release 15: Experiments (its status, EX-001, 002, 003, 016, 020, 023, 025, 030, 032, 033, 041, 042, 053, 055, 060, 062, 070, 073, 074, sections 7, 9.3 and 12, B.1, B.3, B.5), Foundations (its status, 10.15, and the decision on added migrations), UX Analytics (AN-056, AN-190), Remote Config (RC-130), In-App Messages (section 15 and Appendix C).
