# Inlet — Email Content and Newsletters PRD

## Document Status
**Status:** Content (sections 3.1 to 3.6) built in Release 10, on December 24, 2026, but the question block, in Release 12; newsletters (sections 3.7 to 3.10) specified, not built, in Release 11.
**Product:** Inlet — Email capability
**Language:** English
**Parent:** Email PRD, whose concepts, credential matrix, error codes, decisions and release plan apply here. This page holds `EM-400` to `EM-499`.
**Sources:** the HappyMailing codebase (Email PRD, Appendix B); the brand rules of Foundations section 20.
**Notion page:** https://app.notion.com/p/43fd33dfffca8148831ed8bbab0c9fc4
**Repository mirror:** `docs/prd/email-newsletters.md`
**Last revised:** December 24, 2026

> **Positioning in one line.** Write once, in blocks or in Markdown, and get an email that renders everywhere and a page worth linking to, in the reader's language. It is not a page builder: the blocks are few, and each one works in every mail client.

## 1. Summary
This page specifies what is written and how it is published. The first half is the content every kind of message shares: blocks, merge tags, conditions, templates, media, brands, languages, checks, previews and tests. The second half is newsletters: a publication, its issues, and the public pages where people subscribe and read.

## 2. Concepts
- **Content:** A subject, a preheader and a body, in one or more languages.
- **Block:** One unit of a body, such as a heading, a paragraph, an image or a button.
- **Edition:** The content in one language. The edition of the default language always exists.
- **Merge Tag:** A place in the text filled with a value of the contact or the request.
- **Condition:** A part of the content shown only to some recipients.
- **Template:** Content saved for reuse, with versions.
- **Brand:** The look of messages and pages: logo, colours, type, footer.
- **Pre-flight:** The checks that say whether a sending may leave.
- **Web Reader:** The public page that shows an issue.
- **Placement:** Where on a public page a person acted, such as the bar at its top or the card in the middle of an article.

## 3. Functional Requirements
### 3.1 Bodies and Blocks
- **EM-400:** A body shall be stored as an ordered list of blocks, and edited as blocks or as Markdown, with no loss between the two: every block has one Markdown form (Appendix A), and what is typed in either view shows the same in the other. The API accepts and returns both.
- **EM-401:** A sending or a template shall have one of three formats: `blocks`, the default, sent as HTML with a plain-text part; `text`, plain text only; and `html`, the author's own HTML, with a plain-text part derived from it or written by hand.
- **EM-402:** In the `html` format, the author's document is sent as written, with merge tags and conditions applied, scripts, forms and event handlers refused, and no layout added. A marketing message must contain `{{unsubscribe_url}}` or `{{preferences_url}}` and the postal address (`{{postal_address}}`), and a service message `{{preferences_url}}`, or pre-flight fails. Output of tools such as React Email is accepted in this way. Also refused, because a mail client or a value could turn them against the reader: embedded pages, SVG and MathML, a base address, an automatic refresh, a link that is not a whole address, a tag that never ends, and a merge tag in a comment, a style or an attribute without quotes.
- **EM-403:** The blocks shall be: heading (three levels), text, image, button, two columns, callout, list (bulleted or numbered, one level of nesting), quote, code, divider, spacer, hero (image, title, text and button), question (EM-664), condition (EM-413) and raw HTML limited to a safe subset: every element closed, no class, comment, repeated attribute, address in a style or negative margin. Text supports bold, italic, strikethrough, code and links.
- **EM-404:** Compiled HTML shall use table layout and inline styles, be 600 pixels wide and fluid on a phone, declare its language and direction, hold a hidden preheader, include dark-mode styles, and be checked against Gmail, Apple Mail, Outlook for Windows and the web, and Yahoo before a release that changes the compiler. Button text takes a legible colour derived from the accent, as hosted forms do (Feedback Collection FR-139).
- **EM-405:** Editors shall save drafts by themselves 1.5 seconds after the last change, show the state of the save, and carry a revision. A save on an older revision is refused with `stale_revision`, and the editor offers to compare or to keep a copy. Leaving saves what is pending first, and asks when it cannot be saved or takes more than a moment. What a lost network or an ended session refused is saved again by itself. A creation page creates nothing until something is typed. What is scheduled or in use is never changed by an autosave (EM-472).
- **EM-406:** The block editor shall add a block anywhere, reorder by dragging and by keyboard, duplicate, delete, undo and redo every change to the body, insert at the cursor, keep the headings, lists, links and marks of a text pasted from another program, and take an image by paste or drop, asking for its alternative text.
- **EM-407:** Content shall be validated when it is saved and answer every problem with its place — an unknown tag, an unclosed condition, a link without a scheme, an unknown block. A draft with problems is kept; it cannot be sent.
- **EM-408:** Links shall be `https`, `http`, `mailto` or `tel`, or one of the link tags of EM-410. An address with several parameters, with merge tags inside its query, or with brackets shall come out as it was meant, encoded once. A merge tag may be a whole address, as `{{value.reset_url}}` is, only when the value is an `https` address, checked when the message is rendered: a transactional request with another value is refused, and in another message the link is left out as text. Otherwise a merge tag may fill a part of an address's path, parameters or fragment, a mailbox or a telephone number, never its scheme or its domain.
- **EM-409:** A body shall be at most 512 KiB as stored, and a compiled HTML part at most 1 MB.

