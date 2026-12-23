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
