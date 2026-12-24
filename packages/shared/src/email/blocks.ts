import { z } from 'zod';
import { utf8Bytes } from '../analytics-core.js';
import { NestingTooDeepError, sanitizeDeep, sha256Hex } from '../text.js';
import { languageSchema } from './contact.js';
import { canonicalLanguage } from './language.js';
import { isWritableTest } from './tags.js';

/**
 * Content (EM-400 to EM-403): `{format, subject, preheader, blocks | html | text, plainText?}` in each
 * language, one schema for the API, MCP and the interface.
 *
 * Schemas also put content in its canonical form: lines end with `\n`, a heading or a label is one line.
 * That is what makes the way to Markdown and back exact. They refuse a shape and never a mistake: an
 * unknown tag is reported by compiling (EM-407), and a draft that has some is kept.
 */

export const CONTENT_LIMITS = {
  /** EM-409: one body as stored, and one compiled HTML part. */
  bodyBytes: 524_288,
  htmlBytes: 1_000_000,
  /** Containers inside containers, conditions included. */
  blockDepth: 12,
  subjectLength: 500,
} as const;

export interface ListItem {
  text: string;
  /** The second level, which has none below it. */
  items?: { ordered: boolean; items: string[] } | undefined;
}
export interface Button {
  label: string;
  href: string;
  /** "Do not track" (EM-252). */
  untracked?: boolean | undefined;
}
/** EM-403. Every `text` is Markdown: `**bold**`, `*italic*`, `~~strikethrough~~`, code and `[label](address)`. */
export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'text'; text: string }
  | { type: 'image'; src: string; alt: string; href?: string | undefined; untracked?: boolean | undefined }
  | ({ type: 'button' } & Button)
  | { type: 'columns'; left: Block[]; right: Block[] }
  | { type: 'callout'; blocks: Block[] }
  | { type: 'list'; ordered: boolean; items: ListItem[] }
  | { type: 'quote'; text: string }
  | { type: 'code'; code: string; language?: string | undefined }
  | { type: 'divider' }
  | { type: 'spacer'; height: number }
  | { type: 'hero'; image?: { src: string; alt: string } | undefined; title: string; text: string; button?: Button | undefined }
  /** `if` holds a test of EM-414 as written, such as `attr.plan == "pro"`. */
  | { type: 'condition'; branches: Array<{ if: string; blocks: Block[] }>; else?: Block[] | undefined }
  | { type: 'html'; html: string }
  /** A line of Markdown that is no block, such as a fence that never closes. Kept, reported, never sent. */
  | { type: 'broken'; markdown: string };

/** Every way of ending a line, as `\n`. */
export const normalizeLines = (text: string): string => text.replace(/\r\n?|[\u2028\u2029]/g, '\n');
const lines = z.string().overwrite(normalizeLines);
const oneLine = z.string().overwrite((value) => normalizeLines(value).split('\n').map((line) => line.trim()).filter(Boolean).join(' '));
/** True or absent, so that equal blocks have one form. */
const flag = <T extends { untracked?: boolean | undefined; href?: string | undefined }>(value: T): T => {
  const { untracked, href, ...rest } = value;
  return { ...rest, ...(href === undefined || href === '' ? {} : { href }), ...(untracked && href ? { untracked } : {}) } as T;
};

const buttonShape = { label: oneLine, href: oneLine, untracked: z.boolean().optional() };
const cleanButton = <T extends Button>(button: T): T => {
  const { untracked, ...rest } = button;
  return (untracked ? { ...rest, untracked } : rest) as T;
};
const blockList: z.ZodType<Block[]> = z.lazy(() => z.array(blockSchema));

