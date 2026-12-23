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