### 3.2 Merge Tags and Conditions
- **EM-410:** The merge tags shall be `{{first_name}}`, `{{last_name}}`, `{{company}}`, `{{email}}`, `{{language}}`, `{{attr.key}}` for a contact's attribute; `{{value.key}}` for a value given in a transactional request or carried by the event that started a flow; `{{sender_name}}`, `{{postal_address}}`, `{{list_name}}`; and the links `{{unsubscribe_url}}`, `{{preferences_url}}`, `{{web_version_url}}` and, in a confirmation only, `{{confirm_url}}`. A tag that has no meaning for the kind of message — an unsubscribe link or a list in a transactional or a service one, a preference link in a transactional one — is refused when it is saved. Spaces inside the braces are allowed. A fallback follows a bar: `{{first_name | "there"}}`. The interface inserts tags from a list with the database's own attributes.
- **EM-411:** A value shall be inserted once, never read again for tags or conditions, and escaped for the place it lands in: text, an HTML attribute, a part of an address, a header, plain text. No value can add markup, a header or a tag.
- **EM-412:** Tags shall work in subjects, preheaders, bodies, link addresses, button labels and alternative texts, in every kind of message. An empty value without a fallback leaves nothing, and pre-flight says how many recipients that concerns.
- **EM-413:** A condition shall be a block that holds other blocks, or a span inside text, written `{% if … %}`, `{% elif … %}`, `{% else %}`, `{% endif %}` in Markdown and in the `html` and `text` formats, nested up to eight levels.
- **EM-414:** A test shall compare a merge tag, a tag of the contact (`tag`), or its subscription to a list (`list`) with `==`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `not contains`, `in` or by its mere presence, joined by `and`, `or` and `not`, with parentheses. Text compares without regard to case, and numbers only with numbers. The four orderings compare numbers, or dates: a real day, at midnight UTC, or an RFC 3339 instant. By mere presence, empty text and `false` do not hold, and `0` does. A missing value holds for `!=` and `not`. On `tag` and `list`, `contains` means membership.
- **EM-415:** A condition that reads something unknown, or does not close, shall be refused with its place (EM-407). It is never sent as text and never published on a page.
- **EM-416:** The plain-text part shall be derived from the blocks, with headings, lists, buttons and link addresses readable, and may be written by hand per edition. A hand-written part stays as it is when the body changes, and pre-flight says that it does.

