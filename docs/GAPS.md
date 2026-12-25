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

## Documents

The PRDs in `docs/prd` are ahead of their Notion pages since December 25, 2026:

- Customer Support: status, SU-004, SU-082, SU-085, SU-103, SU-110, SU-142, SU-162, SU-163, SU-165, SU-167 to SU-169, sections 7.2, 7.4, 8.1, 9.4, 12 and 13.
- Foundations: status, FR-088, section 28.
