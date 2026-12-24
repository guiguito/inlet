# Email

An email database holds the contacts of one product, the lists they agreed to be on, and the messages
Inlet sends them through your own Amazon SES or Resend account. This guide is for whoever writes those
messages or builds on them. Why it is built this way is in `DECISIONS.md`, section 37.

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
counted in total and off by default. Campaigns and newsletters are sent from Release 11, flows from
Release 12; their templates can be prepared now.

**Deleting** a transactional template asks for its key. Requests that name it are refused afterwards.
Messages already sent or waiting keep their content.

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

A contact on a list is in one of three states: `pending` until they confirm, `subscribed`, or `unsubscribed`.
To change one contact:

```bash
curl -s -X POST "$API/lists/lst_…/subscriptions" -H "$AUTH" -H "$JSON" \
  -d '{"address": "ada@example.com", "state": "subscribed", "consent": "Ticked at checkout, address confirmed by link"}'
```

`consent` says where the person already agreed and confirmed. It is kept as the proof, and no confirmation
is sent. Without it, a list with double opt-in answers `pending`.

**Only the person undoes their own unsubscribe.** A request, a batch or a key that tries is answered
`contact_unsubscribed`, even after the contact was deleted and created again. `askAgain: true` asks them.

| `state` | Use it when | Can you put them back? |
| --- | --- | --- |
| `unsubscribed` | The person asked you to stop | No, only they can |
| `removed` | You added them by mistake | Yes |

Every change is recorded with when, how and by whom, in `consent` when you read the contact. That is what to
show if somebody asks why they received a message.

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

**Deleting a contact does not delete these.** Inlet remembers what an address left and why it is suppressed,
so that creating it again cannot subscribe it. To forget a person entirely, erase the address.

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

`one_of` takes an array in `value`. `before` and `after` take a time, `2026-12-24T09:00:00Z`, or a day.
`within_last` and `more_than_ago` take `days` in place of `value`.

- **What is missing matches nothing**, except `not_equals`, `not_contains` and `not_exists`. "Company is not
  Acme" therefore includes those without a company.
- **Text ignores case; a number compares with a number only.** `"3"` and `3` are two values. `fr` does not equal
  `fr-CA`: use `starts_with`.
- **A mistake is refused, never read as "everyone".** `segment_invalid` gives the place of each one,
  `groups.0.rules.2.key`. An attribute no contact ever had, or a list that does not exist, is a mistake. So is
  "does not contain" with what the field can never hold, such as `@acme.com` in a domain, and "is not `"3"`" for an
  attribute that has only ever held numbers.
- **Spaces around a name are ignored**, as when a contact is saved. An attribute is compared as it is.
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
| `subscribe` | `list`, `consent` | `consent` says where these people agreed, and is kept on each. Nobody is asked to confirm |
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

- **`consent` is needed as soon as somebody may be subscribed.** It is kept as the proof on each of them, so say
  where they agreed, not "import".
- **Nobody who left comes back.** They are written, not subscribed, and counted in `leftAlone`; so are suppressed
  addresses, and people who refused individual tracking.
- **An empty cell changes nothing**, an address is never changed, and no message is sent.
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
curl -s "$API/export/messages?sending=tpl_…&format=json" -H "$AUTH" -o receipts.json
curl -s "$API/export/templates?format=json" -H "$AUTH" -o templates.json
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

Every message is in one log, whatever sent it.

```bash
curl -s -X POST "$API/messages/search" -H "$AUTH" -H "$JSON" -d '{"address": "ada@example.com"}'
curl -s "$API/messages/msg_…/content" -H "$AUTH"
curl -s -X POST "$API/messages/msg_…/cancel" -H "$AUTH"
curl -s -X POST "$API/messages/msg_…/resend" -H "$AUTH"
```

| State | What it means |
| --- | --- |
| `queued` | It waits. `waitingFor` says for what: its time, a retry, the connection, its domain, the quota, its turn |
| `sending` | It is being handed to the provider |
| `accepted` | The provider has it |
| `delivered` | The recipient's server took it |
| `bounced` | The recipient's server refused it, for good (`hard`) or for now (`soft`) |
| `failed` | The provider refused it, or every retry failed. `diagnostic` has its words |
| `unknown` | It may have left: the provider gave no answer. An event settles it when one comes |
| `skipped` | It was not sent, and `reason` says why |
| `canceled` | It was withdrawn before it left |

The content is shown as it was sent, except that the links which act for the recipient lead nowhere, so that
nobody can unsubscribe or confirm in their place. It is deleted after the retention you chose, and its record
stays.

### Tests

`POST …/tests` sends a message to yourself before others get it: up to five addresses, `[Test]` before the
subject, links that work and change nothing, no place in any report. It takes a `template`, whose draft is
sent, or `content`. A signed-in person can send one to anybody, a key only to members of the project, 50 a day
in all.

`POST …/preflight` with a `content` and its `kind` says whether it could leave: the connection, the public
address of the deployment, the domain, the sender, then every check of the content.

## Connections, streams and senders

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
providers with their settings, the permissions each feature needs and the smallest policy that grants them.
`POST …/connections` adds one and checks it. The deployment must have `INLET_ENCRYPTION_KEY`: the credential is
stored encrypted, and no answer ever holds it.

| State | What it means |
| --- | --- |
| `ready` | It sends |
| `limited` | It sends, within the limits `reasons` gives, such as a sandbox |
| `paused` | By a person, until an Admin resumes it; or by the provider, until `pausedUntil` or until a check finds that it works |
| `failing` | The credential or a setting does not work |

It is checked every 15 minutes. While it is paused or failing nothing is lost: messages wait in their order.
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

### Senders

A sender has a From name and address, a reply-to address, a postal address and a brand. Its address is on one of
your sending domains. Any name works: it is encoded, so that a comma or a quote cannot break the header. A
marketing message needs a postal address. Changing a sender changes nothing that was published or waits.

## How the queue behaves

You need none of this to send. It explains what you see when something goes wrong.

**Order.** Critical messages leave first, then transactional, then service, then marketing. A tenth of the
connection's rate and of its daily quota is kept for transactional messages, so a receipt leaves within seconds
while a campaign is being sent.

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
does not, unless five in a row come over seven days or more. An out-of-office reply changes nothing. When a
recipient's server refuses mail because your domain is not authenticated, that domain is paused and nobody is
suppressed: check its DNS records. A paused domain is tried again with one message after an hour, and its other
messages say `waitingFor: domain` until that one is accepted.
