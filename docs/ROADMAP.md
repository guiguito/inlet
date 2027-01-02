# Roadmap

What is built, what is being built and what comes next, on one page. What each release holds is in its PRD, what is known to be weak and has no release is in [GAPS.md](GAPS.md), and why something was left out is in [DECISIONS.md](DECISIONS.md). There are no dates: a release is ready when it is.

Updated on January 2, 2027, and with every merge that changes a line of it.

## Released

Feedback, crash reports, analytics, remote config, and the first release of email (Release 10: contacts, templates, one message at a time).

Since December 30, 2026:

| What | Where it is described |
| --- | --- |
| Release 11: newsletters and campaigns | [EMAIL.md](EMAIL.md) |
| Release 13, stage A: conversations from the application, and the inbox | [SUPPORT.md](SUPPORT.md) |
| Release 13, stage B: what Inlet knows of the person beside a conversation, links to crashes, a conversation that waits for a fix | [SUPPORT.md](SUPPORT.md) |
| Release 13, stage C: email in Customer Support. People write to a support address and are answered by email, in the same inbox; and a submission can become a conversation | [SUPPORT.md](SUPPORT.md), [EMAIL.md](EMAIL.md) |
| Release 13, stage D: reports, a reply target, ratings and webhooks. The last of Customer Support | [SUPPORT.md](SUPPORT.md) |
| `inlet-sdk` 0.6.0, with `inlet-sdk/support`, on [npm](https://www.npmjs.com/package/inlet-sdk) | [packages/sdk](../packages/sdk/README.md) |
| Release 16: the Godot SDK, `inlet-godot` 0.1.0 ([tried on phones](godot-release-checklist.md)): submitted to the Godot Asset Store, which reviews it before it is public | [packages/godot](../packages/godot/addons/inlet/README.md), [requirements](prd/godot-sdk.md) |
| Release 17: the Flutter SDK, `inlet_flutter` 0.1.0, on [pub.dev](https://pub.dev/packages/inlet_flutter) ([tried on phones](flutter-release-checklist.md)) | [packages/inlet_flutter](../packages/inlet_flutter/README.md), [requirements](prd/flutter-sdk.md) |

## Built, not released yet

Nothing.

## Being built

| What | Where it is described | Plan |
| --- | --- | --- |
| Release 15: Experiments. Whether the variant of a split is better, or that nobody can tell yet | [Experiments](prd/experiments.md) | [Being built](plans/experiments-release-15.md) |

## Next

| Order | What | Where it is described | Plan |
| --- | --- | --- | --- |
| 1 | The Godot addon public on the asset store, then its link in the README | [packages/godot](../packages/godot/addons/inlet/README.md) | |
| Not decided | Release 12: automated email flows, signals from crashes and feedback, the question block, replies to newsletters and campaigns | [Email Campaigns and Flows](prd/email-campaigns.md) | Not written |
| Not decided | Release 14: In-App Messages | [In-App Messages](prd/in-app-messages.md) | Not written |

## Moved from one release to another

| What | From | To | Why |
| --- | --- | --- | --- |
| Replies to newsletters and campaigns that open a conversation (SU-075) | 13 | 12 | It needs the settings of replies (EM-660), which Release 12 builds |
| Conversations from a submission, and the rules that open them (SU-070, SU-071) | 13, stage B | 13, stage C | Only email can answer most people who fill in a form |

## To do around the release

- One real send through Resend, and one message received and answered through it. Amazon SES was tried on December 28, 2026 ([DECISIONS.md](DECISIONS.md) 38.52).
- A mailbox forwarded to a support address from Gmail and from Microsoft 365.
- The words in 18 languages read by somebody fluent, each before it is first used ([newsletters](plans/email-release-11-words.md), [support](plans/support-release-13-words.md)).
- Messages looked at in Gmail, Apple Mail, Outlook and Yahoo.
