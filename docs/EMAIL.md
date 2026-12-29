# Email

An email database holds the contacts of one product, the lists they agreed to be on, and the messages
Inlet sends them through your own Amazon SES or Resend account. This guide is for whoever writes those
messages or builds on them. Why it is built this way is in `DECISIONS.md`, sections 37 and 39.

## Content

A message is written in blocks or in Markdown, with places for each reader's values. This is a whole
one:

```js
// From the root of the repository: npm run build:shared, then node example.mjs
import { compileContent, DEFAULT_BRAND, editionSchema, markdownToBlocks, renderTemplate } from '@inlet/shared/email';

const { blocks } = markdownToBlocks(`
# Your order is on its way

Hello {{first_name | "there"}}, we sent order {{value.order}} today.

{% if attr.plan == "pro" %}
Delivery is free, as always.
{% endif %}

[CTA: Follow it -> https://shop.example/track?order={{value.order}}&from=email]
`);

const edition = editionSchema.parse({ format: 'blocks', subject: 'Order {{value.order}}', preheader: 'It left today', blocks });
const compiled = compileContent(edition, {
  kind: 'transactional',
  language: 'en',
  brand: { ...DEFAULT_BRAND, name: 'Harbour' },
  sender: { name: 'Harbour', address: 'orders@shop.example', replyTo: null, postalAddress: null },
});
if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));

const result = renderTemplate(compiled.template, { 'value.order': 'A&7', 'attr.plan': 'pro' });
console.log(result.message.text);
```

```text
# Your order is on its way

Hello there, we sent order A&7 today.

Delivery is free, as always.

Follow it: https://shop.example/track?order=A%267&from=email

-- 
Harbour
```

`result.message.html` holds the same message laid out for mail clients, and `result.message.subject`
its subject. The value `A&7` is itself in the text, and encoded in the address: a value always lands as
the characters it is, wherever it lands.

### The three formats

| Format | What is sent | The plain-text part |
| --- | --- | --- |
| `blocks`, the default | The blocks, laid out with the brand and a footer | Derived, or written by hand in `plainText` |
| `text` | Plain text and a footer | The message itself |
| `html` | Your HTML, as you wrote it, with no layout and no footer | Derived, or written by hand in `plainText` |

Content is one object per language, `{ "en": { "format", "subject", "preheader", "blocks" | "html" |
"text", "plainText"? }, "fr": … }`. A reader of `fr-CA` gets the `fr-CA` edition, else `fr`, else the
default language's. An edition without a subject or a body is not sent.

A body holds at most 512 KiB, and a compiled message at most 1 MB.

### Blocks

Every block has one form in Markdown, and converting either way loses nothing.

| Block | Markdown |
| --- | --- |
| `heading` | `#`, `##`, `###` |
| `text` | A paragraph: `**bold**`, `*italic*`, `~~struck~~`, code between backticks, `[label](address)`. A new line is a new line |
| `image` | `![alternative text](address)` alone on its line, or `[![…](…)](address)` to make it a link |
| `button` | `[CTA: Label -> address]` alone on its line |
| `columns` | `:::columns`, the left part, `+++`, the right part, `:::` |
| `callout` | `:::callout`, blocks, `:::` |
| `list` | Lines beginning with `-` or `1.`, indented by two or three spaces for the second level |
| `quote` | Lines beginning with `>` |
| `code` | Between lines of three backticks |
| `divider` | `---` |
| `spacer` | `:::spacer 24`, from 4 to 200 pixels |
| `hero` | `:::hero`, then in this order an image, a heading, text and a button, each optional, `:::` |
| `condition` | `{% if … %}`, `{% elif … %}`, `{% else %}` and `{% endif %}`, each alone on its line |
| `html` | `:::html`, HTML of the safe subset, `:::` |

A backslash writes a sign as itself: `\*`, `\# not a heading`, `\{{not a tag}}`. Two lists of the same
kind that follow each other are kept apart by a line `<!-- -->`. An address with spaces goes between `<`
and `>`.

A line that is no block, such as a `:::callout` that nothing closes, becomes a `broken` block. It keeps
what was typed and is reported, and the content cannot be sent until it is corrected.

### Merge tags

`{{name}}` is replaced by a value, and `{{name | "fallback"}}` says what stands there when it is empty.

| Tag | Where it means something |
| --- | --- |
| `first_name`, `last_name`, `company`, `email`, `language`, `attr.key` | Everywhere: the contact |
| `value.key` | Transactional messages and flows: a value given by the request or the event |
| `sender_name`, `postal_address` | Everywhere: the sender |
| `list_name` | Marketing messages and confirmations |
| `unsubscribe_url`, `web_version_url` | Marketing messages |
| `preferences_url` | Marketing and service messages |
| `confirm_url` | Confirmations, which must hold it |

`{{web_version_url}}` opens the message as a page. The page is the same for everybody who received that edition, so it can be
passed on: tags about the reader show their fallback or nothing, a condition about the reader takes its `else`, and links that
act for one person are left out with their label. It keeps working when the message has been deleted. A click there is not counted
as a click of the message.

A tag that means nothing in a kind of message is refused rather than sent empty. Tags work in subjects,
preheaders, texts, addresses, button labels and alternative texts.

### Conditions

```text
{% if tag == "vip" and not (attr.plan in ["free", "trial"]) %}…{% elif attr.orders >= 10 %}…{% else %}…{% endif %}
```

A test compares a merge tag, `tag` (the contact's tags) or `list` (the keys of the lists it is
subscribed to) with `==`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `not contains`, `in` or `not in`. A
name alone tests that it has a value: empty text, `false` and nothing do not. `and`, `or`, `not` and
parentheses join tests, `and` before `or`.

Text is compared without regard to case, and between quotes. Numbers compare with numbers only: an
attribute holding the text `"5"` is not `5`. Dates compare with a day that exists or an RFC 3339 time,
between quotes: `attr.renews_at < "2027-01-01"`. For `tag` and `list`, `contains` means "is one of them".

Conditions stand between blocks, inside a text, and in the `html` and `text` formats, eight deep at most.

### Links

An address is `https`, `http`, `mailto` or `tel`, whole. A tag can fill a part of the path or of the
parameters, not the domain. A tag can also be the whole address, `[CTA: Reset -> {{value.reset_url}}]`.
Its value must then be an `https` address: a transactional message with any other is refused, and in
another message the link is left out and its text stays.

Links to a page can be tracked where tracking is on. A link that holds a merge tag never is, since its
destination would be personal. Neither is one marked "do not track": `[label](address){untracked}`,
`[CTA: Label -> address]{untracked}`, or `data-untracked` on an `<a>` of your HTML.

### Your own HTML

In the `html` format the document leaves as you wrote it: output of React Email or MJML works. Scripts,
event handlers, forms and embedded pages are refused with their line and column. So is a tag where no
value could be made safe: in a comment, a style, the name of an attribute, or an attribute without
quotes. So is an element whose own `<…>` never ends, such as `<a title="`, since it takes what follows
into itself. A tag inside `<!--[if mso]>` works.

A marketing message must hold `{{unsubscribe_url}}` or `{{preferences_url}}` and `{{postal_address}}`,
and a service message `{{preferences_url}}`, where every reader sees them.

The `:::html` block takes less: text, tables, images and links with inline styles, no class, no `url()`,
no negative margin, no attribute twice, and every element it opens closed, so that it cannot change the
message around it.

### Images

Add an image to the library of the email database, and write the address it gets. In the examples of this
guide, `BASE` is your deployment, `EMAIL` the ID of an email database and `KEY` a secret server key:

```bash
BASE=https://inlet.example.com  EMAIL=eml_…  KEY=isk_…

curl -s -X POST "$BASE/v1/email-databases/$EMAIL/media" -H "Authorization: Bearer $KEY" \
  -F file=@harbour.jpg -F 'alternativeText=The harbour at dawn'
# { "id": "med_…", "url": "https://inlet.example.com/m/Zk3…", "width": 1200, "height": 675, … }
```

```text
![The harbour at dawn](https://inlet.example.com/m/Zk3…)
```

**A file added to the library is public.** It is shown to whoever has its address, without signing in,
since a mail client signs in nowhere. Nobody can guess the address.

| You send, at most 10 MB, 25 megapixels and 16,383 pixels on a side | It is stored as |
| --- | --- |
| PNG, JPEG | The same, no wider than 1,200 pixels |
| WebP, which Outlook does not show | JPEG, or PNG when it is transparent |
| SVG | A PNG drawn at twice the size it declares, so that it is sharp on every screen |
| Animated GIF | The same frames at the same size |

Metadata, such as where a photo was taken, is removed. An SVG must stand by itself: one with text (its
font is not on the server: convert it to outlines), HTML, entities, or a picture that is not a PNG or JPEG
embedded in it is refused, and so is one that takes more than ten seconds to draw. SVG files are drawn one
at a time: when twenty are waiting, the next is answered `rate_limit_exceeded`. Only a GIF may be animated.

An image from another site works too, by its whole address. Reading a file of the library says where it is
used. Deleting one that messages already sent show makes it disappear from them, so that asks for its name.

### Checks

Content is checked when it is saved and before it is sent. Each check passes, warns or fails, and says
where and what to do. A failure stops a sending. A warning does not.

| Check | Fails | Warns |
| --- | --- | --- |
| `subject` | Empty | Over 90 characters, all capitals, no preheader |
| `body` | Empty, a broken block, HTML that is refused | |
| `tags` | Unknown, misplaced, a condition that does not close | |
| `unsubscribe` | Missing in the `html` format | |
| `links` | Without a scheme, or to a private machine | Plain HTTP, a public link shortener |
| `size` | Over 1 MB | Over 95 KB, which Gmail cuts |
| `images` | An address that is not whole | No alternative text, plain HTTP, more than two thirds of the message |
| `plain_text` | Empty | Written by hand, and older than the body |
| `languages` | No edition in the default language | An incomplete edition, and how many people get the default one |
| `words` | | Phrases and punctuation that spam filters distrust |

### Languages

You can write in any language. What Inlet itself says, in footers, confirmations and public pages, exists
in English, French, Spanish, German, Italian, Portuguese, Dutch, Polish, Swedish, Danish, Norwegian,
Finnish, Turkish, Japanese, Korean, Chinese, Arabic and Hindi, and is in English beside any other. Arabic,
Hebrew and other scripts are laid out from right to left.

The words are in `packages/shared/src/email/words/`, one file per language. A missing string does not
build. To withdraw a language, remove its line from `WORDS` in `words.ts`.

## Templates

A template is content saved under a key, which your backend names. Create one from a starter, publish it,
and see it as a reader will:

```bash
API="$BASE/v1/email-databases/$EMAIL"; AUTH="Authorization: Bearer $KEY"; JSON='content-type: application/json'

curl -s -X POST "$API/templates" -H "$AUTH" -H "$JSON" -d '{"starter": "receipt"}'
curl -s -X POST "$API/templates/receipt/publish" -H "$AUTH" -H "$JSON" -d '{"revision": 0}'
curl -s -X POST "$API/content/render" -H "$AUTH" -H "$JSON" \
  -d '{"templateId": "receipt", "version": 1, "values": {"order": "B-7", "total": "12.00 EUR"}}'
```

**A draft and versions.** You edit a draft, and nothing sends from it. Publishing makes a version that
never changes, and the latest published one is what is sent. Any version can be read, previewed, compared
and restored, which publishes it again as a new version.

**A revision protects your work.** Every save sends the `revision` it read. When somebody saved since, it is
refused with `stale_revision` and nothing is lost: read the template again and keep a copy of your text.
The name, the description and the key are saved with the draft and change at once: requests that use the old
key are refused from then on.
A draft with problems is saved all the same, and says where each is. It cannot be published.

**Values.** A template for transactional messages declares what a request gives it: a key, a type
(`string`, `number`, `boolean`, `instant`), whether it is required, and an example, which previews use.
`{{value.order}}` reads the value `order`. A tag that no value declares is a problem.

**The purpose** (`transactional`, `campaign`, `newsletter`, `flow`) is chosen once. It decides which tags
mean something, and only a transactional template has values and its own tracking: `clicks` and `opens`,
counted in total and off by default. One for newsletters may belong to a single one (`newsletterId`). Flows come with
Release 12; their templates can be prepared now.

**Deleting** a transactional template asks for its key. Requests that name it are refused afterwards.
Messages already sent or waiting keep their content.

In the interface: **Messages → Templates and media**. [Using Inlet](USING-INLET.md#writing-a-message) shows the editor.

### From a message already sent

A message whose request gave its own `content` can become a template, while its content is kept:

```bash
curl -s -X POST "$API/templates" -H "$AUTH" -H "$JSON" -d '{"name": "Seat changed", "fromMessageId": "msg_…"}'
```

The draft has every language the request gave. Each `{{value.…}}` becomes an expected value with the type it had, required when it has no fallback; its example is empty (`0` for a number, `false`, or a fixed time), never
what the recipient was sent. What your code wrote in the text itself is copied as it is: send what is personal in `values`, and check the draft. The template stays when the message or its contact is deleted.
`409 sending_state_conflict` when the message was sent with `storeContent: false`, or its content was removed since. A message sent with a template is refused: the answer names the template.

`"fromSendingId": "cmp_…"` copies what is written in a [campaign](#campaigns), and `templateId` begins a campaign with a template: a copy each time, which later changes leave as it is.

### Starters

`product-launch`, `founder-note`, `targeted-offer`, `win-back`, `weekly-digest`, `receipt`,
`security-alert`, `welcome` and `bug-fixed`. They are written in English, French, German and Spanish, and
created in the default language of the email database; in another language you get the English text to
translate. Replace their facts and their `example.com` addresses.

### Previews

`POST …/content/render` takes `content`, or `templateId` with an optional `version`, and answers the
subject, the preheader, the HTML and the plain text of one message, made by the code that sends. Fill it
with a contact (`contactId`), with fields you type (`contact`), or with neither: a sample contact named Ada
Lovelace. `emptyValues` lists the tags that stay empty for that reader.

A look can be tried before it is saved: `brand` takes what `POST …/brands` takes, in place of `brandId`, and stores nothing. With
`"kind": "confirmation"`, or `"marketing"` for a welcome message, `listId` shows the message with the name and the sender of that list.

The links that act for a reader, to unsubscribe, to confirm, to change preferences, lead nowhere in a
preview, so that nobody can answer in someone's place.

## Brands

A brand is the look of your messages. A name is enough to begin:

```bash
curl -s -X POST "$API/brands" -H "$AUTH" -H "$JSON" -d '{
  "name": "Harbour",
  "logoMediaId": "med_…",
  "light": {"accent": "#0F766E", "background": "#F4F4F5", "surface": "#FFFFFF", "text": "#18181B"},
  "footerText": {"en": "Made by the sea in Brest."},
  "links": [{"kind": "website", "url": "https://harbour.example"}]
}'
```

It also holds an icon for public pages, the colours of dark screens (`dark`), `typeface` (`sans`, `serif`,
`mono`), `headerAlign` (`start`, `center`), `cornerRadius` (`sharp`, `soft`, `round`) and `sentWithInlet`,
off by default. A colour that could not be read on what is behind it is replaced by black or white where it
colours text. The footer text and the links stand under marketing and service messages, not under receipts.

Preview one with `brandId` in `/content/render`. A message takes the brand of its sender.

**Changing a brand changes nothing you published.** Drafts and previews show the new look at once. A
template that was published says `updateAvailable`; restore its published version to send with the new look,
or publish your draft. The same goes for a change of the sender.

## Contacts

Everything from here to "Exporting" is also on screen, under **People** in the email database:
[USING-INLET.md](USING-INLET.md#email-databases) walks through it. This part is for code.

One person is one contact, at one address. A backend creates it, or updates it, with one request:

```bash
curl -s -X POST "$API/contacts" -H "$AUTH" -H "$JSON" -d '{
  "address": "ada@example.com",
  "userId": "user_1842",
  "firstName": "Ada",
  "language": "fr",
  "attributes": {"plan": "pro", "seats": 5, "renews_at": "2027-03-01T00:00:00Z"},
  "tags": {"add": ["beta"]},
  "subscriptions": [{"list": "product-updates"}]
}'
```

The answer holds the contact, `outcome` (`created`, `updated` or `unchanged`) and, for each list named, the
state it is in now: here `pending`, since the list "Product updates" asks the person to confirm. The same
request can be sent again: what is already so stays so.

- **A field you leave out does not change.** `null` clears it. Attributes merge key by key, and `null`
  removes one. `tags` takes `add` and `remove`, or `set` to replace them all.
- **`userId` is your own ID of the person**, the one you give the SDK. It ties the contact to their crash
  reports, their submissions and their usage profile, and one contact at most holds it.
- **Subscriptions, and the choice about tracking, change only when you name them.**
- **An address goes in a body, never in a URL**, so that no proxy writes it to a log. That is why searching is
  `POST /contacts/search` and finding one person `POST /contacts/find`.

`POST /contacts/batch` takes up to 1,000 of these in `{"contacts": [...]}`. Each succeeds or fails alone, and
the answer says which. A batch sends no message to anybody.

An attribute is a text of 500 characters at most, a number, `true` or `false`, or a date with its time. A
contact holds 100 of them and 50 tags; a database, 500 different attribute names.

### What people did

Your backend can report what a person did. It shows on their timeline, and [segments](#segments) and [goals](#goals-and-people-kept-back) read it:

```bash
curl -s -X POST "$API/events" -H "$AUTH" -H "$JSON" -d '{
  "contact": {"userId": "user_1842"}, "name": "project_created",
  "params": {"plan": "pro", "seats": 5}, "eventId": "project-9921", "occurredAt": "2027-03-01T09:12:00Z"}'
# 202 {"eventId": "project-9921", "repeated": false}
```

- **Give an `eventId`**, and the request can be sent again when its answer is lost: `repeated` is then true, and the first one stands, even when the second says something else.
- **The time is yours.** `occurredAt` is when it happened, now when you leave it out. A time to come, or older than events are kept, is refused.
- **Somebody who is no contact** is `404 contact_not_found`. With `createContact: true` and an `address`, the contact is created, on no list: it receives nothing for it.
  An old request sent again brings back a contact you deleted or erased since: its events went with it, and so did the `eventId` that would have told. Do not repeat requests about somebody you were asked to forget.
- **A name** has small letters, digits and `_`. An email database holds 500, so put what varies in `params`, 25 at most. `GET …/event-names` lists them, with their parameters and their last use.
- As many a minute as messages, counted apart. Events are kept 13 months, and go with their contact.

### When a person changes address

The user ID says it is the same person. Sending their user ID with another address is refused with
`address_change_required`, because it is as often a mistake as a change. Say which:

```json
{ "userId": "user_1842", "address": "ada@new.example", "changeAddress": true }
```

What the person had left or complained about follows them to the new address, so changing it is no way
round an unsubscribe. Lists that ask for a confirmation wait for the new address to confirm. If another
contact has that address, the answer is `contact_conflict` with both IDs: contacts are not merged. Decide
which to keep, or give one the user ID with `moveUserId: true`.

## Lists and consent

A list is something a person agrees to receive. Every marketing message is sent under one list, and
unsubscribing leaves that list.

| Setting | What it does |
| --- | --- |
| `key` | What your code and your conditions call the list. It cannot change |
| `name`, `description`, `translations` | What people read in the preference centre, in each language you write |
| `public` | Anyone can join it in the preference centre. Otherwise only you add people, and they can leave |
| `doubleOptIn` | On unless you turn it off. The person confirms by a message, which proves that the address is theirs |
| `alsoSubscribeTo` | Other lists that new subscribers of this one join at the same time |
| `senderId` | Who its messages come from |
| `welcomeOn` | Whether whoever joins receives [its welcome message](#the-welcome-message) |

A contact on a list is in one of three states: `pending` until they confirm, `subscribed`, or `unsubscribed`.
To change one contact:

```bash
curl -s -X POST "$API/lists/lst_…/subscriptions" -H "$AUTH" -H "$JSON" \
  -d '{"address": "ada@example.com", "state": "subscribed", "consent": "Ticked at checkout, address confirmed by link"}'
```

`consent` says where the person already agreed and confirmed. It is kept as the proof, and no confirmation
is sent. Without it, a list with double opt-in answers `pending`, and Inlet sends the person a message that asks
them to confirm ([below](#asking-people-to-confirm)).

**Only the person undoes their own unsubscribe.** A request, a batch or a key that tries is answered
`contact_unsubscribed`, even after the contact was deleted and created again. `askAgain: true` asks them.

| `state` | Use it when | Can you put them back? |
| --- | --- | --- |
| `unsubscribed` | The person asked you to stop | No, only they can |
| `removed` | You added them by mistake | Yes |

Every change is recorded with when, how and by whom, in `consent` when you read the contact. That is what to
show if somebody asks why they received a message.

### Asking people to confirm

Subscribe one person to a list with double opt-in, and they receive a message with a button. It opens a page,
and pressing Confirm there subscribes them. Opening the link does nothing by itself, since mail scanners open
every link.

- **The link works once, for seven days** from when the message left. An expired page offers to send another.
- **An address is asked at most once an hour and three times a day**, whoever asks and for whatever list, even if the
  contact was deleted and made again. Beyond that, the answer is the same and nothing is sent. Somebody who joins several lists at once gets one message, for
  the first; the page that follows leads them to their preferences, where they accept the others.
- **`askAgain` asks a person who left to come back**, once in 30 days for each list.
- **Nobody confirmed after 30 days?** The subscription is removed. So is the contact, when a subscribe form created
  it and it holds nothing else.
- **It leaves as a transactional message**, from the default address of that stream, with the From name, the reply-to
  address and the brand of the list's sender.

Inlet writes this message in 18 languages. To write your own, save a draft and publish it:

```bash
curl -s "$API/lists/lst_…/confirmation?body=markdown" -H "$AUTH"        # what is sent now, and its revision
curl -s -X PUT "$API/lists/lst_…/confirmation" -H "$AUTH" -H "$JSON" -d '{"revision": 0, "content": {
  "en": {"subject": "One more step for {{list_name}}", "markdown": "Hello {{first_name | \"there\"}}\n\n[CTA: Yes, subscribe me -> {{confirm_url}}]"}}}'
curl -s -X POST "$API/lists/lst_…/confirmation/publish" -H "$AUTH" -H "$JSON" -d '{"revision": 1}'
```

It must hold `{{confirm_url}}`. What you leave out of `content` is removed, and `"content": null` goes back to
Inlet's words. A key may write the draft; it publishes only where key sending is on, since the message reaches
everybody who joins.

**Asking many people at once** is a sending to many, so it states its number. In `/contacts/batch`, in a bulk
`subscribe` and at the start of an import, `sendConfirmations: true` takes the place of `consent`. The first
request is refused with `recipient_count_mismatch` and the number of people who would receive a message (a bulk
action answers it as `recipients`). Repeat it as `confirmRecipientCount`. Those already subscribed, who left, who are
suppressed or who were asked in the last hour are not in the number. A key needs key sending for it.

### The welcome message

A list, that of a newsletter included, can welcome whoever joins it. It is off until you switch it on:

```bash
curl -s "$API/lists/lst_…/welcome?body=markdown" -H "$AUTH"             # what it says, whether it is `on`, and its checks
curl -s -X PATCH "$API/lists/lst_…" -H "$AUTH" -H "$JSON" -d '{"welcomeOn": true}'
```

It says what Inlet wrote, in 18 languages, until you save a draft and publish it, as you do for the confirmation: `PUT …/welcome`, then
`POST …/welcome/publish`. A key may write the draft. It publishes it, or switches it on, only while key sending is on.

- **Once for each person and list, for good.** Somebody who leaves and comes back does not get it again, nor does somebody who confirms a new address. A contact you delete
  and create again is another person.
- **When they are subscribed**: at once on a list that asks for nothing, and otherwise once they have confirmed. Each list sends its own, those of `alsoSubscribeTo` included.
- **It is a marketing message.** It needs a sender with a postal address, can be left in one press, waits for the morning when quiet hours are on, and does not count toward the frequency cap.
- **A batch, a bulk action and an import send none**, unless you ask with `sendWelcome: true` and the number of people in `confirmRecipientCount`, which the refusal gives. Those you ask to confirm
  are welcomed once they have.
- If it cannot be made any more, because its sender lost its postal address for example, people join all the same and receive none: its page says what is wrong.

### What a key may cause

With key sending off, a key writes to nobody by the hundred. It can still sign up your customers one at a time, and what follows by itself is counted: at most **100 people an hour and 500 a
day**, over all the keys of the email database, receive a welcome message, or a question whether they want to come back (`askAgain`), because of its calls. An Admin can raise both (`keyLimits`).
What a person does is never counted: a signed-in user who adds a contact, or a customer who confirms. So with double opt-in, 150 customers in an hour all get their confirmation and then their welcome.

Beyond that the messages wait. The call succeeds, with `automaticMessagesHeld` in its answer, and your team is told once.

```bash
curl -s "$API/held" -H "$AUTH"                                          # {"messages": […], "people": 12, "recipients": 11, …}
curl -s -X POST "$API/held/release" -H "Cookie: $SESSION" -H "$JSON" -d '{"all": true, "confirmRecipientCount": 11}'
curl -s -X POST "$API/held/drop" -H "Cookie: $SESSION" -H "$JSON" -d '{"messageIds": ["msg_…"], "confirmRecipientCount": 1}'
```

On screen: Settings, Keys and agents, which also names the issues and campaigns held since key sending was turned off. The question before the switch says what it will hold, or what it does not let go.

Only a signed-in Creator or Admin releases or drops them, with the exact number: `recipients` to release, `people` to drop. Whoever left the list meanwhile receives nothing,
nor does somebody asked to come back who has come back since. **They wait until one of you decides**, however long that takes: a confirmation that waited leaves with a link that is good for seven days. A welcome that
was dropped is not made again. Somebody whose question was dropped can be asked again. A question that waits stops nobody from asking for themselves: when they use a form, theirs leaves and the other is canceled.

**Turning key sending off** also holds, at once, every issue and campaign that a key scheduled, released or resumed and that has messages left, those already released included, and the welcome messages a key
asked for that have not left. A person confirms each campaign, with the number: one whose time has not come goes back to waiting for it. What a person updated, moved, confirmed, resumed or released is theirs, and goes on. A key that
gave a person's campaign another plan, an end to its pause, or sent its failed messages again, made it leave, so it is held as well; one that only paused it did not. A person who does one of these three to a key's campaign
does not take it over: its rest is held.

**One that was paused is held too, and its pause does not come back.** Once a person confirms it, it leaves at once, also when you had paused it for a wrong text. Its page and the question before the act say so, and `held.details.paused` has
it: `by` (`person` or `guard`), `until`, when it would have gone on by itself, and `figures`, what the [guard](#the-guard-on-a-campaign) found. After a pause of the guard you can also stop it and write to the others, without those it named. One held before Inlet kept this has no `paused`,
which says nothing either way. To keep it waiting, do not confirm it.

## What your readers can do

Every marketing message ends with two links, and service messages with the second. Both open pages that Inlet
serves, in the reader's language and with your brand. They need no account, no cookie and no JavaScript.

| Page | What the reader does there |
| --- | --- |
| **Unsubscribe** | Leaves the list of that message with one press, says why if they want to, and undoes it. Mail apps show an Unsubscribe button of their own, which leaves without opening a page |
| **Preferences** | Joins or leaves each public list, leaves a private one, leaves everything, pauses for 30 or 90 days, changes their first name and language, and allows or refuses individual tracking |

Write the names and descriptions of your lists for this page: `description` and `translations` are what people read.
The brand is that of the list's sender, as it is now, and not as it was when the message left.

**These links never expire.** They work after you delete the message, the contact or the list, and after the person
has changed address. A link sent to an address the contact no longer has can still leave, and shows nothing about
them. Only deleting the email database stops them.

**Whoever holds the link acts for the reader**, as with every newsletter: a person who forwards your message forwards
theirs. In a test message the pages open and change nothing.

An unsubscribe counts for the message whose link was used, once, with its reason. Undone at once, it is not counted.
Leaving is never refused, and leaving again writes nothing more. The links of one message take back an unsubscribe, join a list or agree to tracking ten times an hour together; after that the page says how many minutes to wait.

## Counting opens and clicks

Two settings of the email database, one for clicks and one for opens, each `off`, `total` or `individual`. A signed-in
Admin changes them. Clicks start at `total` and opens at `off`.

| Setting | What a message holds | What you know |
| --- | --- | --- |
| `off` | Your own links | Nothing |
| `total` | The same tracked links for every reader of an edition | How many clicks, on which link. Not who |
| `individual` | Links of their own for contacts who agreed, the shared ones for everybody else | Also who clicked, among those who agreed |

- **Nobody is tracked one by one without having agreed.** The question is on the preferences page, or you state where they
  agreed with `tracking` on the contact. When a person withdraws, their opens and clicks are deleted at once, and
  links they already have count in total. The totals stay.
- **Receipts are not counted**, unless their template asks for it with `tracking`, and then in total.
- **Some links are never tracked**: those that hold a merge tag, those marked `{untracked}`, `mailto:` and `tel:`, and Inlet's
  own.
- **Machines are counted apart**: mail scanners, previews, and the proxies of Apple Mail and Gmail, which load images
  whether or not anybody reads. For a person tracked individually, a click within ten seconds of delivery and a burst over
  more than half of the links count as a machine's too. So a reader who is that quick does not show as having clicked: scanners
  follow links in the first seconds, and few people do.

A tracked link leads to `/e/l/…` on your deployment, which redirects to the address you wrote and to no other. It works for
as long as the email database exists, and **not while Inlet is down**. If you cannot accept that, choose `off`. Inlet keeps no
network address and no browser name of whoever clicks.

## Addresses you must not write to

A suppression stops mail to an address, whatever the list and whether or not it is a contact. When there are
several reasons, the strongest applies.

| Reason | How it comes | Marketing | Service | Transactional | Critical |
| --- | --- | --- | --- | --- | --- |
| `hard_bounce` | The address does not exist, or refused for good | Stopped | Stopped | Stopped | Stopped |
| `complaint` | The person reported a message as spam | Stopped | Stopped | Stopped | Sent |
| `manual` | Your team decided | Stopped | Stopped | Stopped | Sent |
| `unsubscribed_all` | The person left everything | Stopped | Stopped | Sent | Sent |

```bash
curl -s -X POST "$API/suppressions" -H "$AUTH" -H "$JSON" -d '{"address": "ada@example.com", "note": "Asked by phone"}'
curl -s -X POST "$API/suppressions/search" -H "$AUTH" -H "$JSON" -d '{"reason": "complaint"}'
curl -s -X POST "$API/suppressions/remove" -H "$AUTH" -H "$JSON" -d '{"address": "ada@example.com", "reason": "manual"}'
```

An Admin lifts a suppression, one reason at a time. Lifting `hard_bounce` or `complaint` needs the address
again in `confirm`: writing to an address that refused, or to a person who complained, harms the delivery of
all your other mail. Nobody lifts `unsubscribed_all` but the person.

**Your mail provider has a list of its own**, and refuses the addresses on it whatever Inlet says. Inlet reads it when a connection is added and then
each day, and takes in its hard bounces and complaints with the source `provider`. `POST …/connections/{id}/import-suppressions` reads all of it again.

- The list is of the whole account, so it may name people other applications wrote to. An address that is no contact, and to which this
  email database never wrote, is kept as a keyed hash only: it is refused, and shown nowhere. A search answers how many there are in `byHashOnly`.
- What you lift here does not come back with the next reading, unless the provider entered it again since. To remove it there too, add
  `"atProvider": true` to the lift. It then counts for every application of the account. When the provider refuses, nothing is lifted.
- For an address known by its hash alone, `atProvider` has to be `true` or `false`: lifted here only, the provider would still refuse it.

**Deleting a contact does not delete these.** Inlet remembers what an address left and why it is suppressed,
so that creating it again cannot subscribe it. To forget a person entirely, [erase them](#forgetting-a-person).

## Segments

A segment is a saved question about contacts, answered when it is used. This one is "Pro customers on the beta
list who have not clicked in 90 days":

```bash
curl -s -X POST "$API/segments/preview" -H "$AUTH" -H "$JSON" -d '{
  "definition": {
    "match": "all",
    "groups": [{
      "match": "all",
      "rules": [
        {"field": "attribute", "key": "plan", "operator": "equals", "value": "pro"},
        {"field": "list", "list": "beta", "operator": "equals", "value": "subscribed"},
        {"field": "engagement", "operator": "not_clicked", "days": 90}
      ]
    }]
  }
}'
# {"total": 214, "contacts": [the 25 newest], "tracking": {"contacts": 9800, "acceptTracking": 2140, "rules": [{"path": "groups.0.rules.2", "contacts": 1904}]}}
```

`POST /segments` with a `name` and the same `definition` saves it. Its ID then goes in the `segment` filter of a
contact search, a bulk change or an export. A segment has 1 to 5 groups of 1 to 10 rules; `match` says whether
`all` or `any` of them must hold.

| `field` | Operators |
| --- | --- |
| `address`, `addressDomain`, `firstName`, `lastName`, `company`, `language`, `timezone` | `equals`, `not_equals`, `one_of`, `contains`, `not_contains`, `starts_with`, `ends_with`, `exists`, `not_exists` |
| `attribute`, with its `key` | The same; `greater`, `greater_or_equal`, `less`, `less_or_equal` with a number; `before`, `after`, `within_last`, `more_than_ago` with a time |
| `tag` | `equals` (carries it), `not_equals`, `one_of`, `exists`, `not_exists` |
| `list`, with the `list` | `equals`, `not_equals`, `one_of` with `pending`, `subscribed`, `unsubscribed`; `exists`, `not_exists` |
| `subscribedAt`, with the `list`; `createdAt` | `before`, `after`, `within_last`, `more_than_ago` |
| `source` | `equals`, `not_equals`, `one_of` with `user`, `key`, `import`, `bulk`, `public_page` |
| `trackingChoice` | `equals`, `not_equals`, `one_of` with `unknown`, `granted`, `refused` |
| `userId` | `exists`, `not_exists` |
| `engagement` | `received`, `not_received`, with `days` or ever; `clicked`, `not_clicked`, `opened`, `not_opened`, `reached_goal`, with `days`. `list` and `sending` narrow it |
| `event`, with its `name` and `days` | `performed`, `not_performed`; `times`, at least so many, 1 when left out |

`one_of` takes an array in `value`. `before` and `after` take a time, `2026-12-24T09:00:00Z`, or a day.
`within_last` and `more_than_ago` take `days` in place of `value`.

- **What is missing matches nothing**, except `not_equals`, `not_contains` and `not_exists`. "Company is not
  Acme" therefore includes those without a company.
- **Text ignores case; a number compares with a number only.** `"3"` and `3` are two values. `fr` does not equal
  `fr-CA`: use `starts_with`.
- **A mistake is refused, never read as "everyone".** `segment_invalid` gives the place of each one,
  `groups.0.rules.2.key`. An attribute no contact ever had, an event never reported, or a list that does not exist, is a mistake. So is
  "does not contain" with what the field can never hold, such as `@acme.com` in a domain, and "is not `"3"`" for an
  attribute that has only ever held numbers.
- **Spaces around a name are ignored**, as when a contact is saved. An attribute is compared as it is.
- **A scheduled campaign follows its segment** until its time. `usedBy` names those a change would reach; a key makes that change only with key sending on, and is answered `key_sending_disabled` otherwise.
- **A segment whose list is deleted stops working** until you correct it. `problems` in `GET /segments` says so.

**Opens and clicks are known of few people**: those who accepted individual tracking. `not_clicked` holds only for
somebody who received a message that could tell, so the others match neither `clicked` nor `not_clicked`, and
`tracking.rules` counts whom a rule can judge. Ask for no more days than messages are kept (13 months by
default). `received` needs nobody's agreement and has no limit in time.

## Changing many contacts at once

First ask how many, then say that number again:

```bash
curl -s -X POST "$API/contacts/bulk" -H "$AUTH" -H "$JSON" \
  -d '{"filter": {"tag": "beta"}, "action": {"do": "add_tags", "tags": ["veteran"]}}'
# {"contacts": 1203, "started": false, …}        nothing has changed yet

curl -s -X POST "$API/contacts/bulk" -H "$AUTH" -H "$JSON" \
  -d '{"filter": {"tag": "beta"}, "action": {"do": "add_tags", "tags": ["veteran"]}, "confirmContactCount": 1203}'
# {"contacts": 1203, "started": true, "changed": 500, "unchanged": 0, "refused": 0, "nextCursor": "eyJ…"}
```

Up to 500 contacts change by request. Send the same body again with `cursor` until `nextCursor` is null. Stop
half-way and the rest is untouched: the activity shows how far it went, and the cursor goes on from there. When an
answer was lost, send the same cursor again.

The number holds for the whole run: contacts created since are left alone, and never more are changed than you
confirmed. The cursor works for the user or the key that confirmed. If the segment or the list is changed meanwhile, it is
refused: ask for the number again.

| `action.do` | With | What it does |
| --- | --- | --- |
| `add_tags`, `remove_tags` | `tags` | |
| `subscribe` | `list`, `consent` | `consent` says where these people agreed, and is kept on each. With `sendConfirmations` in its place, [each is asked](#asking-people-to-confirm). `sendWelcome` [welcomes](#the-welcome-message) those it subscribes |
| `unsubscribe` | `list` | Records that they asked to leave: only they can come back |
| `take_off` | `list` | Corrects a mistake of yours: you can put them back |
| `delete` | | For an Admin. What each one left is remembered |

`contactIds`, up to 1,000, takes the place of `filter` for a selection. A person who left the list or is suppressed
is counted in `refused` and stays as they are.

## Importing contacts

A CSV file, in two steps. The upload writes nothing, and says what it understood:

```bash
curl -s -X POST "$API/imports" -H "$AUTH" -F file=@people.csv
# {"id": "imp_…", "state": "uploaded", "records": 4813, "separator": ";",
#  "preview": {"rows": [the first ones],
#              "columns": [{"column": 0, "name": "E-mail", "samples": ["ada@example.com", …], "proposed": {"column": 0, "to": "address"}},
#                          {"column": 1, "name": "Seats", "samples": ["5"], "proposed": null}]}}

curl -s -X POST "$API/imports/imp_…/start" -H "$AUTH" -H "$JSON" -d '{
  "columns": [{"column": 0, "to": "address"}, {"column": 1, "to": "attribute", "key": "seats", "type": "number"}],
  "list": "product-updates",
  "consent": "Sign-up form of shop.example, 2024 to 2026",
  "tags": ["import-december"]
}'
curl -s "$API/imports/imp_…" -H "$AUTH"            # how far it is, and its figures
curl -s "$API/imports/imp_…/problems" -H "$AUTH"   # the line and the reason of each refusal
```

The file is in UTF-8, 50 MB and a million lines at most, with commas, semicolons or tabs; Excel calls it "CSV UTF-8". Another encoding is
refused, since its accents cannot be guessed. The import runs in the background, a few hundred contacts a second, and a
restart of the server neither loses a line nor counts one twice.

| `to` | What the column holds |
| --- | --- |
| `address`, `userId`, `firstName`, `lastName`, `company`, `language`, `timezone` | That field |
| `attribute`, with `key` and `type` | `text`, `number`, `boolean`, `instant` (a time or a day), or `typed`, as an export writes it |
| `tags` | Several, separated by commas or semicolons. They are added |
| `status` | What another tool calls their state on `list`: see below |
| `list`, with `list` | Their state on that list: `subscribed`, `unsubscribed` or `pending`. Several lists take a column each |
| `listSince`, `listConsent`, with `list` | Since when, and where they agreed |
| `tracking`, `trackingConsent` | `granted` or `refused`, and where they answered. The import states a `trackingConsent` for all |
| `suppressions`, `marketingPausedUntil`, `createdAt` | As an export writes them |

- **`consent`, or `sendConfirmations`, is needed as soon as somebody may be subscribed.** It is kept as the proof on each of them, so say
  where they agreed, not "import".
- **Nobody who left comes back.** They are written, not subscribed, and counted in `leftAlone`; so are suppressed
  addresses, and people who refused individual tracking.
- **An empty cell changes nothing**, an address is never changed, and no message is sent unless you ask
  people to confirm with `sendConfirmations`.
- **A name too long, a tag, a language or an attribute that cannot be read is left out**, the contact is written, and
  `problems` says so with `refused: false`.
- **Say who is on a list once**: with `list` for the whole file, or with a column of the file. Both for one list are refused.

**Bring the opt-outs with the contacts.** Map the column in which your former tool keeps the state of each person to
`status`. The usual words are known: `active`, `unsubscribed`, `cleaned`, `bounced`, `complained`, `pending`. For others, say
what they mean: `"statuses": {"archived": "ignore", "parti": "unsubscribed"}`. The meanings are `subscribed`,
`unsubscribed`, `pending`, the four reasons of a suppression, and `ignore`. A line whose status has no meaning is refused,
and so is the start of an import when none of the first ones has. Look at `proposed` before you start: a column it calls
`null`, such as "Left on", is not read, and everybody in the file would be subscribed.
Without a `list`, `unsubscribed` leaves everything.

A file of addresses that must not be written to is imported with `POST /imports?kind=suppressions`. Its columns are `address`,
`status` (the reason; `manual` for all without it), `note`, `createdAt` and `leftList`, the key of the list a person left.
An entry older than the day an Admin lifted it is not added again.

The file and the refusals are deleted seven days after the import. Its figures stay.

## Exporting

```bash
curl -s "$API/export/contacts?format=csv" -H "$AUTH" -o contacts.csv
curl -s "$API/export/suppressions?format=csv" -H "$AUTH" -o suppressions.csv
curl -s "$API/export/messages?sending=tpl_…&format=json" -H "$AUTH" -o receipts.json     # or sending=inline
curl -s "$API/export/templates?format=json" -H "$AUTH" -o templates.json
curl -s "$API/export/people?sending=cmp_…" -H "$AUTH" -o people.csv                       # an issue or a campaign: everybody it was for
curl -s "$API/export/issues?newsletter=nwl_…&format=json" -H "$AUTH" -o issues.json
curl -s "$API/contacts/ctc_…/export" -H "$AUTH" -o ada.json
```

- **Contacts** come with their tags, attributes, lists, choice about tracking and suppressions, and the consent behind
  each: every record in JSON, the one that counts in CSV. `list`, `tag`, `segment` and the other filters of the search apply; one that
  is misspelt is refused, since the file would hold everybody.
- **Suppressions** hold everybody who must not be written to, and who left which list. Take this file to any tool that
  writes to these people next. An address deleted since is remembered by a keyed hash only, which no file can turn back
  into an address; `withoutAddress` in the JSON counts them.
- **Messages** are those of one sending: the ID of a template, or of a list for its confirmations. Never their content.
- **One contact** is a single JSON document with all that is held of a person, for when they ask.
- **A report** is `…/export/report?kind=transactional&sending=tpl_…`: a line for the whole, then one for each day, language, recipient
  domain, label and link.

**Moving to another database, or bringing back a file you kept.** Create the lists with the same keys, import
`contacts.csv`, then `suppressions.csv` with `kind=suppressions`. The columns are recognised, so starting takes only the two
statements: `{"consent": "…", "trackingConsent": "…"}`. Everything above comes back as it was, types of attributes, dates and
several lists included. What belongs to the old database does not: `contact.id`, `contact.source` and
`contact.lastMessageAt` are for reading, and each proof is kept as text under your `consent`. Imported where it came from,
the file changes nothing.

In the CSV, what a spreadsheet would run as a formula begins with an apostrophe, `'=1+1`; the import takes it
away. It is there inside a cell too, after a semicolon or a line break, `Acme;'=1+1`: where the separator is a semicolon, as in
most of Europe, Excel cuts the line there. The JSON has every value as it is. An attribute that is a text but looks like a number is written
between quotes, `"3"`, and one that is a number is not.

## Sending one message

A receipt, a reset link, a security alert: one message to one person, because of something they did. Your
backend sends it with one request. With the `receipt` template published above:

```bash
curl -s -X POST "$API/messages" -H "$AUTH" -H "$JSON" -H "Idempotency-Key: receipt-A-1042" -d '{
  "to": "delivered@test.inlet",
  "template": "receipt",
  "values": {
    "order": "A-1042", "item": "Team plan", "total": "45.00 EUR",
    "paid_on": "December 24, 2026", "receipt_url": "https://shop.example/receipts/A-1042"
  },
  "labels": ["receipt"]
}'
# { "id": "msg_…", "state": "queued", "scheduledAt": null, "unusedValues": [] }

curl -s "$API/messages/msg_…" -H "$AUTH"
# { "state": "delivered", "events": [{ "type": "accepted", … }, { "type": "delivered", … }], … }
```

This works on a new email database, before you connect a provider: see "The test connection" below.

The answer is `202` when the message is in the queue. It does not wait for the mail provider. Everything that
can be wrong with the request is refused at once: a value that is missing or of another type, an unknown
template, content that cannot be rendered. Nothing is replaced by a default. A value the content does not read is
taken, so that one object can serve several templates, and `unusedValues` names it in case its key is misspelt.

| Field | What it does |
| --- | --- |
| `to`, `name` | One address, which need not be a contact, and the name beside it |
| `template` or `content` | The key of a published transactional template, or the content of this message alone |
| `version` | With `template`: the number of one of its versions, in place of the published one |
| `values` | What `{{value.key}}` reads. When the address is a contact, its own fields are there too, and a value with the name of a field or an attribute stands in for it |
| `language` | Left out: the contact's, else the default |
| `senderId`, `replyTo` | Left out: the default sender of transactional messages |
| `sendAt` | A time at most 30 days ahead |
| `attachments` | Ten at most, 10 MB in all: `{"filename", "contentType", "content"}` with the bytes in base64, or `{"mediaId"}`. Programs and scripts are refused |
| `labels` | Ten at most, to find and count messages by |
| `critical` | For a message the person needs whatever they asked before. See below |
| `storeContent` | `false` for a message that holds a secret, such as a sign-in link |

**Send an `Idempotency-Key`, always.** When a request times out you cannot know whether it arrived. Repeated
with the same key within 24 hours, it answers the first answer and sends nothing more. The same key with
another body is refused with `idempotency_key_reused`. Make the key from what the message is about, such as the
order, and not from the attempt.

**`storeContent: false`** deletes the content, the values and the attachments as soon as the message was
accepted, failed or was canceled, and after 24 hours in any case. The log says that it was not kept, and the
message cannot be sent again.

**`critical: true`** is for a security alert. It reaches an address that complained or that your team
suppressed, though never one that does not exist. If the provider gives no answer, it may be sent twice,
because a missing alert is worse than a second one. Sending marketing as critical, or as transactional, breaks
the law in many countries.

### When nothing leaves

| You get | Because |
| --- | --- |
| `409 recipient_suppressed` | The address must not be written to. `details` has the reason, and the log has the refusal |
| `409 connection_not_ready` | The connection does not work, or was paused with no known end. During an outage or once a daily quota is used up, messages are taken and wait |
| `202`, and the message stays `queued` with `waitingFor: {"reason": "domain"}` | The provider does not take mail from the domain of the sender, which is not verified there. `diagnostic` has its words. Nothing is lost: one message tries again each hour, and all leave once it is taken |
| `429 rate_limit_exceeded` | Too many messages a minute or an hour, or the key has reached its number of different addresses today. The message names which, and `Retry-After` says how long to wait |

A key writes to at most 10,000 different addresses a day, and to 2,000 further ones with critical messages. An
Admin raises that in the settings, and the team is told before it is reached. It is there because a key that
loops over this route is the one way to write to many people that Inlet cannot recognise.

### The message log

Every message is in one log, whatever sent it. In the interface: **Messages → Log**, and **Messages → Transactional → Code samples** has the
requests of this page with your own IDs in them.

```bash
curl -s -X POST "$API/messages/search" -H "$AUTH" -H "$JSON" -d '{"address": "ada@example.com"}'
curl -s "$API/messages/msg_…/content" -H "$AUTH"
curl -s -X POST "$API/messages/msg_…/cancel" -H "$AUTH"
curl -s -X POST "$API/messages/msg_…/resend" -H "$AUTH"
curl -s -X POST "$API/messages/msg_…/resend" -H "$AUTH" -H "$JSON" -d '{"mayReceiveTwice": true}'   # one that is unknown
```

| State | What it means |
| --- | --- |
| `queued` | It waits. `waitingFor` says for what: its time, a retry, the connection, its domain, the quota, its turn, its [campaign](#campaigns), which is paused or held, its wave, the winner of the test of its campaign, or the release after a [restore](#after-a-backup-is-restored) |
| `sending` | It is being handed to the provider |
| `accepted` | The provider has it |
| `delivered` | The recipient's server took it |
| `bounced` | The recipient's server refused it, for good (`hard`) or for now (`soft`) |
| `failed` | The provider refused it, or every retry failed. `diagnostic` has its words |
| `unknown` | It may have left: the provider gave no answer, or a backup brought the message back. An event settles it when one comes. Sending it again needs `mayReceiveTwice` |
| `skipped` | It was not sent, and `reason` says why |
| `canceled` | It was withdrawn before it left |

The content is shown as it was sent, except that the links which act for the recipient lead nowhere, so that
nobody can unsubscribe or confirm in their place. It is deleted after the [retention](#how-long-things-are-kept) you chose, and its record
stays.

### Tests

`POST …/tests` sends a message to yourself before others get it: up to five addresses, `[Test]` before the
subject, links that work and change nothing, no place in any report. It takes a `template`, whose draft is
sent, or `content`. A signed-in person can send one to anybody, a key only to members of the project, 50 a day
in all.

`POST …/preflight` with a `content` and its `kind` says whether it could leave: the connection, the public
address of the deployment, the domain, the sender, then every check of the content.

## Newsletters

On screen: Messages, Newsletters. `?tab=messages&panel=newsletters&open=nwl_…` opens one with its issues, and `open=iss_…` an issue. The calendar is there too.

A newsletter is a list people join, and the issues you send to it. Creating one creates its list, public and with double opt-in, and gives it an address, `/n/{slug}`.

```bash
curl -s -X POST "$API/newsletters" -H "$AUTH" -H "$JSON" -d '{"name": "Harbour Notes", "timezone": "Europe/Paris", "defaultLanguage": "fr", "languages": ["en"]}'
curl -s -X POST "$API/newsletters/nwl_…/issues" -H "$AUTH" -H "$JSON" -d '{
  "name": "Les marées d’hiver", "content": {"fr": {"subject": "Les marées d’hiver", "preheader": "", "markdown": "Bonjour {{first_name | \"\"}}"}}}'
curl -s -X POST "$API/sendings/iss_…/preflight" -H "$AUTH" -H "$JSON" -d '{}'                          # recipients: 812
curl -s -X PUT "$API/sendings/iss_…/schedule" -H "$AUTH" -H "$JSON" -d '{"local": "2027-03-28T09:00", "confirmRecipientCount": 812}'
```

**An issue is sent as a [campaign](#campaigns) is**, with the same states, checks, waves, guard, tests and goals. What differs:

- **It takes its list, its sender, its brand and its timezone from its newsletter.** Change them there. 9:00 is 9:00 by the clocks of the newsletter, wherever you are.
- **Whoever has no edition in their language reads the default one of the newsletter.** `fr-CA` reads `fr`.
- **The frequency cap and quiet hours apply when the newsletter says so** (`frequencyCap`, `quietHours`). Both are off when it is created. A key can switch them on, and only a person off.
- **What the newsletter gives is fixed with the issue.** Change its name or its sender while an issue is scheduled, and the issue leaves as it was; it says `updateAvailable` until you update it. Another timezone moves nothing that is scheduled.

**Its page** is at `/n/{newsletter}/{issue}`. The address is made of the title, and yours to change until the issue was published or sent. Then it stays, private or deleted, since readers may hold it.

- It is public once its first message was accepted, so that a reader who passes it on is not answered 404 while the last wave waits.
- `publish-web` publishes it without sending anything. You may still send it: the page then shows what was sent.
- `"public": false` makes it private, at any time.
- `web-page` corrects its text after the fact, at the next visit of each reader. The messages stay as they were, and the page says when it was corrected. `GET …/web-page` is its text as it is now: begin the next correction there.
- A follow-up has no page: its readers open the one of the issue it follows. A test of two versions shows A until there is a winner.

**Deleting an issue** that was sent takes it out of the archive and keeps its report, among those `archived=true` lists, until an Admin deletes that with `?report=true`. Its address is then free for another issue: whoever still holds a link to it would read that one.

**Another address** for the newsletter redirects the former one, until another newsletter of the deployment takes it.

### An issue on the web

`/n/{newsletter}/{issue}` shows the title, the date, the reading time, the article and the other languages, then the latest issues. `pages` switches the rest, and `words` says it in your own words by language:

| Switch | What it shows | Words |
| --- | --- | --- |
| `subscribeButton` | a button beside the brand, at the top | `subscribeButton` |
| `middleCard` | a card in the middle of an article of some 150 words or more | `middleCard` |
| `endCard` | a card at its end | `endCard` |
| `shareBar` | copy the link, X, LinkedIn, email. The link carries `ref` | `shareBar` |
| `ownButton` | a button of yours, which leads to an `http` or `https` address | `ownButton` |
| `noindex` | asks search engines to leave the pages out | |

- **It shows nothing about one reader.** Merge tags show their fallback or nothing, conditions about the reader take their `{% else %}`, and links such as `{{unsubscribe_url}}` go with their label. A picture inside such a link stays.
- **An issue written as HTML loses its layout there**, and keeps its words, pictures, links and tables: the page has the look of your brand. "View in browser", in the message, shows it as you wrote it.
- **The brand is the one you have now**, whatever the message was sent with.
- **The feed** is `/n/{newsletter}/feed.xml?language=fr`, one for each language, with the last 25 issues whole. An issue without a French edition is in it in the default language. An issue keeps its identifier when its title, its address or your domain changes.
- **The sharing image** is drawn from your logo, your colours and the title. A title in Chinese, Japanese or Korean is left off it.
- **Signed in, you can open an issue that is not sent**, or is private, at its address: it says that it is a preview, and is not counted.

### What the pages brought

`GET …/newsletters/{id}/report?days=30` gives the readers gained and lost by day, and the way from a view to a subscription, by page, by card, by issue and by the site that led there.

- **Events are counted, and not people.** There is no cookie, and nothing is derived from an address or a browser: two views may be one person's. Programs that say what they are, are left out.
- **A subscription counts once it is confirmed**, where the list asks for it, for the page or the card it came from.
- **Add `?ref=` to a link you publish**, such as `?ref=poster`: it is counted in place of the site that led there. Letters, digits, `.`, `-` and `_`.
- Views and sign-ups are counted without a script. Presses and shares need the script of the page, and nothing else on it does.

### The subscribe page and the embed

People join at `/n/{slug}`. The page shows the brand, your headline and description, the form, the latest six public issues, which lead to their pages, and, when you switch it on (`pages.readerCount`), the number of readers. To put the form in a page of yours, use a frame:

```html
<iframe id="harbour-notes" src="https://inlet.example.com/n/harbour-notes/embed?language=en"
        title="Subscribe to Harbour Notes" width="100%" height="480" style="border:0" loading="lazy"></iframe>
<script>
  window.addEventListener('message', function (event) {
    var frame = document.getElementById('harbour-notes');
    if (!frame || event.source !== frame.contentWindow) return;
    var data = event.data;
    if (!data || data.source !== 'inlet' || data.type !== 'height') return;
    frame.style.height = data.height + 'px';
  });
</script>
```

or a plain form, in your own look, which Inlet answers with a page:

```html
<form method="post" action="https://inlet.example.com/n/harbour-notes/subscribe?language=en">
  <label>Email address <input type="email" name="email" required></label>
  <label>First name <input name="first_name"></label>
  <button>Subscribe</button>
</form>
```

- **`embedding` says who may frame it**: `anywhere`, `nowhere`, or `listed` with `embedOrigins`. A plain form works from any site.
- **`?language=` chooses the language** among those of the newsletter; without it, that of the browser. `words` holds your own words by language; what you leave out is said in Inlet's.
- **`asks` says what the form asks** beside the address: `firstName`, `language` (when the newsletter has several), `trackingConsent`. A name and a language are written on a new contact only, since a form does not prove who filled it. A first name that is a web address is left out.
- **The answer is the same for everybody.** Whoever is new or had left receives a confirmation, whoever is subscribed already a message that says so, at most once a day, and a suppressed address nothing. The page tells none of it.
- **A sign-up that meets an import or a bulk action writing the same contact** is tried again after the answer, three times in half a minute. One that is given up, or was waiting as the server stopped, is lost: the server's log counts it, and the person has to subscribe again. When the database itself fails, the page says that nothing was changed.
- **The box for tracking starts empty.** Whoever ticks it is asked again on the page of the confirmation, beside the same words, in a box that is empty too: the tick there is the agreement, and confirming without it agrees to nothing. Without double opt-in the first tick counts, for a new contact only. A plain form of yours cannot carry this box: use the page or the embed.
- **`asks` and the words can change while somebody reads.** A box ticked beside words you have changed since is not counted.
- Neither needs a script or sets a cookie. The only script of the embed tells its height.

`POST …/newsletters/{id}/preview` answers the HTML of a page or a message with words you have not saved (`{"what": "reader", "language": "fr", "words": {…}}`), for a frame that runs no script. With an `issueId` and a `correction` of a `title` and a `content`, it is the page of that issue as it would be corrected.

The page, the embed and the form answer 404 while `pages.subscribe` is off, and while the list of the newsletter is private.

**Deleting a newsletter** takes an Admin and its exact name. Its pages answer 404 at once, and its list, its issues and their reports go with it. It is refused while an issue, or a campaign to its list, is scheduled or under way. `deletion-impact` says all of it before.

## Campaigns

On screen: Messages, Campaigns. `?tab=messages&panel=campaigns&open=cmp_…` opens one, written until it leaves and then with its waves, its figures and what its state allows.

A campaign is one message to many people: the subscribers of a list, or, on the `service` stream, the people who use your product. You write it, count
who it is for, and send it at once or at a time.

```bash
curl -s -X POST "$API/campaigns" -H "$AUTH" -H "$JSON" -d '{
  "name": "Offline mode", "listId": "product-updates",
  "content": {"en": {"subject": "Work without a network", "preheader": "New today", "markdown": "Hello {{first_name | \"there\"}},\n\nYou can now work offline."}},
  "audience": {"tags": ["pro"], "exclude": {"sendings": ["cmp_…"]}}}'
curl -s -X POST "$API/sendings/cmp_…/preflight" -H "$AUTH" -H "$JSON" -d '{}'                          # recipients: 1204
curl -s -X POST "$API/sendings/cmp_…/test" -H "$AUTH" -H "$JSON" -d '{"to": ["you@example.com"]}'
curl -s -X PUT "$API/sendings/cmp_…/schedule" -H "$AUTH" -H "$JSON" \
  -d '{"local": "2027-03-28T09:00", "timezone": "Europe/Paris", "confirmRecipientCount": 1204}'
```

**The audience** is a list, narrowed by a saved segment (`segmentId`) or by `rules`, by `tags` of which each person has one, and by who is left out: `lists`, `segments`, `tags`, or
`sendings` they received already, with those that followed them. When a list or a segment it names is gone the campaign cannot be sent. It never means everybody. Neither can be deleted while a campaign that is
scheduled or under way uses it.

**You confirm a number.** Sending, scheduling, moving, updating and confirming repeat the exact number of people who would receive it now. When it has changed, because somebody edited the segment or joined the list, the act is refused with the new one and
nothing leaves. A key does none of these while key sending is off: a person does.

| State | What it means | What you can do |
| --- | --- | --- |
| `draft` | Being written | Send, schedule |
| `scheduled` | It leaves at its time, as it was when you scheduled it | Move, update, unschedule |
| `held` | It waits for you, and `held` says why | Confirm, schedule again or unschedule while nothing has left, stop |
| `sending` | It has started; between two waves too | Release or hold a wave, send again what failed, pause, stop |
| `paused` | No message leaves: you paused it, or the guard did | Resume, send again what failed, stop |
| `sent` | Nothing is left to send, and at least one message was accepted | Follow up, duplicate, archive |
| `stopped` | It was ended early, and what had not left is `canceled`; or nothing was accepted and some messages are `unknown` | Follow up, duplicate, archive |
| `failed` | No message was accepted | Back to a draft, duplicate |

**What is scheduled does not change while you type.** The campaign says `changesNotInVersion`, and `updateAvailable` when its brand, its sender or the name of its list changed. `update-scheduled` puts what is
written now in its place. If the time comes first, the scheduled version leaves, and your changes become a draft of their own, which `changes` of the campaign names.

**At its time everything is looked at again.** The campaign is held, and nothing leaves, when a check fails (`preflight_failed`) or when the audience has grown by more than a tenth or by more than ten people, whichever is
larger (`audience_grew`). `held.details` has the checks, or both numbers. Confirm the present number and it leaves at once. Held for a week with nothing sent, it is a draft again.

**The people are fixed when it starts.** Who joins afterwards is not added. Who leaves the list, is suppressed or is deleted before their turn is skipped.

**Pausing** stops new messages within five seconds, and `until` resumes it by itself. **Stopping** is for good. Once started, only the plan, the guard and the end of a pause can change.

**A service campaign** goes to people whatever their lists, suppressions aside. Only a signed-in Admin sends one, with `promotesNothing: true`: "This message concerns how these people use the product and promotes nothing."

**A [goal](#goals-and-people-kept-back)** counts who did something afterwards, and a holdout tells whether the campaign is why.

**A [test of two versions](#two-versions-and-which-one-is-better)** goes to some of them first, and the others receive the winner.

### Waves

A campaign leaves at once, or in waves, by its `plan`:

```bash
# 5%, 15%, 30%, then everyone left, each four hours after the one before was handed over
curl -s -X PATCH "$API/campaigns/cmp_…" -H "$AUTH" -H "$JSON" \
  -d '{"revision": 3, "plan": {"steps": [{"percent": 5}, {"percent": 15}, {"percent": 30}, {"rest": true}], "release": "by_itself", "everyMinutes": 240}}'
# the next wave now, of the size you say
curl -s -X POST "$API/sendings/cmp_…/release" -H "$AUTH" -H "$JSON" -d '{"percent": 15, "wave": 2, "confirmRecipientCount": 180}'
```

- **A step** is a `percent` of everybody it was drawn for, or a number of `people`. `release` is `by_itself` or `by_hand`, for the plan or for one step. A first step by hand waits for you too: nothing leaves when you press Send.
- **Sent at once, more than 2,000 people begin with a tenth**, 500 at least, and the rest follows 30 minutes after the last of them was attempted. `skipFirstTenth: true` sends to everybody.
- **`{"warmup": true}` follows the [warm-up](#warming-up-a-domain) of the domain**: each day a wave of what is left of its volume. Where none runs, it leaves at once.
- **A wave leaves by itself only when the guard found nothing and at least 80% of the messages accepted so far were reported delivered or bounced.** When they were not two hours after the last one was accepted, the campaign is held: "No news of 412 of 500 messages. Check that events arrive." Confirm it to go on all the same. It is held too when none was accepted because they failed.
- **You may release it now, or hold it** (`/hold`), which stops nothing that was released. A wave you release waits for no news: look at `guard` and `news` first.
- **The time between two waves counts from the last message of the first to leave**: where some waited for the morning, from the morning.
- **Edit the plan at any time**: wave 3 takes step 3 of the plan as it is when it leaves.

### The guard on a campaign

It watches each campaign, and pauses it when at least 10 messages and more than 2% of those accepted bounced for good, or at least 5 and more than 0.1% of those delivered were reported as spam. The limits are those of the email database, or the campaign's own `guard`, which may only be
stricter. `paused.figures` says which was passed, by how much, and names up to three domains and three imports whose own share passes the limit.

Then **resume** it, and the guard judges only what is accepted from then on (a next wave you had put on hold stays on hold); **stop** it; or stop it and write to those it had not reached, without those sources: `/follow-up` with `{"what": "not_released", "excludeCause": true}`. `guardCause` of the campaign says beforehand which, as the guard found it when it paused. `audience.exclude` takes `imports` and `domains` in any campaign.

### Not too often, and not at night

`PATCH …/limits`, by an Admin. Both are off until you switch them on, and are about marketing messages only: receipts, service messages, confirmations and tests leave whatever they say.

```bash
curl -s -X PATCH "$API/limits" -H "$AUTH" -H "$JSON" -d '{"frequencyCap": {"messages": 2, "days": 7}, "quietHours": {"from": "22:00", "to": "08:00"}}'
```

- **The frequency cap** is the most messages one person receives in so many days, to the second. Every campaign counts, and the issues of the newsletters that choose it. A message counts once, from its last attempt, also when nobody knows whether it arrived; one the provider refused does not, nor one through the test connection.
- **Whoever is over it is skipped**, and told apart: `leftOut.frequency_cap` before you send, `skippedFrequencyCap` for each wave afterwards. Write to them later with `/follow-up` and `{"what": "capped"}`.
- **The number you confirm leaves them out.** They are looked at again at their turn, and those the cap has freed by then receive it, up to a tenth or ten people more than you confirmed. The others stay for the follow-up. For a campaign you schedule, the number is of who the cap leaves at that time, as far as is known now.
- **An Admin may exempt a campaign** (`capExempt`), before it starts. It still counts for the next one. When somebody else, or a key, changes its content, test, audience or list, the exemption goes.
- **In quiet hours a message waits** until they end, to the minute, on the clocks of its recipient, or of the email database when the contact has no timezone. It is never dropped. The next wave does not wait for them, unless nobody at all was reached yet: then it waits for the news of the first ones. What already waits when you change the hours leaves when it was going to.
- **A key may only make them stricter**: no more messages, in no fewer days; a night that holds all of the present one; and switching either on. While quiet hours are on it cannot change the timezone of the email database.
- **Messages must be kept for as long as the cap looks back**: 28 days for one month of retention, 59 for two, 89 for three.
- **A contact you delete takes their count along.** Added again, they are somebody new.

### Two versions, and which one is better

Write what differs in version B: its `subjects`, by language, its `senderName`, or its whole `content`. Version A is the campaign as written.

```bash
# 40% of the people, half and half; a day after the last of them left, the better share of people who reached the goal
curl -s -X PATCH "$API/campaigns/cmp_…" -H "$AUTH" -H "$JSON" -d '{"revision": 5, "test": {"what": "subject", "b": {"subjects": {"en": "Your week in Harbour"}},
  "sharePercent": 40, "splitPercent": 50, "choose": {"by": "goal", "afterHours": 24}}}'
# or, with "choose": "person", the default, when you have seen enough
curl -s -X POST "$API/sendings/cmp_…/choose-variant" -H "$AUTH" -H "$JSON" -d '{"winner": "b"}'
curl -s "$API/campaigns/cmp_…" -H "$AUTH"
# "test": {"size": 400, "waiting": true, "winner": null, "decidesAt": "…", "figures": {"a": {…}, "b": {…}},
#   "goal": {"a": {"count": 9, "of": 196}, "b": {"count": 24, "of": 197}, "difference": 0.076, "low": 0.020, "high": 0.134, "clear": true}}
```

- **The test leaves first**, in one wave or in the first ones of the plan: with 20% tested and a plan of 5, 15, 30 and the rest, two waves are the test. Nobody else receives anything until there is a winner, and a release beyond the test is refused. Then the plan goes on.
- **A share is of those who can take part**: who reads a language that both versions are written in. The others wait too, and then receive the version there is in their language, whichever wins. Pre-flight names these languages, with their people.
- **A person chooses** once the whole test was released, before a rule or without one. A winner does not change. Choosing does not end a pause, nor release a wave that waits for you.
- **A rule** decides one hour to seven days after the last message of the test left, by `goal`, of the people whose message was delivered, or by `clicks`, of the people [tracked individually](#counting-opens-and-clicks). Pre-flight refuses one by clicks that expects fewer than 30 of them for either version.
- **When the two cannot be told apart, or either has fewer than 30 people, version A leaves**, and `winnerBy` is `unclear`: "Not enough people to tell". Most small tests end so. Test on more people, or on something that changes more than a word.
- **`test.figures` are of the test alone.** What leaves after the choice is counted in its waves and not there.
- **A rule waits** while the campaign is paused, and while too little is heard of the test. When nothing is heard after two hours, a campaign that goes on by itself is held.
- **A test of everybody** ends without a choice, which you may still record for the report. One so small that it rounds to nobody tests nothing: everybody receives A.
- **Once started the test does not change.** A duplicate has the same test; a follow-up sends the version that won, or A when none was chosen, and tests nothing.

### Goals, and people kept back

What should people do after they read it? Your backend [reports it](#what-people-did), and the campaign counts who did:

```bash
curl -s -X PATCH "$API/campaigns/cmp_…" -H "$AUTH" -H "$JSON" -d '{"revision": 4, "holdoutPercent": 10,
  "goal": {"source": "custom", "event": "project_created", "param": {"key": "plan", "operator": "equals", "value": "pro"}, "windowHours": 168}}'
curl -s "$API/campaigns/cmp_…" -H "$AUTH"
# "goal": {"reached": 212, "delivered": 4380, "share": 0.048, "medianMinutes": 1410, "until": "…", "final": false,
#   "comparison": {"treated": {"count": 214, "of": 4500}, "heldOut": {"count": 19, "of": 500}, "difference": 0.0096, "low": -0.0118, "high": 0.0246, "clear": false}}
```

- **"After" is not "because of".** `reached` is who did it within `windowHours` of the acceptance of their message, one hour to 90 days, once each, at the time of the first event. `share` is of those delivered.
- **A holdout says "because of".** `holdoutPercent`, 1 to 50, keeps back people drawn at random, who receive nothing. The comparison takes everybody drawn into each group, bounced or skipped included, or the two would not be alike. The time of both starts when the wave of their place is released.
- **Whoever you delete or erase stays counted, and is nobody.** Their place remains in its group, with whether the goal was reached, under a mark made at random. Otherwise cleaning your list of those who bounced, whom only one of the groups has, would make the campaign look better than it was. They can reach no goal afterwards, though: cleaning out those who bounced while the window is still open slightly understates the effect.
- **Read `clear` first.** False means not enough people to tell, whatever the difference looks like. Below 30 people in either group you get the counts alone. Ask beforehand: `POST …/campaigns/cmp_…/audience` with `{"compare": {"from": 0.10, "to": 0.12}}` says that each group needs 3,841 people, and how many it has.
- **An event counts by its own time**, whenever it is reported, up to a day after the last window ends (`until`). Then the figures are kept as they are (`final`).
- **Until then the messages are kept**, and a retention shorter than the window is refused.
- **A follow-up** has a goal and figures of its own, and holds nobody back.
- **A goal may be what people do in your product**: `{"source": "analytics", "event": "order_paid"}`, an event of the [linked analytics database](#in-the-funnels-of-your-product). It is found by the user ID of the contact and read every hour, so `refreshedAt` says how old the figures are. Whoever had no user ID when their wave
  left is in neither side of the share or of the comparison, and `withoutUserId` counts them: an account opened afterwards may be the effect of the message. Its parameter is compared as that of a custom event, but for its type, which analytics does not keep: `"50"` is the number 50 when the goal gives a number.
  While the event store is away the goal stays open past its time, a rule by goal waits, and `note` says so. Without a link such a campaign is refused; when the link goes, the figures stay as they are, for good, and a rule that needed them leaves the choice to a person.

### Whoever it left

**While it is under way or paused**, `/retry-failures` sends its `failed` messages again, once the cause is gone. Give the number of messages. One whose content is no longer kept cannot be sent again, and the answer counts it. Those that are `unknown` go again only with
`mayReceiveTwice: true`: their people may receive it twice.

**Once it is over** it is never started again. `/follow-up` writes a draft with the same content for those over the frequency cap (`capped`), those who joined the list since (`joined_since`), those it was stopped before (`not_released`) or those whose message failed or is unknown (`not_received`). You
check, count and send it as any other. Two follow-ups of one campaign never write to the same person. What a follow-up left is reached by following it up. Deleting a campaign deletes all that follows it, drafts included, once none of it is under way: `followUps` says how many. A follow-up that was sent is not deleted alone: archive it.

## Connections, streams and senders

> In the interface: **Delivery**. Its first page lists the steps from the test connection to a real message, and [Using Inlet](USING-INLET.md#sending-real-mail)
> walks through them. What follows is the same through the API.

A **connection** is an account at a mail provider. A **stream** is what a message is for: `transactional`,
`service` (about the person's use of the product) or `marketing`. Each stream uses one connection and has one
default **sender**.

### The test connection

Every email database starts on a connection that accepts each message and delivers none. It behaves as a
provider does, and these addresses make it do what you want to see:

| Address | What happens |
| --- | --- |
| `delivered@test.inlet`, and any address not listed here | Delivered |
| `bounced@test.inlet` | A hard bounce, which suppresses the address |
| `soft@test.inlet` | A soft bounce |
| `complained@test.inlet` | Delivered, then reported as spam, which suppresses the address |
| `delayed@test.inlet` | Delayed, then delivered |
| `failed@test.inlet` | Accepted, then given up by the provider |
| `unknown@test.inlet` | No answer |

Write `bounced+1@test.inlet`, `bounced+2@test.inlet` and so on for as many of each as you need. What goes
through it is marked as a test and counted apart.

### Connecting a provider

A signed-in Admin does it, since a credential outlives the key that would set it. `GET …/providers` lists the
providers with their settings, how to get a credential there (`credentialSteps`), the permissions each feature needs and the smallest policy that grants them, and says in `canStoreCredentials`
whether the deployment has the key described next.
`POST …/connections` adds one and checks it. The deployment must have `INLET_ENCRYPTION_KEY`: the credential is
stored encrypted, and no answer ever holds it.

| State | What it means |
| --- | --- |
| `ready` | It sends |
| `limited` | It sends, within the limits `reasons` gives, such as a sandbox |
| `paused` | By a person, until an Admin resumes it; or by the provider, until `pausedUntil` or until it works again. When messages were refused while the account looks well, one is tried every 15 minutes and the others follow once it is taken; a check you ask for ends the pause at once |
| `failing` | The credential or a setting does not work |

It is checked every 15 minutes. While it is paused or failing, what was accepted before waits in its order: `waiting` says how many. **A new
request is refused** with `connection_not_ready`, receipts included, unless `pausedUntil` gives the time it goes on: then it is taken and waits too.
Inlet never sends through another connection instead.

To use it, assign it to a stream:

```
PUT …/streams/transactional   { "connectionId": "ecn_…", "defaultSenderId": "snd_…" }
```

This is refused with `domain_not_verified`, naming the senders, while the domain of the default sender, of a
published template or of a waiting message is not verified on that connection. Leaving the test connection
takes three steps, in this order: make a sender of yours the default of the stream (`defaultSenderId` alone),
publish its templates again so that they take that sender, then assign the connection. Marketing and service messages are refused on a connection that cannot report
bounces, or whose provider tracks readers itself. Use another connection, or at least another domain, for
marketing: its reputation is then its own.

Send a **diagnostic message** to see it work: `POST …/connections/{id}/diagnostic` writes to you, or to another
member of the project. Its page answers both questions of a set-up: does mail leave, and do events come back.

### Amazon SES

```bash
# As a signed-in Admin. Your sending domain is added afterwards.
curl -s -X POST "$API/connections" -b "$COOKIE" -H "$JSON" -d '{"name": "SES", "provider": "ses",
  "settings": {"region": "eu-west-1", "accessKeyId": "AKIA…", "secretAccessKey": "…"}}'
# { "id": "ecn_…", "state": "limited", "reasons": [{ "code": "sandbox", … }, { "code": "no_events", … }], … }

# What would be created, and a CloudFormation template that creates the same. Nothing changes yet.
curl -s -X POST "$API/connections/ecn_…/setup-events" -b "$COOKIE" -H "$JSON" -d '{}'
# Creates it, and stores where events arrive.
curl -s -X POST "$API/connections/ecn_…/setup-events" -b "$COOKIE" -H "$JSON" -d '{"create": true}'
```

**The key.** In IAM, create a user with the policy that `GET …/providers` gives, and an access key for it. The policy also
comes in parts, one for each feature under `permissions`, and Inlet works with fewer: with the part "Sending" alone it sends
one message a second, and `reasons` names what it cannot check. Some parts are needed once or not at all: "Set up events" can be
left to the template, and "Domains" to the SES console (see [Sending domains](#sending-domains)). The two about receiving mail are only for [receiving domains](#receiving-domains). The SMTP password that SES gives is another thing, and does not work here.

**The sandbox.** A new account sends 200 messages a day, to verified addresses only. Ask for production access on the
Account dashboard of the SES console, for the region you use. Until then a message to anybody else is `failed`, and
`success@simulator.amazonses.com` is a good address to try: it counts in no quota.

**Events.** SES publishes to an SNS topic, which feeds an SQS queue, which Inlet reads. All three are named `inlet-` and the ID
of the connection. Nothing of Inlet has to be reachable from outside, and a stop of up to 14 days loses nothing. Doing it again
repairs what somebody changed. With the template, copy its two outputs, `ConfigurationSet` and `QueueAddress`, into the settings
`configurationSet` and `queueUrl`. The queue belongs to the AWS account that sends, and must serve this connection alone: Inlet deletes what it reads there, and counts in
`eventsRefused` what was no event of its own.

| `reasons` | What to do |
| --- | --- |
| `sandbox` | Ask for production access |
| `no_events`, `no_event_destination`, `queue_not_subscribed`, `queue_missing`, `events_incomplete`, `queue_region` | Set up events again. Until then the connection carries transactional messages only |
| `missing_permission` | Add to the policy the permission it names, or accept that Inlet does not know |
| `configuration_set_missing` | Set up events again: SES refuses every message that names a set it does not have |
| `credential_refused`, `access_denied` | Replace the key, or correct its policy |
| `under_review`, `account_shutdown`, `sending_paused` | AWS has restricted the account, or somebody has paused it. The SES console says why |
| `provider_tracking`, `list_management` | SES would track readers, or replace the unsubscribe links. The message says where to turn it off |
| `account_shared` | Nothing: another connection of this deployment uses the same account, and they share its quota and reputation |

**What to know of SES.** It has no way to repeat a request safely, so when it gives no answer a marketing message stays `unknown`
until an event settles it, and is not sent again (see [How the queue behaves](#how-the-queue-behaves)). It refuses files
such as `.exe` and `.js`. An address on the account's own suppression list is `bounced`, and suppressed here for the reason the list
gives. An out-of-office reply changes nothing, even when SES reports it as a bounce it could not classify: the history of the
message then shows it as `informational`.

### Resend

```bash
# As a signed-in Admin. The answer says what the account can do and what is missing.
curl -s -X POST "$API/connections" -b "$COOKIE" -H "$JSON" \
  -d '{"name": "Resend", "provider": "resend", "settings": {"apiKey": "re_…", "dailyLimit": 100, "monthlyLimit": 3000}}'
# { "id": "ecn_…", "state": "limited", "reasons": [{ "code": "webhook_missing", … }], … }

# Creates the webhook at Resend and stores its signing secret.
curl -s -X POST "$API/connections/ecn_…/setup-events" -b "$COOKIE" -H "$JSON" -d '{"create": true}'
```

| The API key has | Inlet can |
| --- | --- |
| Sending access | Send. You add the webhook in Resend yourself, with the `eventAddress` of the connection and the events the form lists, and copy its signing secret into `signingSecret` |
| Full access | Also create the webhook, add domains and read their records, read the suppression list, read whether tracking is off, and recover the events missed while Inlet was down |

- **Your webhooks stay yours.** Inlet changes the one it created, known by its ID, and no other. It deletes none. If you
  already made one for the address of the connection, Inlet uses it as it is.
- **Tracking must be off** on the domains you send marketing and service messages from: Resend's own would follow people
  who did not agree. Inlet reads it with full access, every quarter of an hour, and lets no such message leave from a domain it has
  not read yet: adding one checks the connection again. With a key that may only send, confirm it with `trackingOff`.
- **Other applications on the same account.** Resend tells the webhook about their messages too. Inlet keeps for seven days
  that something happened to a message it does not know, and never to whom.
- **Limits.** Enter those of your plan, since Resend does not say them. When the daily quota is used up, messages wait
  until midnight UTC. At the monthly limit they wait too, and one message a day is tried, because Resend does not say when the month
  renews: once it leaves, the others follow. If your plan goes on past its quota and bills the excess, Inlet still stops at the limit you entered.
- **The rate**, ten calls a second at first, and the quotas are of the whole Resend team. Another application that uses it takes
  its part.
- **Where data is.** Resend keeps account data in the United States whatever region sends the mail.
- **To try it** without a domain, Resend takes mail from `onboarding@resend.dev` to `delivered@resend.dev`,
  `bounced@resend.dev`, `complained@resend.dev` and `suppressed@resend.dev`. They count toward your quota.

| `reasons` says | What to do |
| --- | --- |
| `sending_only` | Nothing, or give the connection a key with full access |
| `webhook_missing`, `webhook_address`, `webhook_disabled`, `webhook_events_missing`, `signing_secret_missing` | Set up the events again. Resend turns off a webhook that fails for days |
| `signing_secret_wrong` | The secret was copied wrong, or replaced in Resend. Set up the events again, or copy it from Resend |
| `provider_tracking` | Turn off open and click tracking on the domain it names, in Resend |
| `no_verified_domain` | Add a domain. Until then Resend writes to the owner of the account only |
| `daily_quota_used`, `monthly_quota_used` | Wait, or raise the plan and then the limit here, and resume |
| `credential_refused`, `account_refused` | The key was deleted, or Resend stopped the account: its words are in the message |

### Sending domains

Mail leaves from a domain of yours, which you prove by creating DNS records. Add it, create what the answer lists at your DNS
provider, and check it:

```bash
curl -s -X POST "$API/domains" -H "$AUTH" -H "$JSON" -d '{"connectionId": "ecn_…", "domain": "mail.example.com"}'
# { "id": "edm_…", "state": "pending",
#   "records": [{ "type": "CNAME", "name": "abc._domainkey.mail.example.com", "relativeName": "abc._domainkey.mail",
#                 "value": "abc.dkim.amazonses.com", "purpose": "DKIM", "verified": false }, …],
#   "dns": { "proposedDmarc": { "type": "TXT", "name": "_dmarc.mail.example.com", "value": "v=DMARC1; p=none" }, … }, … }

curl -s -X POST "$API/domains/edm_…/check" -H "$AUTH"
# { "state": "verified", "readyForBulk": true, … }
```

- **`name` or `relativeName`?** Some registrars add the domain to what you type. If yours does, paste `relativeName`; otherwise the
  whole `name`. A record that ends up as `abc._domainkey.mail.example.com.example.com` is this mistake.
- **A name of its own**, such as `mail.example.com`, keeps the reputation of what you send apart from that of your main domain.
- **A domain the account has already** is brought in in the same way. `GET …/connections/{id}/domains` lists them.
- **You need not wait.** Inlet looks again after a minute, then two, four and so on up to six hours, and daily once the domain is
  verified. One that stops being verified opens an incident, and your Slack channel is told.

| `state` | What it means |
| --- | --- |
| `pending` | The provider has not found the records yet |
| `verified` | You can send from it. `reason` may still name something to improve |
| `partial` | Some records are right, and not enough of them |
| `failed` | The provider gave up, or no longer finds them. `reason` says what to correct |

**What public DNS says** stands beside it, in `dns`. Each of these has a status, the record as published, and a sentence on what to do.
`missing` is a record that is not there; `unknown` is a lookup that failed, about which nothing is claimed.

| Record | What it is for | Of a score of 100 |
| --- | --- | --- |
| DKIM | Proves that a message was signed for your domain and not changed | 35 |
| SPF | Lists who may send with the domain bounces go to | 20 |
| DMARC | Says what a receiver does with mail that proves neither | 20 with `p=none`, 40 with `quarantine` or `reject` |
| Return path | The host bounces go to. One under your domain makes SPF speak for you | — |
| BIMI | A logo beside your messages, in some mail programs. Optional | 5 |

`readyForBulk` is true when the provider has verified the domain, and SPF, DKIM and DMARC pass. Large mailbox providers ask for all
three of whoever writes to many people, so a marketing or service sending to 1,000 people or more is refused without a DMARC record. When you
have none, create the one in `proposedDmarc`. It asks receivers to do nothing yet. Add `; rua=mailto:you@example.com` to be sent
reports, and once they show that all your own mail passes, write `p=quarantine`.

**A return path of your own.** Amazon SES sends bounces to a domain of its own unless you choose one. `PUT …/domains/{id}/return-path` with
`{"host": "bounce.mail.example.com"}` sets it, and its records join the list. The host must be under the domain and serve nothing else.

**When the credential may not manage domains**, the domain is recorded all the same, and `howToVerify` says what to do at the
provider. Public DNS is still checked. Then create a sender on it and send a diagnostic message through the connection: once the provider has taken it, the domain is
verified here too. Verify the domain and not one address at the provider: Amazon SES also takes mail from a single verified address, which
says nothing of the others on that domain.

**Deleting a domain** forgets it here. The provider keeps it, since other applications of the same account may send with it; delete it
there if none does. A domain that a sender uses is not deleted.

**Inspect any domain**, your own or not, with `POST …/inspect-domain` and `{"domain": "example.com"}`. Nothing is sent to the domain itself. A DKIM key can only be
looked for by the name of its selector: for a domain that is not yours, pass `selectors`, the `s=` in the `DKIM-Signature` of one of its messages. Names of private
networks, such as `db.internal`, are refused, and each caller may ask 60 times a minute.

The verdicts follow the standards that receivers follow. SPF ([RFC 7208](https://www.rfc-editor.org/rfc/rfc7208)): one record, no mistake in it, ten lookups at most, two names at most that
lead nowhere, and no way for anybody at all to pass, not even through an `include`. DMARC ([RFC 9989](https://www.rfc-editor.org/rfc/rfc9989)): the record of the domain itself, or else
that of the organisation's domain above it, whose `sp` then counts.

#### When a domain is paused

| `paused.streams` | Why | What waits | What ends it |
| --- | --- | --- | --- |
| `all` | The provider refuses to send from it | Everything from this domain on this connection | A check that finds it verified again, a message the provider takes (one is tried each hour), or a person |
| `marketing_and_service` | Receivers refuse its mail because it is not authenticated, as Outlook does with `5.7.515` and Gmail with `5.7.26` | Marketing and service messages. **Transactional messages go on** | A check that finds SPF, DKIM and DMARC right, or a person |

The second needs one refusal from a large mailbox provider, or refusals from three different receivers within an hour, where all the names under one domain, as
`a.example.com` and `b.example.com`, are one receiver. One small server's
refusal only opens an incident: anybody can own a server that refuses, and it must not stop your receipts. Nobody is suppressed for such a refusal, since it says nothing of
the person. When the records were right all along, Inlet believes them after an hour, and after two, four and up to 24 hours each time it happens again within a week.
`POST …/domains/{id}/resume`, for a signed-in Creator or Admin, ends any pause at once.

### Receiving domains

> In the interface: **Delivery, Domains and senders, Add a receiving domain**. You need one only to answer people by email, in a [support database](SUPPORT.md#answering-by-email). Sending works without it.

A receiving domain is a name of yours, such as `help.example.com`, whose mail comes to Inlet through your provider. A signed-in Admin adds it, sets it up and deletes it. An email database has 5 at most.

```bash
# 1. As a signed-in Admin. The answer has the state of the domain, and warns when the name has mail already.
curl -s -X POST "$API/receiving-domains" -b "$COOKIE" -H "$JSON" -d '{"connectionId": "ecn_…", "domain": "help.example.com"}'
# 2. What would be created at the provider. Nothing changes yet.
curl -s -X POST "$API/receiving-domains/rcd_…/setup" -b "$COOKIE" -H "$JSON" -d '{}'
# 3. Creates it. It may take a minute.
curl -s -X POST "$API/receiving-domains/rcd_…/setup" -b "$COOKIE" -H "$JSON" -d '{"create": true}'
# 4. Create the MX record of `record` at your DNS provider, then look.
curl -s -X POST "$API/receiving-domains/rcd_…/check" -H "$AUTH"
```

- **The provider first, the MX record second.** With the record there and nobody to take the mail, what comes in between is refused.
- **Take a name that has no mail.** The record leads every address of the name to Inlet. On a domain where people have mailboxes, they would receive nothing more. `replaces` names the records that are there, and `suggestedName` a name to try, which nothing has looked up.
- **`state` is that of the MX record alone**: `pending`, `found` or `lost`. `problems` is what the provider has against it, and says nothing while `problemsReadAt` is null: the provider has not answered yet. A problem with `stopsMail` false only says that Inlet cannot tell, and `providerTakes` sums them up: true, false, or null when it is not known. **With Resend, `receiving_not_verified` stands until the MX record is there.** When it is the only problem left, create the record, and do not wait for it to go. Inlet looks for the record every minute until it is there, then daily.
- **Mail to an address that nobody uses is deleted unread**, and counted in `unknownMail`.
- **An original larger than 40 MB is not read.** The team is told that a message was lost, as for one that could not be fetched for 24 hours.
- **Deleting one** ends receiving at the provider for that domain, and the answer names what stays there. Remove the MX record yourself. It is refused while a support database uses the domain.

**With Amazon SES**

- **The region.** SES does not receive in every region. A connection in one that does not says so: connect the same account a second time, in a region that receives, such as `eu-west-1` or `us-east-1`.
- **The domain must be verified** in that account and region, or one above it: add it as a [sending domain](#sending-domains) first. Without that SES receives nothing for it, and Inlet warns you.
- **The key needs two more parts of the policy**: "Receiving mail", always, and "Set up receiving for a domain, and end it", which the CloudFormation template can replace for the set-up. They are among the `permissions` of `GET …/providers`, and in the policy that the form shows. **A key made
  before Inlet received mail lacks them**: in IAM, replace the policy with the one of the form.

  | For | Rights |
  | --- | --- |
  | Receiving mail | `ses:DescribeActiveReceiptRuleSet`, `ses:GetEmailIdentity`; `sqs:GetQueueAttributes`, `sqs:ReceiveMessage`, `sqs:DeleteMessage`; `s3:ListBucket`, `s3:GetObject`, `s3:DeleteObject` |
  | Setting it up, and ending it | `ses:DescribeActiveReceiptRuleSet`, `ses:DescribeReceiptRuleSet`, `ses:CreateReceiptRuleSet`, `ses:SetActiveReceiptRuleSet`, `ses:CreateReceiptRule`, `ses:UpdateReceiptRule`, `ses:DeleteReceiptRule`; `sns:CreateTopic`, `sns:SetTopicAttributes`, `sns:Subscribe`; `sqs:CreateQueue`, `sqs:GetQueueUrl`, `sqs:SetQueueAttributes`; `s3:CreateBucket`, `s3:PutBucketPublicAccessBlock`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy` |

  The rights on queues, topics and buckets are for names that begin with `inlet-` alone.
- **What is made**: a bucket, a topic, a queue, and a receipt rule for each domain, in the rule set that is active. If none is, Inlet makes and activates `inlet-receiving`. It changes no rule of yours. A rule of yours that stands before and stops keeps the mail from Inlet, and the warnings name it.
- **Why a bucket?** SES writes each message there and tells Inlet through the queue. Nothing of Inlet has to be reachable from outside. Inlet deletes a message there once it has it, and the bucket deletes after 30 days what was left.
- SES says whether a message is spam or has a virus.

**With Resend**

- **The domain must be in your Resend account already.** Inlet switches receiving on there and adds no domain, since a plan counts them.
- **The key needs full access.**
- **Mail is told of by the webhook** of [Set up events](#resend), so your Inlet must be reachable from the Internet. The set-up adds the event `email.received` to the webhook Inlet made. In one you made yourself, select it. What was missed while Inlet was down is looked for afterwards.
- Resend takes the mail once it has found the MX record itself, some minutes after DNS shows it.
- **Resend keeps received mail for 30 days**, offers no way to delete it sooner, and counts it in your quotas.
- It says nothing about spam and viruses. For viruses, turn on [scanning](DEPLOYMENT.md#malware-scanning).

**On the test connection** a receiving domain has a reserved name, such as `help.example.com`, needs no DNS, and receives nothing from outside.

### A link domain of your own

Links, unsubscribe pages and images lead to the address of your Inlet. With a link domain they lead to a host of yours, such as
`links.example.com`, which filters and readers trust more when it belongs to the same domain as the sender.

1. The operator lists it in `INLET_EMAIL_LINK_DOMAINS` and has the reverse proxy serve it ([Deployment](DEPLOYMENT.md#link-domains-for-email)).
2. You create the DNS record that `GET …/link-domain` shows.
3. A signed-in Admin chooses it with `PUT …/link-domain` and `{"domain": "links.example.com"}`. Inlet asks the host over HTTPS whether this very deployment
   answers there. `problem` says what is wrong, and `POST …/link-domain/check` asks again.

It is used from the first check that succeeds, for messages that leave from then on. **Links already sent keep the host they were sent with**, so an
old link domain must go on answering for as long as people may open those messages. On a link domain only `/e/`, `/m/` and `/n/` answer; the interface and the API do not. Under `/n/` it shows the newsletters of the email databases that have it, and answers 404 for those of others; the address of your Inlet shows them all. A former link domain of yours goes on showing your newsletters only while no other email database has it.

**Inlet looks at it again every day.** When it no longer finds itself there, twice in a row, it opens an incident, tells your Slack channel, and lets the links of new messages lead to
the address of your Inlet (`INLET_PUBLIC_URL`). It looks again after a minute, then two, four and so on up to every hour, and uses the link domain again as soon as it is back. A message
already sent cannot be changed: its links, the one to unsubscribe among them, work again only when the host does, so repair it even if you no longer want it.

- Where readers cannot open `INLET_PUBLIC_URL`, because it is on a private network or without HTTPS, links stay on the link domain, and the pre-flight refuses marketing and
  service messages until it answers.
- A batch that is sent again because its answer was lost keeps the host it was first sent with, since the provider recognises it by its exact content.

### Senders

A sender has a From name and address, a reply-to address, a postal address and a brand. Its address is on one of
your sending domains. Any name works: it is encoded, so that a comma or a quote cannot break the header. A
marketing message needs a postal address. Changing a sender changes nothing that was published or waits.

## Reports

```bash
# What became of the receipts of the last 30 days: a template by its ID.
curl -s "$API/reports/transactional/tpl_…" -H "$AUTH"
# { "name": "Receipt", "range": { "from": "2026-11-25", "to": "2026-12-24", "timezone": "Europe/Paris" },
#   "figures": { "accepted": 4102, "delivered": 4020, "bouncedHard": 40, "clicks": 312, "machineClicks": 58, "opens": null, … },
#   "rates": { "delivery": { "value": 0.98, "count": 4020, "of": 4102, "basis": "accepted",
#                            "says": "4,020 of 4,102 accepted messages were delivered: 98%." }, … },
#   "days": […], "languages": […], "recipientDomains": […], "links": […], "labels": […] }

curl -s "$API/reports/transactional" -H "$AUTH"            # every template, the most used first
curl -s "$API/reports/label/order?preset=last7Days" -H "$AUTH"
curl -s "$API/reports/confirmation/lst_…" -H "$AUTH"       # how the confirmations of a list went
curl -s "$API/reports/campaign/cmp_…" -H "$AUTH"           # a campaign over its whole life; an issue is /reports/issue/iss_…
curl -s "$API/overview?preset=thisMonth" -H "$AUTH"        # the whole, against the days before, and what needs you
```

**What each figure counts.** A message counts once for every outcome it had: one that was delivered and then reported as spam is in both, so
`delivered` never falls because of what came later. A figure is on the day it happened. `skipped` never left; `bouncedSuppressed` was
refused by the provider's own list, and is in no rate.

| Rate | Is a share of |
| --- | --- |
| `delivery`, `bounce`, `hardBounce` | Messages the provider accepted |
| `failed`, `unknown` | Messages that were attempted |
| `complaint`, `unsubscribe` | Messages that were delivered |
| `clicksPerDelivered`, `opensPerDelivered` | Nothing: they are clicks and opens for each delivered message, and may be above 1 |
| `click`, `open` | Delivered messages whose readers accept individual tracking |

Each says so by itself, in `basis` and in a sentence, `says`, that you can show as it is. `value` is null when there is nothing to divide by, and when more happened in the
range than left in it: twelve people who unsubscribe today from yesterday's newsletter are no share of the three receipts of today. Read a sending whole, with `?preset=all`, to judge it.

**Null is not zero.** `clicks` is null where nobody counts them: a transactional template is not tracked unless you ask, and a click counted in total belongs to no
recipient domain and no label. Clicks by scanners and mail proxies are in `machineClicks` and in no rate.

**The days are yours**: those of the timezone of the email database, 23 or 25 hours long when its clocks change. Changing the timezone moves
nothing that was counted before.

**The figures stay** when messages and their events are deleted, and after the template itself is. The first 100 recipient domains of a sending are told apart, beside
the large mailbox providers, and the first 200 labels of the email database; the rest is counted together under an empty name.

**Of an issue or a campaign** the report also has each wave with who released it and when, the test of two versions, the goal with its comparison, who was left out when its people were drawn, and what follows it. Whoever was held out has no message, and is in the comparison of the goal alone.

- **Clicks in total are of no message.** They are told by version, language and link, and not by wave or recipient domain. Once the others receive the version that won, theirs cannot be told from those of the test: `test.counted` is null, and the comparison of the test counts people tracked individually alone.
- **Its people, one by one**, with what became of each message: `…/export/people?sending=cmp_…`. It holds addresses, as the export of contacts does. The report, and its file, never do.
- **Deleted, it goes with its report.** What it did stays in the days of the Overview and in the score.

**Two sendings to the same people on one day** are seen in the calendar: `…/calendar?from=2027-03-01&to=2027-03-31`.

**The test connection is apart.** Its messages are in no figure above. `?test=true` reads them, and `messagesOnTheOtherSide` says that there are some.

### In the funnels of your product

Link the email database to an analytics database of the same project, and what happens to messages joins what people do in the product:

```bash
curl -s -X PUT "$API/analytics-link" -H "$JSON" -b "$SESSION" -d '{"analyticsDatabaseId": "adb_…"}'   # signed in, as an Admin of both; null takes it away
curl -s "$API/analytics-link" -H "$AUTH"
# {"linked": {"analyticsDatabaseId": "adb_…", "name": "Usage", "since": "…", "waiting": {"events": 0, "since": null}, "refused": [{"code": "event_too_old", "events": 12, "lastAt": "…"}], "openGoals": []}}
```

On screen: Settings, General. `linked.openGoals` names the issues and campaigns whose goal a change would end.

Each message of a contact with a user ID then makes background events of that user: `email_sent`, `email_delivered`, `email_clicked`, `email_bounced`, `email_complained` and `email_unsubscribed`, of the category `email`, with the parameters `sending`, `sendingKind`, `step`, `variant` and `list`. A funnel by user goes from `email_clicked` to
`order_paid`; a cohort can begin with an email. They count in no active figure, as any background event.

- **From then on.** What happened before the link is not copied.
- **Clicks only of people who accept individual tracking**, a quarter of a minute later, once a machine is ruled out. Openings never. Tests, diagnostics and the test connection never.
- **The six names are reserved while it is linked**: an SDK or a backend that sends one gets `invalid_event`. They count toward the event names of that database, and can be hidden, blocked or deleted there.
- **Nothing waits for it.** While the event store is away or slow, mail, reports, unsubscribes and erasures go on, and the copy catches up. What was on its way for somebody erased at that moment is deleted once it has arrived; for somebody who withdraws from tracking, only clicks are, with the batch of the day. An event older than that database accepts by then is dropped and counted under `refused`, as is one whose name is blocked or finds no room.
- **Whoever withdraws from tracking has their copied clicks deleted**, in one batch a day. So have those of a user ID you change or take off a contact. Changing or removing the link deletes them all.
- **Erasing a person** by their user ID, with both databases chosen, takes everything. Deleting a contact stops the copy and leaves what is there, as events of your product.

### With the event store

When the deployment runs ClickHouse, as for analytics, every event is copied to it within seconds, and these answer too:

```bash
curl -s "$API/reports/transactional/tpl_…/hours?preset=today" -H "$AUTH"
curl -s "$API/reports/transactional/tpl_…/time-to-click" -H "$AUTH"
curl -s "$API/history/sendings" -H "$AUTH"                                  # side by side, over 13 months
curl -s "$API/history/recipient-domains?domain=gmail.com&interval=week" -H "$AUTH"
```

Without it they answer `409 analytics_not_enabled`, with what would enable it, and everything else on this page works. While it is away they answer `503 analytics_unavailable`; sending and reports go
on, and the copy catches up afterwards. `history.since` is when the detail begins, `history.behindSince` since when the copy is late.

**The detail has what was reported, when it was**, so its sums may differ a little from the report's, which is right: the report also counts as delivered a message that only a click or a complaint proves to have arrived,
and counts once a message that bounced softly and then for good.

**The copy names nobody.** It holds no address, name or user ID: a person is the ID of their contact, which is random. Deleting a contact leaves that ID there, and nothing tells any more whose it was. Erasing them deletes the
rows, so [erase](#forgetting-a-person), and do not only delete, a person who asks to be forgotten: once the contact is gone Inlet cannot find its rows again.

## Keeping your mail welcome

```bash
curl -s "$API/deliverability" -H "$AUTH"
# { "overall": { "score": 78, "level": "watch", "messages": 41200, "causes": [
#     { "signal": "complaints", "penalty": 22, "count": 44, "of": 40100,
#       "message": "44 of 40,100 delivered messages were reported as spam: 0.11%.", "todo": "Write only to people who asked for it, …" }] },
#   "domains": […], "guard": {…}, "ledger": […], "incidents": […], "notSeen": [{ "provider": "Gmail", … }] }
```

### The score

It starts at 100, for each sending domain and for the whole, over 30 days and every stream, the last hour aside, since what it sent may still be on its way. Each line below is taken off once, at its worst step.

| What | From | Takes off |
| --- | --- | --- |
| Complaints, of delivered messages | above 0.05%, 0.1%, 0.3% | 6, 22, 45 |
| Hard bounces, of accepted messages | 1%, 2%, 5% | 5, 16, 35 |
| Not reported delivered an hour later, of accepted messages | above 3%, above 6% | 8, 20 |
| Unsubscribes, of delivered marketing messages | 0.5%, 1.5% | 6, 15 |
| SPF or DKIM does not pass | | 30 |
| No valid DMARC record | | 10 |

From 85 it is `healthy`, from 65 `watch`, from 40 `at_risk`, below `critical`. A null score is not a bad one: under 200 messages there is not enough mail to judge. Complaints lower it only from
three, and hard bounces from five; fewer, at rates that would matter in more mail, make it `watch` and leave the number. A domain whose DNS nobody has read yet loses nothing for it.

The **ledger** says what each sending did to it. The transactional stream is one line. **Gmail tells senders nothing about complaints**, so no score has them: verify your domain in
[Google Postmaster Tools](https://postmaster.google.com/) and look there too.

### The guard

It watches the transactional stream over seven days. When at least 10 messages, and more than 2% of those accepted, bounced for good, or at least 5, and more than 0.1% of those
delivered, were reported as spam, it opens an incident and tells Slack. **It never stops a receipt.** Bounces from the provider's own list, tests, and refusals because your domain is
not authenticated do not count.

`PATCH …/limits` with `{"guard": {"bouncePercent": 1}}` makes it stricter, with a key or signed in. Looser, to 5% and 0.3% at most, is for a signed-in Admin.

### Warming up a domain

A domain nobody has seen before is trusted little. A plan raises its volume day by day:

```bash
curl -s -X POST "$API/warmups" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"domainId": "edm_…", "firstVolume": 50, "targetVolume": 5000, "days": 14}'
# { "id": "wup_…", "volumes": [50, 70, 100, 140, 200, 300, 400, 600, 850, 1200, 1700, 2500, 3500, 5000],
#   "day": 1, "today": { "date": "2026-12-24", "volume": 50, "sent": 0, "left": 50, … }, "waiting": 0, "finishesOn": null, … }
```

- **Marketing and service messages beyond the day's volume wait** for the next day, in the order they were drawn. Their page says `waitingFor: warmup`, and the plan says how many wait and on
  which day the last leaves, `finishesOn`, if every day goes well. **Transactional messages count and never wait**: `transactionalPerDay`, the mean of the last seven days, is taken off each day to come. While a plan is
  paused and they fill its day, nothing else can leave, and `finishesOn` is null.
- **A day is one of the email database's timezone.** At its end the plan goes to the next when at least half of the volume was sent and the guard's limits held for that domain over
  seven days. Otherwise the same day comes again. After the last one the plan is over, and nothing is held.
- `PATCH …/warmups/{id}`: `{"state": "paused"}` keeps the day where it is, and still holds what is beyond it. `{"day": 5}`, the one after the present, advances now.
  `{"state": "ended"}` and `{"advisory": true}`, which only warns, let everything leave: they are for a signed-in person.

## Telling your own programs: webhooks

A webhook tells a program of yours, within seconds, that somebody subscribed, that a message bounced or that a person
reported spam. This is a whole receiver in Node, without a dependency. It verifies who is calling, answers, and drops what it already has:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

function verify(secret, headers, rawBody) {
  const [id, timestamp] = [headers['inlet-webhook-id'], headers['inlet-webhook-timestamp']];
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) < 300)) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('hex'));
  return String(headers['inlet-webhook-signature']).split(',').some((part) => {
    const given = Buffer.from(part.replace('v1=', ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const seen = new Set(); // A table with a unique column, in a real one.
createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request.setEncoding('utf8')) body += chunk;
  if (!verify(process.env.INLET_WEBHOOK_SECRET, request.headers, body)) return response.writeHead(401).end();
  const { id, event, data } = JSON.parse(body);
  if (!seen.has(id)) console.log(event, data.address);
  seen.add(id);
  response.writeHead(204).end();
}).listen(8080);
```

`verify` refuses what was signed more than five minutes from now by your clock, so that a request somebody copied cannot be sent to you again later. Keep the clock
of that machine set, as servers do with NTP. Every attempt is signed anew with its own time, so a late one is not refused.

**Before the first one**, the operator lists where webhooks may go, in `INLET_WEBHOOK_ORIGINS`
([DEPLOYMENT.md](DEPLOYMENT.md#outbound-webhooks)), since they carry your contacts' addresses, and sets `INLET_ENCRYPTION_KEY`, which protects their
secrets. Then a signed-in Admin creates one:

```
POST /v1/email-databases/{id}/webhooks
{ "name": "CRM", "url": "https://hooks.example.com/inlet", "events": ["subscription.ended", "message.bounced"] }
```

The answer holds `secret`, this once. An API key cannot create one or change where it goes, because the webhook would outlive the key.
`POST …/webhooks/{webhookId}/test` sends an event `test`; `GET …/deliveries` says what your program answered.

A request looks like this. The body is exactly what is signed, so read it raw, before any parser:

```
POST /inlet
Content-Type: application/json
Inlet-Webhook-Id: whd_4jm2v8qk6rtx9wzc
Inlet-Webhook-Timestamp: 1766577600
Inlet-Webhook-Signature: v1=5d1e…

{"id":"whd_4jm2v8qk6rtx9wzc","event":"subscription.ended","occurredAt":"2026-12-24T12:00:00.000Z","databaseId":"eml_3vq8n2mx7kcd",
 "data":{"contactId":"ctc_8n2m…","address":"ada@example.com","userId":"user-1","listId":"lst_5kc9…","listKey":"product-updates",
 "previousState":"subscribed","state":"unsubscribed","source":"public_page","viaListId":null}}
```

### The events

| Event | When |
| --- | --- |
| `contact.created`, `contact.deleted` | A contact begins to exist, or goes. An edit is no event |
| `subscription.pending` | A person was asked to confirm, once more after a change of address included |
| `subscription.confirmed` | They are on the list from now on, whether or not it asks for a confirmation |
| `subscription.ended` | They left, or your team took them off: `state` is `unsubscribed` or null |
| `contact.suppressed` | One more reason not to write to an address, which may be no contact's |
| `message.accepted`, `message.delivered` | The provider took the message; the recipient's server did |
| `message.bounced`, `message.complained`, `message.failed` | It was refused; reported as spam; or it did not leave, or was given up |
| `sending.finished`, `sending.failed` | An issue or a campaign is over, by itself or stopped; or none of its messages was accepted |
| `sending.paused`, `sending.held` | A person or the guard paused one; one waits for somebody, with its `reason` |
| `message.clicked` | A person who agreed to individual tracking opened a link. Clicks counted in total name nobody, and are no event. When the person withdraws their agreement, clicks your program was not told of yet are deleted |

`["*"]` asks for all of them, those of later versions included. [API.md](API.md#what-each-event-carries) shows the data of each. They carry IDs, the
address and the user ID, because your program needs them to act; those of an issue or a campaign carry figures, and nobody. They never carry what a message says, the values it was made of, or a link that acts in the reader's place.

`filters` narrows an endpoint to some lists, streams or labels. A filter applies to the events that have what it names: with
`{"listIds": ["lst_…"]}`, subscriptions and messages of other lists are left out, and `contact.created`, which is about no list, still comes if you asked for it.

**An import, a batch and a bulk action cause the same events as one contact at a time**, so that what follows them stays true. `source`
tells them apart (`import`, `bulk`). Importing 100,000 subscribers is 100,000 `contact.created` and as many `subscription.confirmed`: leave those two out of an
endpoint that does not need them, or give urgent events an endpoint of their own, since each endpoint is sent its events oldest first. Deleting a list or the email
database, and erasing a person, tell nothing; neither do tests and diagnostics, which are written to your team.

### What your program can count on

- **Nothing is lost, and something may come twice.** An event is queued with what caused it, or neither is recorded. When Inlet stops between your
  answer and its record, the same delivery comes again with the same ID. Keep the IDs you have handled.
- **The order is not promised.** `occurredAt` says when it happened. A `message.delivered` may come before its `message.accepted`, and a `message.bounced`
  whose `bounceClass` is `undetermined` may be followed by `message.delivered`, which then holds. A click may still turn out to be a machine's.
- **Answer 2xx within eight seconds**, and do the work afterwards. Anything else, a redirect and `410` included, is tried again after 1, 5 and 20
  minutes, 1 hour, 2.5, 5, 7 and 8 hours: nine attempts in about 24 hours, then the delivery is `failed`.
- **While your program fails**, it is asked for one event at a time, a second apart, and other endpoints go on. After three days without
  a success the webhook is `disabled`, and Slack says so. Its events wait, as those of a webhook you paused, until an Admin resumes it.
- **30 days** is how long deliveries are kept, sent or waiting. `POST …/deliveries/{deliveryId}/redeliver` sends one again, with its ID, even
  while the webhook is paused.
- **A new secret does not break anything**: after `POST …/rotate`, each request carries two signatures for 24 hours, `v1=…,v1=…`, of the new secret
  and of the old one. `verify` above accepts either.

## How long things are kept

```bash
curl -s -X PATCH "$API" -H "$AUTH" -H "$JSON" -d '{"retention": {"messageMonths": 13, "contentDays": 30, "eventDays": 90, "customEventMonths": 13}}'
```

Those are the defaults. An Admin changes them, within the bounds of the deployment (`retentionBounds`).

| What | How long | What stays |
| --- | --- | --- |
| What a message said: its values, its subject, its inline content, its attachments | `contentDays` from its last attempt, 0 to 365 | The message, without them. It cannot be sent again, and its page says so |
| Messages, with their events | `messageMonths` from the last attempt, 1 to 60; those of a [campaign](#campaigns) that is not over, or whose goal is not, once it is | Every figure of the reports, and that a contact received an issue or a campaign |
| Deliveries, clicks and the like, one by one, in PostgreSQL | `eventDays` | The figures, and the [event store's](#with-the-event-store) copy, 13 months |
| [What your backend reported](#what-people-did) | `customEventMonths` from when it was reported, 1 to 60 | That a goal was reached, and the names of the events |
| Provider events, records of the calls to the provider | 7 days | |
| Webhook deliveries | 30 days | |
| The original of a [received](#receiving-domains) message | 30 days, less when its conversation is deleted or a virus is found in it | The conversation, in the support database |
| Contacts, consent, suppressions, reports, activity | Until you delete them | |

With `contentDays` at 0, content goes within a minute of the outcome, and 48 hours after the last attempt when there is none. A message that waits, is being sent, or whose
answer is awaited loses nothing, however long that takes. For one message that holds a secret, use `storeContent: false`.

## Forgetting a person

Somebody asks you to delete all you have about them. You need an Admin of the project, or of the email database:

```bash
P=https://inlet.example.com/v1/projects/prj_…
curl -s -X POST "$P/erasures/preview" -H "$AUTH" -H "$JSON" -d '{"kind": "address", "id": "ada@example.com"}'
# {"databases": [{"type": "email", "id": "eml_…", "counts": {"contacts": 1, "messages": 12, "suppressions": 0, "webhookDeliveries": 31, "importFiles": 1, "customEvents": 4, "receivedMail": 0}}],
#  "userIds": ["user-1"], …}
curl -s -X POST "$P/erasures" -H "$AUTH" -H "$JSON" \
  -d '{"kind": "address", "id": "ada@example.com", "confirm": "ada@example.com", "databases": ["eml_…"]}'
```

`kind` may be `user`, with a user ID. In the interface it is in the settings of the project, and behind "erase them instead" where a contact is deleted.

- **Whom it finds.** The contact who has the address, or who had it before another one. Without any, the messages sent to the address. A `userIds` in the answer is how your *other* databases know the person: preview and erase that ID too.
- **What goes.** The contact with its consent records and custom events; the emails they wrote to a receiving domain, waiting or kept; the content, values, attachments and diagnostics of their messages, and their address on them; the suppressions with their notes; webhook deliveries, imported files and provider
  events that name them; and the tests that showed their values to somebody else. The address is also taken out of notes, segments, the names, rules and goals of issues and campaigns, `replyTo`, the examples of template values, and labels, whose figures stay under
  a name such as `customer [erased-4f2a81c0]`. The key of a campaign and the web address of an issue that were made of a name with the address become `offer-for-erased`, in `utm_campaign` too: the former address of that page answers 404, wherever it was shared. A campaign under way goes on with the new one. With several servers on one database, the others send and follow the former `utm_campaign` until they are restarted. Messages that had not left are skipped. A call to the provider nobody answered is not repeated.
- **Segments never grow**, nor the audience of a campaign. A rule that named the address holds for whom it held without them: `equals` for nobody, `not_equals` for everybody. A `not_contains` whose text another contact's address holds too becomes nobody, for you to write again.
- **What stays.** The figures, and a place in the audience of each campaign, which names nobody. And what the person left or was suppressed for, as a code made with the secret of the email database, which names nobody and only recognises the same address: an import or a key cannot subscribe them again.
- **What it does not reach.** What was written about others, or for everybody, and names them: messages to other people and what a server answered about those, attributes, tags, consent notes and custom events of other contacts, templates, senders and
  webhooks. A user ID in a text or a label, since one may be `1`. The logs and lists of your mail provider; webhooks your programs received; files you exported; backups. The answer says so in `limits`.
- What arrives afterwards is new: a message you send to the address the next day is in the log.

Deleting a contact is less: its suppressions stay readable under Suppressions, and what webhooks told of it stays in their log.

## After a backup is restored

A backup holds messages that have left since, and does not know who unsubscribed since. So the operator starts Inlet on it with `INLET_EMAIL_HOLD`
([how](DEPLOYMENT.md#restoring-a-backup)), and **nothing leaves an email database until a signed-in Admin releases it**. Requests are accepted meanwhile, and wait.

```bash
curl -s "$API/hold" -H "$AUTH"
# {"held": true, "label": "2026-12-24", "lastActivityAt": "2026-12-23T22:00:04.120Z", "waiting": {"stagedBefore": {"transactional": 41, …}, "inDoubt": 2, "acceptedSince": 6, …}, "canRelease": true, …}
```

`lastActivityAt` says when the backup was last alive: messages due after it may have left already, and unsubscribes after it are lost. At the release, the messages that waited in the backup become `unknown`.
None is sent by itself; a signed-in person sends a transactional one again when they know that it did not arrive. What was accepted since the restart leaves. A key can read this and cannot release.

**Issues and campaigns** that were scheduled, under way, paused or held when the backup was taken are held from the first start on, as `restored_from_backup`, however long it takes. After the release, a signed-in person says of each whether it had left, which nothing here can know: look at the inbox of a reader, or at what your provider sent.

```bash
curl -s -X POST "$API/sendings/cmp_…/confirm" -H "$JSON" -b "$SESSION" -d '{"hadLeft": true}'                                    # it had: it ends, and whoever it was for is recorded as unknown
curl -s -X POST "$API/sendings/cmp_…/confirm" -H "$JSON" -b "$SESSION" -d '{"hadLeft": false, "confirmRecipientCount": 4812}'   # it had not: it goes on, at its time if that has not come
```

One that was half sent goes on without writing to anybody twice: whoever the backup knows to have received it is not written to again, and a message that a provider may have taken as the backup was made stays `unknown`. When *some* of it left after the backup, nobody can tell to whom: say that it had left, and send a
[follow-up](#campaigns) to those whose message is `unknown`, if receiving it twice is no harm. One that was paused goes on too, at once, and does not go back to its pause: its page says that it was, by whom, until when and what the guard had found (`held.details.paused`). Leave it unanswered to keep it waiting. The first answer stands: once somebody has given one, the other is refused, also when the server stopped halfway, and the same answer again finishes it. Stopping it answers nothing, so a follow-up of it then asks a signed-in person for `mayReceiveTwice`. **One that was still a draft may have been sent since**, and nothing says so.

**A linked support database is held apart, and released apart.** A reply leaves by email only when both are released ([how](DEPLOYMENT.md#restoring-a-backup)). While the email database is held, Inlet takes no received mail from the provider either.

## How the queue behaves

You need none of this to send. It explains what you see when something goes wrong.

**Order.** Critical messages leave first, then transactional, then service, then marketing. A tenth of the
connection's rate and of its daily quota is kept for transactional messages, so a receipt leaves within seconds
while a campaign is being sent. Marketing and service messages leave at most 400 a second, all connections together,
however fast your provider is, so that a campaign leaves the server the means to answer everything else.

**The last check.** Just before a message is handed over, Inlet looks again: is the address suppressed, is the
contact still there, still subscribed, is their marketing paused? An unsubscribe stops everything that has not
been handed over.

**When the provider says "not now"**, the message waits from 30 seconds to an hour, longer each time, and fails
after 12 attempts or 24 hours; a critical one after an hour.

**When the provider says nothing**, the message may have left. What follows depends on the provider:

| | The provider remembers a request by its key | It does not |
| --- | --- | --- |
| At once | `unknown` | `unknown` |
| Then | The same request is sent again under the same key, until there is an answer or the key expires. The provider sends nothing twice | Inlet waits an hour for an event |
| If nothing comes | It stays `unknown` | It stays `unknown` |
| A critical message | The same, and once more when the key is of no use any more | Is sent once more after five minutes |

A marketing or service message in doubt is never sent again by itself, because some people would get it twice.

**When the provider is down**, ten failures in a row pause the connection. One message at a time is then tried,
after 30 seconds and less and less often, until one is accepted. Everything else waits.

**When the server stops**, calls under way are finished and written. If the process is killed, the next one
continues: what had not been attempted leaves, and what had no answer is treated as above.

**What events do.** A hard bounce or a complaint suppresses the address, whatever the message was. A soft bounce
does not, unless five in a row come over seven days or more. An out-of-office reply changes nothing, nor does a bounce that names no
SMTP status once the message was delivered. When a
recipient's server refuses mail because your domain is not authenticated, that domain is paused and nobody is
suppressed: check its DNS records. A paused domain is tried again with one message after an hour, and its other
messages say `waitingFor: domain` until that one is accepted.
