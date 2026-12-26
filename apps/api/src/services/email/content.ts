import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { newId, sanitizeText, utf8Bytes } from '@inlet/shared';
import {
  checkContent,
  checkVariants,
  compileContent,
  completeLanguages,
  CONDITION_DEPTH_MAX,
  CONTENT_LIMITS,
  contentSchema,
  languageDirection,
  markdownToBlocks,
  MERGE_TAGS,
  RENDERER_VERSION,
  renderTemplate,
  resolveLanguage,
  stampPlainText,
  type Block,
  type Brand,
  type CheckFinding,
  type CompileContext,
  type CompiledTemplate,
  type Content,
  type ContentCheckResult,
  type ContentProblem,
  type MessageKind,
  type Sender,
  type SendingTest,
  type SendingVersion,
  type TagValue,
  type TemplateValues,
  type Variants,
} from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import {
  emailAttributeKeys,
  emailContacts,
  emailContactTags,
  emailContentVersions,
  emailLinks,
  emailLists,
  emailMedia,
  emailSenders,
  emailStreamAssignments,
  emailSubscriptions,
  type EmailDatabaseRow,
} from '../../db/schema.js';
import { canonicalJson, sha256 } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { loadBrand } from './brands.js';
import { inertLinks } from './outgoing.js';

/**
 * Content between the pure compiler of `@inlet/shared/email` and a database: what a check, a preview,
 * a template and a message are compiled with (EM-407, EM-440, EM-441), and the one function that
 * freezes a content version (EM-453, EM-222).
 */

// --- What a request says --------------------------------------------------------------------

/** One request of content, every language of it. Larger bodies are `payload_too_large`. */
export const CONTENT_BODY_LIMIT = 4 * 1024 * 1024;

/**
 * EM-400: `markdown` in place of `blocks`, in any language. A line that is no block becomes a `broken`
 * one, which is stored and reported, and never refused here (EM-407).
 */
export function readMarkdown(value: unknown, context: z.RefinementCtx): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([language, edition]) => {
    if (typeof edition !== 'object' || edition === null || typeof (edition as { markdown?: unknown }).markdown !== 'string') return [language, edition];
    const { markdown, ...rest } = edition as { markdown: string; format?: string };
    if (utf8Bytes(markdown) > CONTENT_LIMITS.bodyBytes) {
      context.addIssue({ code: 'custom', path: [language, 'markdown'], message: 'A body holds at most 512 KiB.' });
      return [language, edition];
    }
    return [language, { format: 'blocks', ...rest, blocks: markdownToBlocks(sanitizeText(markdown)).blocks }];
  }));
}
export const contentInputSchema = z.preprocess(readMarkdown, contentSchema);

/** EM-416: call it on every save of a content, with what was stored before. */
export const stampContent = (next: Content, before: Content = {}): Content =>
  Object.fromEntries(Object.entries(next).map(([language, edition]) => [language, stampPlainText(edition, Object.hasOwn(before, language) ? before[language] : undefined)]));

export const emptyContent = (language: string): Content => ({ [language]: { format: 'blocks', subject: '', preheader: '', blocks: [] } });

/** EM-451: whoever has no edition in their language reads the default one, which for an issue is its newsletter's. */
export const readIn = (database: EmailDatabaseRow, { newsletter }: Pick<SendingVersion, 'newsletter'>): EmailDatabaseRow => (newsletter ? { ...database, defaultLanguage: newsletter.defaultLanguage } : database);

// --- What it is compiled with ---------------------------------------------------------------

export const STREAM_OF_KIND = { transactional: 'transactional', confirmation: 'transactional', service: 'service', marketing: 'marketing' } as const satisfies Record<MessageKind, string>;