### 3.3 Templates and Brands
- **EM-420:** A template shall have an ID prefixed `tpl_`, a key for use by a backend, a name, a description, a purpose — campaign, newsletter, flow or transactional —, a format, content in each language, and for transactional ones the values it expects with their types, whether each is required, and an example. It may belong to one newsletter. The purpose is chosen at creation and does not change. The key, the name and the description are not part of a version: changing them takes effect at once.
- **EM-421:** Saving a template shall create a draft; publishing shall create an immutable version. A transactional request uses the published version unless it names one, so that an edit in progress never reaches a customer. Any version can be read, compared, previewed and restored. Restoring publishes the version's content as a new version; the draft follows when it had no unpublished change and is kept otherwise.
- **EM-422:** Using a template in an issue, a campaign or a flow step shall copy its content. Later changes to either leave the other as it is. An issue, a campaign or a sent message can be saved as a template, the last while its content is kept: one whose content came with its request gives that content, and the names and types of its values without the recipient's; one sent with a template leads to that template.
- **EM-423:** A new email database shall offer starter templates in its default language, added when chosen: a product launch, a plain note from the founder, a targeted offer, a win-back, a weekly digest, a receipt, a security alert, a welcome, a "your bug is fixed" note and, from Release 12, a one-question survey. A starter that is not written in the default language is added in English, to translate.
- **EM-424:** Deleting a template a flow or a recent transactional request uses shall say so. Templates a flow uses cannot be deleted until it is replaced there; a transactional template asks for its key.
- **EM-425:** A brand shall have a name, a logo, an icon, an accent, background, surface and text colours for light and dark, a type choice (sans, serif or mono), a header alignment, a corner radius, links to a website and social profiles, a footer text per language, and whether messages say they were sent with Inlet, off by default. Senders and newsletters use a brand. Every one of these fields is editable and visible in messages and pages.

### 3.4 Media
- **EM-430:** Media shall be uploaded to object storage through the platform's pipeline: PNG, JPEG, WebP, GIF or SVG, up to 10 MB, validated by content, scanned where the deployment scans, and stripped of metadata. Images are re-encoded no wider than 1,200 pixels, WebP as PNG or JPEG since Outlook does not show it, an SVG drawn to PNG, and an animated GIF kept as it is. An image has at most 25 megapixels and 16,383 pixels on a side. Only a GIF may be animated. An SVG is drawn at twice the size it declares; one that holds text, HTML, entities, or a picture other than an embedded PNG or JPEG is refused, as is one that takes more than ten seconds to draw.
- **EM-431:** Media shall be served from an unguessable address on the link domain, without a credential, cached for long and never executable. The interface shall say that a file added to a message is public.
- **EM-432:** The library shall list, search and show where each file is used. Deleting a file used by something sent warns that it will disappear from those messages. Alternative text is kept per file and per use. Content given in the request of a single message is not searched.
- **EM-433:** Image addresses in messages shall always be absolute. An image from another host is allowed, with a pre-flight warning when its address is plain HTTP.

### 3.5 Checks, Previews and Tests
- **EM-440:** Pre-flight shall run on request, in the send dialog, when a sending is scheduled and again when it starts, on every edition and variant. It answers each check with pass, warning or failure, and what to do:

| Check | Failure | Warning |
| --- | --- | --- |
| Connection | Not ready; no events, for marketing and service | Limited; not enough quota today; the test connection |
| Public address | Not `https`, or this machine, for marketing and service: unsubscribe links would not work; the link domain in use does not answer | The same on the test connection |
| Domain | EM-243 | No DMARC |
| Sender | No postal address, for marketing | No postal address, for service |
| Subject | Empty | No preheader; over 90 characters; all capitals |
| Body | Empty, once the layout is set aside | — |
| Tags and conditions | Unknown or unclosed | Recipients for whom a value is empty, counted |
| Unsubscribe | Missing in the `html` format | — |
| Links | Without a scheme, or to this machine | Over plain HTTP; through a public link shortener, which filters distrust |
| Size | Over 1 MB | Over 95 KB, which Gmail cuts, and with it the unsubscribe link |
| Images | — | Without alternative text; more than two thirds of the message |
| Plain text | Missing | Hand-written and older than the body |
| Languages | — | Editions missing, with the number of people who will get the default |
| Words | — | Phrases and punctuation that spam filters distrust |
| Audience | Empty; a list or segment gone | Over the warm-up volume; people skipped, by reason |