/** One block. Exported so that the API's document can name it: a block holds blocks. */
export const blockSchema: z.ZodType<Block> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heading'), level: z.union([z.literal(1), z.literal(2), z.literal(3)]), text: oneLine }),
  z.object({ type: z.literal('text'), text: lines }),
  z.object({ type: z.literal('image'), src: oneLine, alt: oneLine, href: oneLine.optional(), untracked: z.boolean().optional() }).overwrite(flag),
  z.object({ type: z.literal('button'), ...buttonShape }).overwrite(cleanButton),
  z.object({ type: z.literal('columns'), left: blockList, right: blockList }),
  z.object({ type: z.literal('callout'), blocks: blockList }),
  z.object({
    type: z.literal('list'),
    ordered: z.boolean(),
    items: z.array(z.object({ text: oneLine, items: z.object({ ordered: z.boolean(), items: z.array(oneLine).min(1) }).optional() })).min(1),
  }),
  z.object({ type: z.literal('quote'), text: lines }),
  z.object({ type: z.literal('code'), code: lines, language: z.string().regex(/^[^\s`]{1,40}$/, 'One word, such as js.').optional() }),
  z.object({ type: z.literal('divider') }),
  z.object({ type: z.literal('spacer'), height: z.number().int().min(4).max(200) }),
  z.object({ type: z.literal('hero'), image: z.object({ src: oneLine, alt: oneLine }).optional(), title: oneLine, text: lines, button: z.object(buttonShape).overwrite(cleanButton).optional() }),
  z.object({
    type: z.literal('condition'),
    branches: z.array(z.object({ if: oneLine.pipe(z.string().max(1_000).refine(isWritableTest, 'Close every quote, and write no %} outside one.')), blocks: blockList })).min(1),
    else: blockList.optional(),
  }),
  z.object({ type: z.literal('html'), html: lines }),
  z.object({ type: z.literal('broken'), markdown: oneLine }),
]);

/**
 * A request's JSON may nest thousands of levels, which walking it would not survive. Bounded, and
 * freed of what PostgreSQL refuses, before anything recursive sees it.
 */
const guarded = <T extends z.ZodType>(schema: T) => z.preprocess((value, context) => {
  try {
    return sanitizeDeep(value);
  } catch (error) {
    if (!(error instanceof NestingTooDeepError)) throw error;
    context.addIssue({ code: 'custom', message: `Blocks nest at most ${CONTENT_LIMITS.blockDepth} deep.` });
    return z.NEVER;
  }
}, schema);

export const blocksSchema = guarded(z.array(blockSchema));

const editionShape = {
  subject: oneLine.pipe(z.string().max(CONTENT_LIMITS.subjectLength)).default(''),
  /** What an inbox shows after the subject. */
  preheader: oneLine.pipe(z.string().max(CONTENT_LIMITS.subjectLength)).default(''),
};
const plainShape = {
  /** EM-416: the plain part written by hand. Without it, it is derived from the body. */
  plainText: lines.optional(),
  /** The body `plainText` was written for. Set by `stampPlainText`, never by a client. */
  plainTextFor: z.string().max(64).optional(),
};
const edition = z.discriminatedUnion('format', [
  z.object({ format: z.literal('blocks'), ...editionShape, blocks: z.array(blockSchema), ...plainShape }),
  z.object({ format: z.literal('html'), ...editionShape, html: lines, ...plainShape }),
  z.object({ format: z.literal('text'), ...editionShape, text: lines }),
]).superRefine((value, context) => {
  if (Math.max(bodyBytes(value), 'plainText' in value ? utf8Bytes(value.plainText ?? '') : 0) > CONTENT_LIMITS.bodyBytes) {
    context.addIssue({ code: 'custom', path: ['blocks' in value ? 'blocks' : value.format], message: 'A body holds at most 512 KiB.' });
  }
});

/** The content in one language. */
export type Edition = z.output<typeof edition>;
export const editionSchema = guarded(edition);
/** The content in every language it is written in. The default language's edition always exists. */
export const contentSchema = z.preprocess((value, context) => {
  // `fr-ca` and `fr-CA` are one language: read as one, an edition would silently replace the other.
  const languages = Object.keys(value ?? {});
  if (new Set(languages.map((one) => canonicalLanguage(one) ?? one)).size < languages.length) context.addIssue({ code: 'custom', message: 'Two editions are in the same language.' });
  return value;
}, guarded(z.record(languageSchema, edition).refine(
  (content) => new Set(Object.values(content).map((one) => one.format)).size <= 1,
  'Every language of a content has the same format.',
)));
export type Content = Record<string, Edition>;

export const editionBody = (value: Edition): string => (value.format === 'blocks' ? JSON.stringify(value.blocks) : value.format === 'html' ? value.html : value.text);
export const bodyBytes = (value: Edition): number => utf8Bytes(editionBody(value));

const fingerprint = (value: Edition): string => sha256Hex(new TextEncoder().encode(editionBody(value))).slice(0, 16);

/**
 * EM-416: notes which body a hand-written plain part goes with. Call it on every save, with what was
 * stored before, so that pre-flight can say that the body has changed since.
 */
export function stampPlainText(next: Edition, before?: Edition): Edition {
  if (next.format === 'text') return next;
  const { plainTextFor: _, ...rest } = next;
  if (next.plainText === undefined) return rest as Edition;
  const same = before && before.format !== 'text' && before.plainText === next.plainText;
  return { ...rest, plainTextFor: (same ? before.plainTextFor : undefined) ?? fingerprint(next) } as Edition;
}

export const plainTextIsOlder = (value: Edition): boolean =>
  value.format !== 'text' && value.plainText !== undefined && value.plainTextFor !== undefined && value.plainTextFor !== fingerprint(value);