export interface CompileWith {
  kind: MessageKind;
  /** Without one, the default sender of the kind's stream. */
  senderId?: string | null | undefined;
  /** EM-617: in place of the sender's own name, for a follow-up of a test that it won. */
  senderName?: string | null | undefined;
  /** Without one, the sender's brand, or the look a database starts with. */
  brandId?: string | null | undefined;
  /** In place of `brandId`: a look that is not saved yet, for a preview (EM-425). */
  brand?: Brand | undefined;
  /** The `{{value.key}}` that mean something; see `TagContext`. */
  values?: 'any' | readonly string[] | undefined;
  /** EM-033, of a confirmation: the sender of its list, whose name, reply-to, postal address and brand it shows. Without one, the default of the marketing stream. */
  listSenderId?: string | null | undefined;
  /** EM-606: what `utmOf` answers for the sending. */
  linkParams?: Readonly<Record<string, string>> | undefined;
}

type Compile = Omit<CompileContext, 'language'>;

type SenderRow = typeof emailSenders.$inferSelect;

export async function defaultSender(db: Db, databaseId: string, stream: (typeof STREAM_OF_KIND)[MessageKind]): Promise<SenderRow | undefined> {
  const [row] = await db
    .select({ sender: emailSenders })
    .from(emailStreamAssignments)
    .innerJoin(emailSenders, eq(emailSenders.id, emailStreamAssignments.defaultSenderId))
    .where(and(eq(emailStreamAssignments.emailDatabaseId, databaseId), eq(emailStreamAssignments.stream, stream)))
    .limit(1);
  return row?.sender;
}

const senderById = async (db: Db, databaseId: string, id: string): Promise<SenderRow | undefined> =>
  (await db.select().from(emailSenders).where(and(eq(emailSenders.id, id), eq(emailSenders.emailDatabaseId, databaseId))).limit(1))[0];

/** Who a list writes as: its sender, or the default of the marketing stream. */
export const senderOfList = async (db: Db, databaseId: string, listSenderId: string | null | undefined): Promise<SenderRow | undefined> =>
  (listSenderId ? await senderById(db, databaseId, listSenderId) : undefined) ?? defaultSender(db, databaseId, 'marketing');

async function loadSender(db: Db, databaseId: string, { kind, senderId, senderName, listSenderId }: CompileWith): Promise<Sender & { brandId: string | null }> {
  const row = senderId ? await senderById(db, databaseId, senderId) : await defaultSender(db, databaseId, STREAM_OF_KIND[kind]);
  if (!row) throw apiError('not_found', senderId ? 'That sender does not exist.' : 'This email database has no default sender for these messages.');
  // EM-033: a confirmation leaves from the address that its stream has verified, in the name of its list. Not in
  // that of the sample sender, while marketing has none of its own.
  const list = kind === 'confirmation' ? await senderOfList(db, databaseId, listSenderId) : undefined;
  const shown = list && (!list.sample || row.sample) ? list : row;
  return { name: senderName || shown.fromName, address: row.fromAddress, replyTo: shown.replyTo, postalAddress: shown.postalAddress, brandId: shown.brandId };
}