1 MB is 1,000,000 bytes here, and 95 KB is 95,000. Links are read, not visited: Inlet makes no request to an address an author typed (Foundations 12.1). A sending that fails pre-flight at its scheduled time does not leave; it is held and announced (EM-217).
- **EM-441:** The preview shall show the message as the reader will get it, in phone and desktop widths, on light and dark backgrounds, as HTML, plain text and source, per edition and variant, with a sample contact, a chosen contact, or values typed in. It is compiled by the code that sends.
- **EM-442:** A test shall send up to five separate messages, one per address, with a chosen language, variant and contact's values, `[Test]` before the subject, working links that change nothing, and no effect on reports. A signed-in person can send tests to anyone, 50 a day per database; a key only to members of the project (EM-152).

### 3.6 Languages
- **EM-450:** Inlet's own words in messages and public pages — footers, confirmation, preference centre, unsubscribe, subscribe page, reader, error and success texts, dates — shall exist in English, French, Spanish, German, Italian, Portuguese, Dutch, Polish, Swedish, Danish, Norwegian, Finnish, Turkish, Japanese, Korean, Chinese, Arabic and Hindi. The build shall fail when one of them lacks a string. Arabic is laid out from right to left.
- **EM-451:** A language shall be stored in its canonical BCP 47 form and matched by its nearest edition: `fr-CA` reads the edition `fr-CA`, else `fr`, else the default.
- **EM-452:** An edition shall be complete when it has a subject and a body. An incomplete edition is not sent; its readers get the default one, and the send dialog says how many. The editor can copy the default edition into another as a start.
- **EM-453:** A change to the brand, the sender or the layout shall apply to every edition at once, because messages are compiled from content and never from stored HTML. Scheduling a sending, updating it, and publishing a template, a flow or a confirmation or welcome message each freeze a content version, with the brand and the sender as they are then. A later change to either is offered as an update and changes nothing by itself. Public pages show the brand as it is now.
- **EM-454:** The team's own words on public pages and in confirmation and welcome messages shall be editable in each language, the default one included.
- **EM-455:** Words Inlet writes on public pages and in messages shall follow the voice of Foundations 20.6 in every language, and be read by a fluent person before release.

### 3.7 Newsletters
- **EM-460:** A Creator or Admin shall be able to create a newsletter with a name, a slug, a description, a sender, a brand, a timezone, languages with a default, and its list. The slug shall be unique in the deployment and give the public address `/n/{slug}`; the interface shall propose a free one, and changing it shall redirect the old address for as long as nobody else takes it. The subscribe page, the archive, the reader and the feed can each be switched off, and are on when a newsletter is created, as are the latest issues on the subscribe page, the first name, the reader's subscribe button, cards and share bar; the number of readers and the team's own button are off. Deleting a newsletter follows EM-037 and states that its public pages disappear.
- **EM-461:** The **subscribe page** shall show the brand, a headline, a description, the form, and, when switched on, the number of readers and the latest six public issues. The **embed** shall offer the same form as an inline frame that sizes itself, allowed anywhere, nowhere or on listed origins as hosted forms are (Feedback Collection FR-135), and as plain HTML that posts to Inlet. Neither uses a cookie or browser storage, and both work without a script.
- **EM-462:** The form shall ask for an address and, when switched on, a first name and a language, proposed from the page's or the browser's. It carries a hidden field that only programs fill. After sending it, a page says the same thing whoever the address belongs to: with double opt-in, "Check your inbox to confirm."; without, "Thank you. If this address needs to confirm, a message is on its way." A person already subscribed receives a message that says so with a link to their preferences, at most once a day; it is a service message. An address that left this list, or left everything, receives a confirmation whatever the list's setting (EM-032). An address suppressed for another reason receives nothing.
- **EM-463:** The form may ask, by a separate box that starts empty, for consent to individual tracking, in words the team can edit. The words shown are kept in the consent record.
- **EM-464:** Double opt-in shall be on when a list is created. Turning it off shall ask for confirmation and say what is lost: the proof that the address belongs to the person. The confirmation message belongs to the list, has a subject and a body the team can edit in each language, starts with a text of Inlet's in every language of EM-450, and must contain `{{confirm_url}}`.
- **EM-465:** A **welcome message**, off by default, shall be sent once when a subscription to the newsletter becomes `subscribed`, except by an import, a batch or a bulk action (EM-024). It is a marketing message of the newsletter's list.
- **EM-466:** The **archive** and the **web reader** shall publish an issue once it has been sent, or once it is published on the web only (EM-476), unless it is marked private. A private or unsent issue answers `404`, and so does every issue, its sharing image, the feed and the sitemap while the archive is off. "View in browser" in a message opens the edition its reader received, and works for the holder of the message even when the issue is private or the archive is off.
- **EM-467:** A signed-in member with access shall be able to open an unsent issue in the reader, marked as a preview and not counted.
- **EM-468:** The reader shall show the title, date, reading time, the article, the language choice when there are editions, and, each switchable with its own words in each language: a subscribe button in a bar at the top, a card in the middle of the article, a card at its end, a share bar (copy link, X, LinkedIn, email) and one button of the team's own with a label and an address. More issues follow. Shared links carry `ref`.
- **EM-469:** On public pages, merge tags about the reader show their fallback or nothing, conditions about the reader take their `else` branch or disappear, and links meant for one recipient are left out. Pages shall carry titles, descriptions, sharing images drawn from the brand and the title, `Article` structured data, a canonical address, `hreflang` for each edition, the language and direction of what they show, an icon, a link to the feed, and a `noindex` when the newsletter asks for it. A newsletter has an RSS feed per language with the last 25 public issues, their full content and stable identifiers, and a sitemap.

### 3.8 Issues
- **EM-470:** An issue shall belong to a newsletter and move through the states of EM-217. It has a title, its own slug, content, whether it is public, and an audience: the newsletter's subscribers, narrowed when wanted by a segment. HappyMailing's filter by tag is such a segment.
- **EM-471:** An issue shall be sent now or at a time (Email PRD EM-151), after pre-flight. Only an issue in `draft` can be scheduled or sent, EM-217 says which can be moved or returned to draft, and none can be sent a second time.
- **EM-472:** Editing a scheduled issue or campaign shall save beside the scheduled version, marked "Changes not in the scheduled version", and take effect only when a person, or a key that may send to many, chooses Update the scheduled version, which runs pre-flight and states the number again. When the time comes first, the scheduled version leaves and the changes are offered as a copy. Unscheduling keeps the changes as the draft. Once sending, content and audience are frozen; the text of an issue's web page alone may still be corrected, and says when it was.
- **EM-473:** The audience shall be the subscribers when the issue starts. People who subscribe later read it in the archive. A follow-up (EM-218) can send it to those who subscribed in the seven days after.
- **EM-474:** Pausing, resuming, stopping, the guard, the first tenth, pacing, retries of failures, goals, link parameters and tests of two subjects or contents shall work for an issue as they do for a campaign (Email Campaigns and Flows), and its frequency cap and quiet hours as the newsletter chooses, both off by default because a newsletter has its rhythm.
- **EM-475:** How an issue ends is EM-217's. Its page always shows how many failed, were skipped or are unknown, and what can be done about each. An empty audience is refused before it starts.
- **EM-476:** An issue may be published on the web without being sent.
- **EM-477:** An issue may be duplicated, with its editions and without its results, and deleted while in draft, scheduled, held or failed before any message left. Deleting a sent issue removes it from the archive and keeps its report until an Admin deletes that too.
- **EM-478:** The list of issues shall show every state, search by title, and give for each its date, recipients, delivery, clicks and unsubscribes.
- **EM-479:** A calendar shall show what is scheduled across newsletters and campaigns, so that two sendings to the same people on one day are seen.