/** The sizes of the files of the library a content shows, by the address it shows them at. */
export async function imageSizes(db: Db, databaseId: string, content: Content): Promise<Record<string, { width: number; height: number }>> {
  const byKey = new Map<string, Set<string>>();
  for (const [address, key] of JSON.stringify(content).matchAll(/https?:\/\/[^\s"'()<>\\]{1,300}?\/m\/([\w-]{43})/g)) byKey.set(key!, (byKey.get(key!) ?? new Set()).add(address));
  if (byKey.size === 0) return {};
  const rows = await db
    .select({ key: emailMedia.publicKey, width: emailMedia.width, height: emailMedia.height })
    .from(emailMedia)
    .where(and(eq(emailMedia.emailDatabaseId, databaseId), inArray(emailMedia.publicKey, [...byKey.keys()])));
  return Object.fromEntries(rows.flatMap(({ key, width, height }) => [...byKey.get(key)!].map((address) => [address, { width, height }])));
}

/** Everything `compileContent` needs beside the content and its language, as it is now. */
export async function compileContext(ctx: AppContext, db: Db, database: EmailDatabaseRow, content: Content, using: CompileWith): Promise<Compile> {
  const { brandId, ...sender } = await loadSender(db, database.id, using);
  return {
    kind: using.kind,
    sender,
    brand: using.brand ?? (await loadBrand(ctx, db, database, using.brandId, brandId)),
    images: await imageSizes(db, database.id, content),
    attributes: (await db.select({ key: emailAttributeKeys.key }).from(emailAttributeKeys).where(eq(emailAttributeKeys.emailDatabaseId, database.id))).map(({ key }) => key),
    lists: (await db.select({ key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id))).map(({ key }) => key),
    ...(using.values === undefined ? {} : { values: using.values }),
    linkParams: using.linkParams,
  };
}

/** The content rows of EM-440 for a content of this database. */
export async function checkEmailContent(ctx: AppContext, db: Db, database: EmailDatabaseRow, content: Content, using: CompileWith, readers?: Readonly<Record<string, number>>): Promise<ContentCheckResult & { sender: Sender }> {
  const context = await compileContext(ctx, db, database, content, using);
  return { ...checkContent(content, { ...context, defaultLanguage: database.defaultLanguage, readers }), sender: context.sender };
}

/** EM-617: version B whole, from what a draft's test says differs: A's content under other subjects, A's under another name, or a content of its own. */
export function variantsOf(content: Content, test: SendingTest | null): Variants | undefined {
  if (test === null) return undefined;
  if (test.what === 'content') return { b: test.b.content };
  if (test.what === 'sender_name') return { b: content, senderNameB: test.b.senderName };
  const { subjects } = test.b;
  return { b: Object.fromEntries(Object.entries(content).flatMap(([language, edition]) => (Object.hasOwn(subjects, language) && subjects[language] !== '' ? [[language, { ...edition, subject: subjects[language]! }]] : []))) };
}

/** The content rows of EM-440 for both versions of a test; `readers` are how many read each language. */
export async function checkEmailVariants(ctx: AppContext, db: Db, database: EmailDatabaseRow, content: Content, variants: Variants, using: CompileWith, readers?: Readonly<Record<string, number>>) {
  const context = await compileContext(ctx, db, database, content, using);
  const images = { ...context.images, ...(await imageSizes(db, database.id, variants.b)) };
  return { ...checkVariants(content, variants, { ...context, images, defaultLanguage: database.defaultLanguage, readers }), sender: context.sender };
}

/** EM-407: every problem with its place, `fr.blocks.0.text` being in the French edition, and `b.fr.blocks.0.text` in version B's. */
export function contentInvalid(message: string, problems: readonly (ContentProblem | (CheckFinding & { code: string }))[], language?: string) {
  return apiError('content_invalid', message, problems.map((one) => ({
    path: ['variant' in one ? one.variant : undefined, 'language' in one ? one.language : language, one.path].filter(Boolean).join('.'),
    ...(one.line === undefined ? {} : { line: one.line, column: one.column ?? 1 }),
    code: one.code,
    message: one.message,
  })));
}

/** Content that fails a check of EM-440, with each failure. */
export function notSendable(checks: ContentCheckResult['checks']) {
  const problems = checks.flatMap(({ check, findings }) => findings.filter((one) => one.status === 'failure').map((one) => ({ ...one, code: check })));
  return contentInvalid(`This content cannot be sent: ${problems.length === 1 ? 'one problem has' : `${problems.length} problems have`} to be corrected first.`, problems);
}

// --- Freezing -------------------------------------------------------------------------------

export interface FreezeInput extends CompileWith {
  /** What the messages will be, and what it is frozen for: a template, a list, later an issue or a campaign. */
  sendingKind: (typeof emailContentVersions.$inferInsert)['sendingKind'];
  sendingId: string;
  content: Content;
  /** Of a transactional template alone: what it asks to be counted, in total (EM-250). */
  tracking?: { clicks: boolean; opens: boolean } | undefined;
  /** EM-617: version B of a test, `content` being A. See `variantsOf`. */
  variants?: Variants | undefined;
  /** Of a marketing or service message: the most its sending or newsletter allows, where that is less than the email database does (EM-250). */
  strictest?: Record<'clicks' | 'opens', EmailDatabaseRow['trackClicks']> | undefined;
}
export interface FrozenContent {
  hash: string;
  /** By variant, `a` and `b`, or '' without a test. */
  compiled: Record<string, Record<string, CompiledTemplate>>;
  sender: Sender;
  senderNames: Record<string, string> | null;
}

/**
 * EM-453: the content compiled with the brand, the sender and the layout as they are now, and a hash of
 * all of it. Refused with `content_invalid` when a check of EM-440 fails, since what is frozen is sent.
 */
export async function compileForFreezing(ctx: AppContext, db: Db, database: EmailDatabaseRow, input: FreezeInput): Promise<FrozenContent> {
  const { variants, linkParams, strictest } = input;
  const { checks, sendable, templates, sender } = variants
    ? await checkEmailVariants(ctx, db, database, input.content, variants, input)
    : await checkEmailContent(ctx, db, database, input.content, input);
  if (!sendable) throw notSendable(checks);
  const senderNames = variants?.senderNameB === undefined ? null : { b: variants.senderNameB };
  // What Release 10 froze has none of the last three, and keeps its hash.
  const hash = sha256(canonicalJson({
    sendingKind: input.sendingKind, sendingId: input.sendingId, renderer: RENDERER_VERSION, defaultLanguage: database.defaultLanguage,
    compiled: templates, sender, tracking: input.tracking ?? null,
    ...(senderNames ? { senderNames } : {}),
    ...(linkParams ? { linkParams } : {}),
    ...(strictest && (strictest.clicks !== 'individual' || strictest.opens !== 'individual') ? { strictest } : {}),
  }));
  return { hash, compiled: variants ? (templates as Record<'a' | 'b', Record<string, CompiledTemplate>>) : { '': templates as Record<string, CompiledTemplate> }, sender, senderNames };
}

/** Where `email_links` keeps the image that counts opens, before the links of an edition. */
export const IMAGE_POSITION = -1;

/**
 * Stores a frozen content with its links, and answers the ID of its content version: the one there is
 * when the same was frozen before. The way in for whatever publishes or schedules: templates here,
 * confirmation messages, issues and campaigns.
 */
export async function freezeContent(ctx: AppContext, tx: Db, database: EmailDatabaseRow, input: FreezeInput): Promise<string> {
  const { hash, compiled, sender, senderNames } = await compileForFreezing(ctx, tx, database, input);
  const id = newId('emailContentVersion');
  // EM-250: a transactional template asks to be counted, in total. For other messages the settings of the email
  // database decide when they leave, and what is here can only make them stricter: `individual` does not.
  const tracking = STREAM_OF_KIND[input.kind] === 'transactional'
    ? { trackClicks: input.tracking?.clicks ? ('total' as const) : ('off' as const), trackOpens: input.tracking?.opens ? ('total' as const) : ('off' as const) }
    : { trackClicks: input.strictest?.clicks ?? ('individual' as const), trackOpens: input.strictest?.opens ?? ('individual' as const) };
  const [created] = await tx
    .insert(emailContentVersions)
    .values({
      id,
      emailDatabaseId: database.id,
      sendingKind: input.sendingKind,
      sendingId: input.sendingId,
      hash,
      rendererVersion: RENDERER_VERSION,
      defaultLanguage: database.defaultLanguage,
      compiled,
      valuesRead: [...new Set(Object.values(compiled).flatMap((editions) => Object.values(editions)).flatMap((template) => template.reads))].sort(),
      sender,
      senderNames,
      linkParams: input.linkParams ?? null,
      ...tracking,
    })
    .onConflictDoNothing({ target: [emailContentVersions.emailDatabaseId, emailContentVersions.hash] })
    .returning({ id: emailContentVersions.id });
  if (!created) {
    const [same] = await tx.select({ id: emailContentVersions.id }).from(emailContentVersions).where(and(eq(emailContentVersions.emailDatabaseId, database.id), eq(emailContentVersions.hash, hash)));
    return same!.id;
  }
  const links = Object.entries(compiled).flatMap(([variant, editions]) => Object.entries(editions).flatMap(([language, template]) => [
    // The image of EM-251, the same for everybody who reads this edition.
    ...(tracking.trackOpens === 'off' || template.html === null ? [] : [{ id: newId('emailLink'), contentVersionId: id, language, variant, position: IMAGE_POSITION, url: '', tracked: false }]),
    ...template.links.map((link, position) => ({ id: newId('emailLink'), contentVersionId: id, language, variant, position, url: link.address, tracked: link.trackable })),
  ]));
  // A statement takes 65,535 parameters, and a body may hold tens of thousands of links.
  for (let at = 0; at < links.length; at += 5_000) await tx.insert(emailLinks).values(links.slice(at, at + 5_000));
  return id;
}

// --- Values ---------------------------------------------------------------------------------

export interface ContactValues {
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  company?: string | null | undefined;
  email?: string | undefined;
  language?: string | null | undefined;
  attributes?: Readonly<Record<string, string | number | boolean>> | undefined;
  tags?: readonly string[] | undefined;
  /** Keys of the lists the contact is subscribed to. */
  lists?: readonly string[] | undefined;
}

/** A contact's fields by the names merge tags give them. */
export function contactTemplateValues(contact: ContactValues): Record<string, TagValue> {
  return {
    first_name: contact.firstName, last_name: contact.lastName, company: contact.company, email: contact.email, language: contact.language,
    ...Object.fromEntries(Object.entries(contact.attributes ?? {}).map(([key, value]) => [`attr.${key}`, value])),
    tag: contact.tags ?? [], list: contact.lists ?? [],
  };
}

/** What merge tags and conditions read of one contact, or null when the database has none by that ID. */
export async function readContactValues(db: Db, databaseId: string, contactId: string): Promise<ContactValues | null> {
  const [contact] = await db.select().from(emailContacts).where(and(eq(emailContacts.id, contactId), eq(emailContacts.emailDatabaseId, databaseId))).limit(1);
  if (!contact) return null;
  const tags = await db.select({ tag: emailContactTags.tag }).from(emailContactTags).where(eq(emailContactTags.contactId, contactId));
  const lists = await db
    .select({ key: emailLists.key })
    .from(emailSubscriptions)
    .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
    .where(and(eq(emailSubscriptions.contactId, contactId), eq(emailSubscriptions.state, 'subscribed')));
  return { ...contact, email: contact.address, tags: tags.map(({ tag }) => tag), lists: lists.map(({ key }) => key) };
}

// --- Preview --------------------------------------------------------------------------------

export const SAMPLE_CONTACT: ContactValues & { email: string } = { firstName: 'Ada', lastName: 'Lovelace', company: 'Analytical Engines', email: 'ada@example.com' };

export interface PreviewInput extends CompileWith {
  /** A content to compile now, or the templates of a published version, which are what is sent. */
  source: { content: Content } | { compiled: Record<string, CompiledTemplate>; sender: Sender; defaultLanguage: string };
  language?: string | undefined;
  contactId?: string | undefined;
  contact?: ContactValues | undefined;
  /** By key: `{ order: 'A7' }` fills `{{value.order}}`. */
  given: Readonly<Record<string, string | number | boolean>>;
  /** What `{{list_name}}` shows: the list of a confirmation. Left out, the first of the database. */
  listName?: string | undefined;
}

/** EM-441: one message as a reader gets it, by the compiler and the renderer that send. */
export async function previewContent(ctx: AppContext, database: EmailDatabaseRow, input: PreviewInput) {
  const contact = input.contactId ? await readContactValues(ctx.db, database.id, input.contactId) : (input.contact ?? SAMPLE_CONTACT);
  if (contact === null) throw apiError('not_found', 'That contact does not exist.');
  const wanted = input.language ?? contact.language ?? database.defaultLanguage;

  let template: CompiledTemplate;
  let sender: Sender;
  if ('compiled' in input.source) {
    const { compiled } = input.source;
    template = compiled[resolveLanguage(wanted, Object.keys(compiled), input.source.defaultLanguage)]!;
    sender = input.source.sender;
  } else {
    const { content } = input.source;
    // An edition asked for by its name shows while it is being written. A reader gets the complete ones only (EM-452).
    const language = input.language !== undefined && Object.hasOwn(content, input.language) ? input.language : resolveLanguage(wanted, completeLanguages(content), database.defaultLanguage);
    const edition = Object.hasOwn(content, language) ? content[language]! : undefined;
    if (!edition) throw contentInvalid(`There is no edition in ${language}, the default language.`, [], language);
    const context = await compileContext(ctx, ctx.db, database, content, input);
    const compiled = compileContent(edition, { ...context, language });
    if (!compiled.ok) throw contentInvalid('This content has problems to correct before it can be shown.', compiled.problems, language);
    template = compiled.template;
    sender = context.sender;
  }

  const [list] = await ctx.db.select({ name: emailLists.name }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id)).orderBy(asc(emailLists.createdAt)).limit(1);
  const values: TemplateValues = {
    ...contactTemplateValues({ ...contact, email: contact.email ?? SAMPLE_CONTACT.email, language: contact.language ?? template.language }),
    ...Object.fromEntries(Object.entries(input.given).map(([key, value]) => [`value.${key}`, value])),
    list_name: input.listName ?? list?.name ?? 'Newsletter',
    ...inertLinks(),
  };
  const rendered = renderTemplate(template, values);
  if (!rendered.ok) throw contentInvalid('This message cannot be rendered with these values.', rendered.problems);
  return {
    language: template.language,
    direction: languageDirection(template.language),
    from: { name: sender.name, address: sender.address, replyTo: sender.replyTo },
    ...rendered.message,
    emptyValues: template.withoutFallback.filter((ref) => values[ref] === undefined || values[ref] === null || values[ref] === ''),
  };
}

// --- Reference ------------------------------------------------------------------------------

/** Every block with its one form in Markdown (EM-403, Appendix A). A test reads each and compares. */
export const BLOCK_REFERENCE: readonly { markdown: string; block: Block }[] = [
  { markdown: '## Title', block: { type: 'heading', level: 2, text: 'Title' } },
  { markdown: 'A **bold**, *italic*, ~~struck~~ or `code` word, and a [link](https://example.com).', block: { type: 'text', text: 'A **bold**, *italic*, ~~struck~~ or `code` word, and a [link](https://example.com).' } },
  { markdown: '![A harbour at dawn](https://example.com/harbour.png)', block: { type: 'image', src: 'https://example.com/harbour.png', alt: 'A harbour at dawn' } },
  { markdown: '[CTA: Open the app -> https://example.com]', block: { type: 'button', label: 'Open the app', href: 'https://example.com' } },
  { markdown: ':::columns\nLeft\n+++\nRight\n:::', block: { type: 'columns', left: [{ type: 'text', text: 'Left' }], right: [{ type: 'text', text: 'Right' }] } },
  { markdown: ':::callout\nWorth noticing\n:::', block: { type: 'callout', blocks: [{ type: 'text', text: 'Worth noticing' }] } },
  { markdown: '- One\n  - Below it\n- Two', block: { type: 'list', ordered: false, items: [{ text: 'One', items: { ordered: false, items: ['Below it'] } }, { text: 'Two' }] } },
  { markdown: '> Somebody said this', block: { type: 'quote', text: 'Somebody said this' } },
  { markdown: '```js\nconst a = 1;\n```', block: { type: 'code', code: 'const a = 1;', language: 'js' } },
  { markdown: '---', block: { type: 'divider' } },
  { markdown: ':::spacer 24', block: { type: 'spacer', height: 24 } },
  {
    markdown: ':::hero\n![](https://example.com/hero.png)\n\n# Title\n\nA sentence\n\n[CTA: Label -> https://example.com]\n:::',
    block: { type: 'hero', image: { src: 'https://example.com/hero.png', alt: '' }, title: 'Title', text: 'A sentence', button: { label: 'Label', href: 'https://example.com' } },
  },
  {
    markdown: '{% if attr.plan == "pro" %}\nFor Pro\n{% else %}\nFor everyone else\n{% endif %}',
    block: { type: 'condition', branches: [{ if: 'attr.plan == "pro"', blocks: [{ type: 'text', text: 'For Pro' }] }], else: [{ type: 'text', text: 'For everyone else' }] },
  },
  { markdown: ':::html\n<p style="color:#555555">Safe HTML</p>\n:::', block: { type: 'html', html: '<p style="color:#555555">Safe HTML</p>' } },
];

/** EM-410, EM-414: what content can hold, with the database's own attributes and lists. */
export async function contentReference(db: Db, databaseId: string) {
  const attributes = await db
    .select({ key: emailAttributeKeys.key, types: emailAttributeKeys.observedTypes })
    .from(emailAttributeKeys)
    .where(eq(emailAttributeKeys.emailDatabaseId, databaseId))
    .orderBy(asc(emailAttributeKeys.key));
  const lists = await db.select({ key: emailLists.key, name: emailLists.name }).from(emailLists).where(eq(emailLists.emailDatabaseId, databaseId)).orderBy(asc(emailLists.key));
  return {
    formats: [
      { format: 'blocks' as const, description: 'Blocks, or `markdown`: laid out with the brand and a footer, with a plain-text part derived from it. The default.' },
      { format: 'text' as const, description: 'Plain text and a footer.' },
      { format: 'html' as const, description: 'Your own HTML as written, without a layout or a footer. A marketing message must hold {{unsubscribe_url}} or {{preferences_url}} and {{postal_address}}.' },
    ],
    blocks: BLOCK_REFERENCE.map(({ markdown, block }) => ({ type: block.type, markdown, block })),
    tags: [
      ...Object.entries(MERGE_TAGS).map(([name, { description, kinds }]) => ({ tag: `{{${name}}}`, description, kinds: [...kinds] })),
      { tag: '{{value.key}}', description: 'A value given by the request that sends', kinds: ['transactional' as const] },
      ...attributes.map(({ key, types }) => ({ tag: `{{attr.${key}}}`, description: `An attribute of the contact (${types.join(' or ')})`, kinds: ['transactional' as const, 'service' as const, 'marketing' as const, 'confirmation' as const] })),
    ],
    fallback: '{{first_name | "there"}}',
    conditions: {
      example: '{% if tag == "vip" and attr.orders >= 10 %}…{% elif list == "beta" %}…{% else %}…{% endif %}',
      operators: ['==', '!=', '>', '>=', '<', '<=', 'contains', 'not contains', 'in', 'not in'],
      joinedBy: ['and', 'or', 'not', '( )'],
      reads: 'Any merge tag that is not a link, `tag` (the tags of the contact) and `list` (the keys of the lists it is subscribed to). A name alone tests that it has a value.',
      depth: CONDITION_DEPTH_MAX,
    },
    lists,
    limits: { bodyBytes: CONTENT_LIMITS.bodyBytes, htmlBytes: CONTENT_LIMITS.htmlBytes, subjectLength: CONTENT_LIMITS.subjectLength, blockDepth: CONTENT_LIMITS.blockDepth },
  };
}