### 3.9 Public Page Figures
- **EM-480:** Inlet shall count, per newsletter, issue, language, placement and day: page views, presses of the subscribe and team's buttons, shares by channel, sign-ups, and confirmed subscriptions, with the referring host or `ref`. It counts events and not people: public pages hold no visitor ID, and Inlet derives none from an address or a browser (Foundations 12.2). Machines that announce themselves are left out. The counts leave with the newsletter. The page reports them to `POST /n/{slug}/seen`, which accepts only known placements and issues, holds no body beyond them, and is limited per newsletter and, behind a trusted proxy, per address; without a script only views and sign-ups are counted.
- **EM-481:** The newsletter's page shall show, for 7, 30, 90 or 365 days: readers now, gained and lost per day; where they came from; the funnel from views to sign-ups to confirmed subscriptions, by placement and by issue; the pages that brought most readers; deliveries, clicks and unsubscribes per issue; and readers per language. A sign-up counts as a conversion only once confirmed when double opt-in is on.

### 3.10 Operating a Newsletter
- **EM-485:** A newsletter's people shall be the contacts subscribed to its list, listed with the filters of EM-019, added, imported and exported there. A person added by hand follows EM-033.
- **EM-486:** The settings of a newsletter shall be one page with a live preview of the subscribe page, the reader, the embed and a message, in each language.
- **EM-487:** Every feature of this page shall be available through the API and MCP but the upload of files.

## 4. API Contract Direction
Under `/v1/email-databases/{id}`:
- `/content/check`, `/content/render` (which also takes `brand`, a look not saved yet, and for a confirmation `listId`), `/content/convert` (between blocks and Markdown), `/content/reference`
- `/templates`, `/templates/{templateId}`, `/publish`, `/versions`, `/versions/{number}/restore`, `/compare`
- `/brands`, `/media`
- `/newsletters`, `/newsletters/{newsletterId}`, `/report`
- `/newsletters/{newsletterId}/issues`, `/issues/{issueId}`, `/duplicate`, `/publish-web`
- Shared by issues and campaigns: `/sendings/{sendingId}/preflight`, `/test`, `/send`, `/schedule` (`PUT` and `DELETE`), `/update-scheduled`, `/confirm`, `/follow-up`, `/pause`, `/resume`, `/stop`, `/retry-failures`
- Public: `/n/{slug}`, `/n/{slug}/embed`, `/n/{slug}/subscribe`, `/n/{slug}/{issueSlug}`, `/n/{slug}/feed.xml`, `/n/{slug}/sitemap.xml`, `/n/{slug}/image`, `/n/{slug}/icon`, `/n/{slug}/seen`, `/m/{mediaKey}`

A form on another site posts to `/n/{slug}/subscribe` as a plain HTML form and is answered by a page, so the route needs no cross-origin permission (Foundations FD-015).

## 5. Data Model
- **Template:** ID, key (unique), name, purpose, newsletter, draft, revision, published version. **Template Version:** number, content, values expected, author, time.
- **Brand**, **Media** (`med_`, storage key, type, size, dimensions, alternative text).
- **Newsletter:** ID (`nwl_`), list, slug (unique in the deployment), former slugs, sender, brand, timezone, languages, words per language, switches of the pages, embedding rule, default cap and quiet-hour choice. Its confirmation and welcome messages are its list's.
- **Issue:** ID (`iss_`), newsletter, slug (unique in it), content, revision, audience, public, web correction time, and the fields every sending shares: state, sender, scheduled at with its timezone, confirmed count, started and finished times, content version, the scheduled version beside the edited one, why it is held, the sending it follows, goal, tracking, guard settings, actor.
- **Page Counter:** newsletter, issue, language, placement, referrer, day, counts.

Content is one JSON structure, `{format, subject, preheader, blocks | html | text, plainText?}` per language and variant, validated by one schema shared by the API, MCP and the interface. Beside a hand-written text, the server keeps `plainTextFor`, a fingerprint of the body it was written for, which tells when the body has changed since.

## 6. Acceptance Criteria
- Every block converted to Markdown and back is identical, for the starter templates and for a thousand generated bodies.
- A first name of `<img src=x onerror=…>`, of `{{attr.plan}}` and of a line break followed by a header arrives as those characters, in HTML, in text, in a subject and in a link.
- `{% if tag == "vip" %}` selects contacts with the tag in an issue, a campaign, a flow and a transactional message. An unclosed condition cannot be saved as sendable.
- A link with three parameters, one of them a merge tag, opens the intended address.
- An issue with a merge tag in its subject arrives with it filled.
- Changing the brand's colour changes every edition of a draft and none of a sent issue.
- `fr-CA` readers receive the `fr` edition, with a French footer and a French unsubscribe page. Each of the 18 languages has every string.
- The reader and the feed show no braces, no condition and no personal link for an issue that uses all of them.
- The subscribe page works without a script and in a frame, sets no cookie, and answers the same for a new, a subscribed and a suppressed address.
- Turning the archive off makes the issue, its sharing image, the feed and the sitemap answer `404`.
- Typing in a scheduled issue, or changing its brand, changes nothing that leaves until the scheduled version is updated.
- `{{value.reset_url}}` works as a button's address with an `https` value, and is refused with `javascript:` or `http:`.
- An issue scheduled for 9:00 Europe/Paris leaves at 9:00 there, in winter and in summer, whoever scheduled it from wherever.
- Two people editing one issue: the second save on an old revision is refused and nothing is lost.
- A message over 95 KB warns; an empty body with a full layout fails.
- Compiled messages pass the accessibility checks of Email PRD section 11 and are read in the clients of EM-404.

## 7. Risks and Mitigations
- **Rendering differences between mail clients.** Mitigation: few blocks, one compiler, a gallery of reference messages re-read when it changes.
- **Public pages used to spread spam or phishing** by a member of the team's deployment. Mitigation: only members publish, HTML is limited, slugs can be withdrawn at once.
- **Subscribe forms used to flood a stranger's inbox.** Mitigation: EM-035, which bounds what one address receives from the whole email database.
- **Translated interface text of poor quality.** Mitigation: EM-455; a language that was not reviewed is not offered.

## 8. Decisions
- *Blocks as the stored form,* Markdown as a view, because HappyMailing stored Markdown and lost the blocks.
- *One syntax with strict checking.* HappyMailing's fallback worked with one kind of quote and failed in silence with the other.
- *Issues and campaigns share one sending,* so that protections built for one exist for both.
- *Page figures count events and not visitors.* HappyMailing hashed addresses and browsers, which Inlet's privacy baseline forbids.
- *Copies and not links between templates and what uses them,* so that editing a template never changes what is scheduled.
- *Reserved slugs.* The words `embed`, `subscribe`, `feed.xml`, `sitemap.xml`, `image`, `icon` and `seen` cannot name an issue.

**Recommended defaults, adjustable in technical design:** autosave after 1.5 seconds; body 512 KiB; media 10 MB, 1,200 pixels wide; tests 5 at once and 50 a day; subject warning at 90 characters; size warning at 95 KB; feed 25 issues; archive preview 6 issues.

## Appendix A — Markdown Forms of Blocks
HappyMailing's syntax is kept where it was unambiguous. A backslash before a line keeps it as text, an empty comment (`<!-- -->`) separates two lists of one kind, an address with spaces goes between `<` and `>`, and a line that is no block is kept as a broken block, reported and never sent. "Do not track" is written `{untracked}` after a link, a button or a linked image, and `data-untracked` in HTML.

| Block | Markdown |
| --- | --- |
| Heading | `#`, `##`, `###` |
| Text | A paragraph; `**bold**`, `*italic*`, `~~strikethrough~~`, code between backticks, `[label](address)` |
| Image | `![alternative text](address)` on its own line, with an optional link around it |
| Button | `[CTA: Label -> address]` on its own line |
| Two columns | `:::columns`, two parts separated by `+++`, `:::` |
| Callout | `:::callout`, blocks, `:::` |
| List | Lines that begin with a hyphen or with `1.`, indented for the second level |
| Quote | `> ` |
| Code | Three backticks |
| Divider | `---` |
| Spacer | `:::spacer 24` |
| Hero | `:::hero`, an image, a heading, text and a button, `:::` |
| Question | `:::question fdb_… el_…` (EM-664) |
| Condition | `{% if … %}` and its companions on their own lines |
| Safe HTML | `:::html`, HTML, `:::` |
