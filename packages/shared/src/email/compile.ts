import type { Block, Edition } from './blocks.js';
import { CONTENT_LIMITS } from './blocks.js';
import { BRAND_LINKS, brandPalette, FONT_STACK, RADIUS_PX, type Brand, type Palette, type Sender } from './brand.js';
import { compileHtml, UNKNOWN_RATIO, WIDTH } from './html.js';
import { compileAddress, compileInline, compilePlain, compilePlainText, type Compiled, type InlineContext } from './inline.js';
import { languageDirection, resolveLanguage } from './language.js';
import { escapeHtml, imageParts, linkParts, type LinkBook } from './links.js';
import { assemble, FOOTER_LINE, FOOTER_START, largestBytes, testRefs, walkParts, type Part } from './parts.js';
import { RENDERER_VERSION, type CompiledTemplate } from './render.js';
import { CONDITION_DEPTH_MAX, MERGE_TAGS, parseBlockTest, type ContentProblem, type TagContext, type Test } from './tags.js';
import { wordsFor } from './words.js';

/**
 * Content to a compiled template (EM-404, EM-407). The preview, pre-flight, the transactional route
 * and the worker all come through here, so what is checked is what is sent. It is deterministic.
 */

export interface CompileContext extends TagContext {
  /** The language of the edition, for `lang`, `dir` and Inlet's own words. */
  language: string;
  brand: Brand;
  sender: Sender;
  /** Natural sizes of images by address, for those the media library knows: an image is never enlarged. */
  images?: Readonly<Record<string, { width: number; height: number }>> | undefined;
  /** EM-606: added to the links of the content, in every format. Not to those of the brand, in the footer. */
  linkParams?: Readonly<Record<string, string>> | undefined;
}

export interface CompiledContent {
  template: CompiledTemplate;
  /** The text a reader sees of the body alone, derived from it and without the footer: for the checks. */
  body: Part[];
  /** Its HTML alone, without the layout and the footer: for the reader and the feed (EM-468). Null in the `text` format. */
  article: Part[] | null;
  images: ImageUse;
}
export type CompileResult = ({ ok: true } & CompiledContent) | { ok: false; problems: ContentProblem[] };

/** What the check of images needs (EM-440). */
export interface ImageUse {
  count: number;
  withoutAlt: number;
  /** Their estimated height in a message 600 pixels wide. */
  height: number;
}

/** Past this many, an author has enough to do, and a hostile body costs no more. */
const PROBLEMS_MAX = 100;
class Enough extends Error {}

const PADDING = 32;

/** From an array, since a body holds more items than a call takes arguments. */
const joinAll = (pieces: ReadonlyArray<string | readonly Part[]>): Part[] => assemble(pieces.flat() as Part[]);
const join = (...pieces: Array<string | readonly Part[]>): Part[] => joinAll(pieces);

interface BlockContext extends InlineContext {
  brand: Brand;
  palette: Palette;
  images: CompileContext['images'];
  use: ImageUse;
  rtl: boolean;
  /** The width a block has, in pixels: Outlook reads no percentage of a fluid parent. */
  width: number;
  /** Containers that hold columns or a hero already, where neither fits again. */
  inColumns: boolean;
  /** Conditions around this block. */
  depth: number;
  level: number;
}

export function compileContent(edition: Edition, context: CompileContext): CompileResult {
  const problems: ContentProblem[] = [];
  const seen = new Set<string>();
  const report = (problem: ContentProblem): void => {
    // A subject is compiled as a header and as a title: one mistake in it is one problem.
    const key = `${problem.path}:${problem.line}:${problem.column}:${problem.code}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push(problem);
    if (problems.length >= PROBLEMS_MAX) throw new Enough();
  };
  try {
    const built = build(edition, context, report);
    if (built.template.html && largestBytes(built.template.html) > CONTENT_LIMITS.htmlBytes) {
      report({ code: 'html_too_large', path: edition.format, message: 'The compiled message is over 1 MB. Shorten it.' });
    }
    if (problems.length === 0) return { ok: true, ...built };
  } catch (error) {
    if (!(error instanceof Enough)) throw error;
  }
  return { ok: false, problems };
}

function build(edition: Edition, context: CompileContext, report: LinkBook['report']): CompiledContent {
  const book: LinkBook = { links: [], params: context.linkParams, report };
  const plain = { tags: context, book };
  const palette = brandPalette(context.brand.light);
  const use: ImageUse = { count: 0, withoutAlt: 0, height: 0 };
  const inline: InlineContext = {
    ...plain,
    linkStyle: ` class="i-ln" style="color:${palette.link};text-decoration:underline"`,
    codeStyle: ` style="font-family:${FONT_STACK.mono};font-size:0.9em"`,
  };
  const block: BlockContext = {
    ...inline, brand: context.brand, palette, images: context.images, use, rtl: languageDirection(context.language) === 'rtl',
    width: WIDTH - 2 * PADDING, inColumns: false, depth: 0, level: 1,
  };

  let html: Part[] | null = null;
  let article: Part[] | null = null;
  let text: Part[];
  let seen: Part[];
  if (edition.format === 'blocks') {
    const body = compileBlocks(edition.blocks, 'blocks', block);
    const foot = footer(context, palette);
    seen = body.text;
    article = body.html;
    html = layout(edition, context, body.html, foot.html, plain);
    text = join(edition.plainText === undefined ? body.text : join(compilePlainText(edition.plainText, 'plainText', plain), '\n\n'), foot.text);
  } else if (edition.format === 'text') {
    seen = compilePlainText(edition.text, 'text', plain);
    text = join(seen, '\n\n', footer(context, palette).text);
  } else {
    const compiled = compileHtml(edition.html, 'html', inline, 'document');
    article = html = compiled.html;
    seen = compiled.text;
    use.count = compiled.images;
    use.withoutAlt = compiled.withoutAlt;
    use.height = compiled.height;
    text = edition.plainText === undefined ? compiled.text : compilePlainText(edition.plainText, 'plainText', plain);
  }
  const subject = compilePlain(edition.subject, 'subject', plain, 'text');
  const preheader = compilePlain(edition.preheader, 'preheader', plain, 'text');

  const reads = new Set<string>();
  const covered = new Map<string, boolean>();
  for (const part of walkParts([...subject, ...preheader, ...(html ?? []), ...text])) {
    if ('if' in part) for (const [test] of part.if) for (const ref of testRefs(test)) reads.add(ref);
    const ref = 'value' in part ? part.value : 'address' in part ? part.address : null;
    if (ref === null) continue;
    reads.add(ref);
    covered.set(ref, (covered.get(ref) ?? true) && 'fallback' in part);
  }
  const constants: Record<string, string> = { sender_name: context.sender.name, postal_address: context.sender.postalAddress ?? '' };
  const given = (ref: string): boolean => MERGE_TAGS[ref]?.link === true || ref === 'list_name';
  return {
    template: {
      renderer: RENDERER_VERSION, kind: context.kind, language: context.language, format: edition.format,
      subject, preheader, html, text, links: book.links, constants,
      reads: [...reads].filter((ref) => !Object.hasOwn(constants, ref)).sort(),
      withoutFallback: [...covered].filter(([ref, has]) => !has && !Object.hasOwn(constants, ref) && !given(ref)).map(([ref]) => ref).sort(),
    },
    body: seen,
    article,
    images: use,
  };
}

// --- Blocks -------------------------------------------------------------------------------

const TABLE = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';
const HEADING = { 1: { size: 28, line: 1.25 }, 2: { size: 22, line: 1.3 }, 3: { size: 18, line: 1.4 } } as const;

/** Each block ends its own space, so that a branch nobody sees leaves none. */
function compileBlocks(blocks: readonly Block[], path: string, context: BlockContext): Compiled {
  if (context.level > CONTENT_LIMITS.blockDepth) {
    context.book.report({ code: 'nesting_too_deep', path, message: `Blocks nest at most ${CONTENT_LIMITS.blockDepth} deep.` });
    return { html: [], text: [] };
  }
  const compiled = blocks.map((block, index) => compileBlock(block, `${path}.${index}`, context));
  return { html: joinAll(compiled.map((one) => one.html)), text: joinAll(compiled.map((one) => one.text)) };
}

function compileBlock(block: Block, path: string, context: BlockContext): Compiled {
  const { palette, brand, book } = context;
  const inside = { ...context, level: context.level + 1 };
  const inline = (text: string, key: string): Compiled => compileInline(text, `${path}.${key}`, context, context.depth);
  const misplaced = (message: string) => book.report({ code: 'block_place', path, message });

  switch (block.type) {
    case 'heading': {
      const text = inline(block.text, 'text');
      const { size, line } = HEADING[block.level];
      return {
        html: join(`<h${block.level} style="margin:0 0 12px;font-size:${size}px;line-height:${line};font-weight:700">`, text.html, `</h${block.level}>\n`),
        text: join(`${'#'.repeat(block.level)} `, text.text, '\n\n'),
      };
    }
    case 'text': {
      const text = inline(block.text, 'text');
      return { html: join('<p style="margin:0 0 16px">', text.html, '</p>\n'), text: join(text.text, '\n\n') };
    }
    case 'image': {
      const image = compileImage(block, path, context);
      if (block.href === undefined) return { html: join('<div style="margin:0 0 16px">', image.html, '</div>\n'), text: block.alt === '' ? [] : join(image.text, '\n\n') };
      const link = linkParts(compileAddress(block.href, `${path}.href`, context, 'link'), book, block.untracked === true, () => ({ path: `${path}.href` }));
      return {
        html: join('<div style="margin:0 0 16px"><a', link.html, ' style="text-decoration:none">', image.html, '</a></div>\n'),
        text: join(image.text, link.text(block.alt === '' ? '' : ' (', block.alt === '' ? '' : ')'), '\n\n'),
      };
    }
    case 'button': {
      const button = compileButton(block, path, context);
      return { html: join(`${TABLE}><tr><td style="padding:4px 0 20px">`, button.html, '</td></tr></table>\n'), text: join(button.text, '\n\n') };
    }
    case 'columns': {
      if (context.inColumns) misplaced('Columns cannot stand inside columns: they would be too narrow to read.');
      const gap = 24;
      const width = Math.floor((context.width - gap) / 2);
      const column = { ...inside, width, inColumns: true };
      const left = compileBlocks(block.left, `${path}.left`, column);
      const right = compileBlocks(block.right, `${path}.right`, column);
      // Two inline blocks side by side where there is room, one under the other on a phone, without a media query.
      const cell = (content: Part[]) => join(`<div class="i-co" style="display:inline-block;width:100%;max-width:${width}px;vertical-align:top;font-size:16px">`, content, '</div>');
      return {
        html: join(
          `<div style="font-size:0;margin:0 0 4px"><!--[if mso]>${TABLE}><tr><td width="${width}" valign="top"><![endif]-->`, cell(left.html),
          `<!--[if mso]></td><td width="${gap}"></td><td width="${width}" valign="top"><![endif]--><!--[if !mso]><!--><span style="display:inline-block;width:${gap}px"></span><!--<![endif]-->`, cell(right.html),
          '<!--[if mso]></td></tr></table><![endif]--></div>\n',
        ),
        text: join(left.text, right.text),
      };
    }
    case 'callout': {
      const width = context.width - 40;
      const soft = {
        ...inside, width, palette: { ...palette, text: palette.onSoft, link: palette.linkOnSoft },
        linkStyle: ` class="i-ls" style="color:${palette.linkOnSoft};text-decoration:underline"`,
      };
      const body = compileBlocks(block.blocks, `${path}.blocks`, soft);
      return {
        html: join(
          `${TABLE} style="border-collapse:separate"><tr><td class="i-so" style="background-color:${palette.soft};color:${palette.onSoft};border-radius:${RADIUS_PX[brand.cornerRadius]}px;padding:20px 20px 4px">`,
          body.html, '</td></tr></table>', spacer(16),
        ),
        text: body.text,
      };
    }
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const side = context.rtl ? 'right' : 'left';
      const list = `margin:0;padding:0;padding-${side}:24px`;
      const html: Array<string | Part[]> = [`<${tag} style="${list};margin-bottom:16px">`];
      const text: Array<string | Part[]> = [];
      block.items.forEach((item, index) => {
        const one = inline(item.text, `items.${index}.text`);
        html.push('<li style="margin:0 0 6px">', one.html);
        text.push(block.ordered ? `${index + 1}. ` : '- ', one.text, '\n');
        if (item.items) {
          const inner = item.items.ordered ? 'ol' : 'ul';
          html.push(`<${inner} style="${list};margin-top:6px">`);
          item.items.items.forEach((nested, at) => {
            const two = inline(nested, `items.${index}.items.items.${at}`);
            html.push('<li style="margin:0 0 6px">', two.html, '</li>');
            text.push('   ', item.items!.ordered ? `${at + 1}. ` : '- ', two.text, '\n');
          });
          html.push(`</${inner}>`);
        }
        html.push('</li>');
      });
      return { html: join(joinAll(html), `</${tag}>\n`), text: join(joinAll(text), '\n') };
    }
    case 'quote': {
      const text = inline(block.text, 'text');
      const quoted = (parts: Part[]): Part[] => parts.map((part) => (typeof part === 'string' ? part.replace(/\n/g, '\n> ')
        : 'if' in part ? { if: part.if.map(([test, branch]): [Test, Part[]] => [test, quoted(branch)]), else: quoted(part.else) } : part));
      const side = context.rtl ? 'right' : 'left';
      return {
        html: join(`<blockquote class="i-br" style="margin:0 0 16px;padding:0;padding-${side}:16px;border:0 solid ${palette.border};border-${side}-width:4px">`, text.html, '</blockquote>\n'),
        text: join('> ', quoted(text.text), '\n\n'),
      };
    }
    case 'code': {
      const code = compilePlain(block.code, `${path}.code`, context, 'html');
      return {
        html: join(
          `${TABLE} style="border-collapse:separate"><tr><td class="i-so" dir="ltr" align="left" style="background-color:${palette.soft};color:${palette.onSoft};border-radius:${RADIUS_PX[brand.cornerRadius]}px;padding:14px 16px"><pre style="margin:0;font-family:${FONT_STACK.mono};font-size:14px;line-height:1.5;white-space:pre-wrap;word-break:break-word">`,
          code, '</pre></td></tr></table>', spacer(16),
        ),
        text: join(compilePlain(block.code, `${path}.code`, context, 'text'), '\n\n'),
      };
    }
    case 'divider':
      return { html: [`<hr class="i-br" style="border:0 solid ${palette.border};border-top-width:1px;margin:8px 0 24px">\n`], text: ['----------\n\n'] };
    case 'spacer':
      return { html: [spacer(block.height)], text: [] };
    case 'hero': {
      if (context.inColumns) misplaced('A hero cannot stand inside columns: use an image, a heading and a button.');
      const html: Array<string | Part[]> = [`${TABLE}><tr><td align="center" style="padding:0 0 20px;text-align:center">`];
      const text: Array<string | Part[]> = [];
      if (block.image) {
        const image = compileImage(block.image, `${path}.image`, context);
        html.push('<div style="margin:0 0 20px">', image.html, '</div>');
        if (block.image.alt !== '') text.push(image.text, '\n\n');
      }
      if (block.title !== '') {
        const title = inline(block.title, 'title');
        html.push('<h1 style="margin:0 0 12px;font-size:32px;line-height:1.2;font-weight:700">', title.html, '</h1>');
        text.push('# ', title.text, '\n\n');
      }
      if (block.text !== '') {
        const body = inline(block.text, 'text');
        html.push('<p style="margin:0 0 20px">', body.html, '</p>');
        text.push(body.text, '\n\n');
      }
      if (block.button) {
        const button = compileButton(block.button, `${path}.button`, context);
        html.push(button.html);
        text.push(button.text, '\n\n');
      }
      return { html: join(...html, '</td></tr></table>\n'), text: join(...text) };
    }
    case 'condition': {
      const depth = context.depth + 1;
      if (depth === CONDITION_DEPTH_MAX + 1) book.report({ code: 'nesting_too_deep', path, message: `Conditions nest at most ${CONDITION_DEPTH_MAX} deep.` });
      const branches = block.branches.map((branch, index) => ({
        test: parseBlockTest(branch.if, `${path}.branches.${index}.if`, context.tags, book.report) ?? { op: 'and' as const, tests: [] },
        body: compileBlocks(branch.blocks, `${path}.branches.${index}.blocks`, { ...inside, depth }),
      }));
      const otherwise = compileBlocks(block.else ?? [], `${path}.else`, { ...inside, depth });
      const part = (key: 'html' | 'text'): Part[] => [{ if: branches.map(({ test, body }): [Test, Part[]] => [test, body[key]]), else: otherwise[key] }];
      return { html: part('html'), text: part('text') };
    }
    case 'html': {
      const compiled = compileHtml(block.html, `${path}.html`, context, 'block', context.depth);
      context.use.count += compiled.images;
      context.use.withoutAlt += compiled.withoutAlt;
      context.use.height += compiled.height;
      return { html: join('<div style="margin:0 0 16px">', compiled.html, '</div>\n'), text: compiled.text };
    }
    case 'broken':
      book.report({ code: 'unknown_block', path, message: `${JSON.stringify(block.markdown.slice(0, 60))} is not a block. Correct it in the Markdown view, or remove it.` });
      return { html: [], text: [] };
  }
}

const spacer = (height: number): string => `<div style="height:${height}px;line-height:${height}px;font-size:1px">&nbsp;</div>\n`;

function compileImage(image: { src: string; alt: string }, path: string, context: BlockContext): Compiled {
  const size = context.images && Object.hasOwn(context.images, image.src) ? context.images[image.src] : undefined;
  const width = Math.min(context.width, size?.width ?? context.width);
  context.use.count += 1;
  if (image.alt === '') context.use.withoutAlt += 1;
  context.use.height += size ? (size.height * width) / size.width : width * UNKNOWN_RATIO;
  const src = imageParts(compileAddress(image.src, `${path}.src`, context, 'image'), context.book, () => ({ path: `${path}.src` }));
  return {
    html: join('<img', src, ' alt="', compilePlain(image.alt, `${path}.alt`, context, 'html'), `" width="${width}" style="display:inline-block;width:100%;max-width:${width}px;height:auto;border:0;vertical-align:top;border-radius:${Math.min(8, RADIUS_PX[context.brand.cornerRadius])}px">`),
    text: compilePlain(image.alt, `${path}.alt`, context, 'text'),
  };
}

function compileButton(button: { label: string; href: string; untracked?: boolean | undefined }, path: string, context: BlockContext): Compiled {
  const { palette, brand } = context;
  const link = linkParts(compileAddress(button.href, `${path}.href`, context, 'link'), context.book, button.untracked === true, () => ({ path: `${path}.href` }));
  const radius = RADIUS_PX[brand.cornerRadius];
  return {
    html: join(
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;display:inline-table"><tr><td class="i-bt" align="center" bgcolor="${palette.accent}" style="background-color:${palette.accent};border-radius:${radius}px;mso-padding-alt:12px 24px"><a`,
      link.html, ` class="i-bl" style="display:inline-block;padding:12px 24px;color:${palette.onAccent};font-weight:600;line-height:1.4;text-decoration:none;border-radius:${radius}px">`,
      compilePlain(button.label, `${path}.label`, context, 'html'), '</a></td></tr></table>',
    ),
    text: join(compilePlain(button.label, `${path}.label`, context, 'text'), link.text(': ', '')),
  };
}

// --- Layout -------------------------------------------------------------------------------

/** Follows the preheader, so that an inbox does not go on with the first words of the body. */
const PREHEADER_PADDING = '&#847;&zwnj;&nbsp;'.repeat(80);

/** Every colour again for a dark screen: by the standard query, and by the marks Outlook.com leaves. */
function darkStyles(palette: Palette): string {
  const rules: Array<[string, string]> = [
    ['i-bg', `background-color:${palette.background}`], ['i-sf', `background-color:${palette.surface}`], ['i-sf', `color:${palette.text}`],
    ['i-ln', `color:${palette.link}`], ['i-so', `background-color:${palette.soft}`], ['i-so', `color:${palette.onSoft}`], ['i-ls', `color:${palette.linkOnSoft}`],
    ['i-br', `border-color:${palette.border}`], ['i-bt', `background-color:${palette.accent}`], ['i-bl', `color:${palette.onAccent}`], ['i-mu', `color:${palette.muted}`],
  ];
  const dark = rules.map(([name, rule]) => `.${name}{${rule}!important}`).join('');
  const outlook = rules.map(([name, rule]) => `[data-ogs${rule.startsWith('background') ? 'b' : 'c'}] .${name}{${rule}!important}`).join('');
  return `@media (prefers-color-scheme:dark){${dark}}${outlook}`;
}

/** What an article made of blocks needs of its page: the colours of a dark screen, and columns one under the other on a phone. */
export const articleStyle = (brand: Brand): string => `${darkStyles(brandPalette(brand.dark))}@media (max-width:480px){.i-co{max-width:100%!important}}`;

function layout(edition: Edition, context: CompileContext, body: Part[], foot: Part[], plain: Pick<InlineContext, 'tags' | 'book'>): Part[] {
  const { brand, language } = context;
  const light = brandPalette(brand.light);
  const lang = escapeHtml(language);
  const dir = languageDirection(language);
  const align = brand.headerAlign === 'center' ? 'center' : dir === 'rtl' ? 'right' : 'left';
  const subject = compilePlain(edition.subject, 'subject', plain, 'html');
  const preheader = compilePlain(edition.preheader, 'preheader', plain, 'html');
  const header = brand.logo
    ? `<img src="${escapeHtml(brand.logo.url)}" alt="${escapeHtml(brand.logo.alt || brand.name)}" height="40" style="display:inline-block;height:40px;width:auto;max-width:100%;border:0">`
    : `<strong style="font-size:18px">${escapeHtml(brand.name)}</strong>`;
  return join(
    `<!doctype html>\n<html lang="${lang}" dir="${dir}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<meta name="color-scheme" content="light dark">\n<meta name="supported-color-schemes" content="light dark">\n<title>`,
    subject,
    `</title>\n<style>:root{color-scheme:light dark;supported-color-schemes:light dark}${darkStyles(brandPalette(brand.dark))}@media (max-width:480px){.i-pd{padding:24px 20px!important}.i-co{max-width:100%!important}}</style>\n</head>\n`,
    `<body class="i-bg" style="margin:0;padding:0;background-color:${light.background}">\n`,
    ...(edition.preheader === '' ? [] : [`<div style="display:none;max-height:0;overflow:hidden;mso-hide:all" lang="${lang}" dir="${dir}">`, preheader, `${PREHEADER_PADDING}</div>\n`]),
    `<div role="article" aria-roledescription="email" aria-label="`, subject, `" lang="${lang}" dir="${dir}">\n`,
    `${TABLE} class="i-bg" style="background-color:${light.background}"><tr><td align="center" style="padding:24px 12px">\n`,
    `<!--[if mso]><table role="presentation" width="${WIDTH}" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->\n`,
    `${TABLE} dir="${dir}" style="max-width:${WIDTH}px;margin:0 auto;border-collapse:separate">\n`,
    `<tr><td class="i-sf i-pd" align="${dir === 'rtl' ? 'right' : 'left'}" style="background-color:${light.surface};color:${light.text};border-radius:${RADIUS_PX[brand.cornerRadius]}px;padding:32px ${PADDING}px 16px;font-family:${FONT_STACK[brand.typeface]};font-size:16px;line-height:1.6;word-break:break-word">\n`,
    `<div style="margin:0 0 24px;text-align:${align}">${header}</div>\n`, body, '</td></tr>\n',
    `<tr>${FOOTER_START} align="${align}" style="color:${light.muted};padding:20px ${PADDING}px;font-family:${FONT_STACK[brand.typeface]};font-size:13px;line-height:1.6;text-align:${align};word-break:break-word">\n`, foot, '</td></tr>\n',
    '</table>\n<!--[if mso]></td></tr></table><![endif]-->\n</td></tr></table>\n</div>\n</body>\n</html>\n',
  );
}

/**
 * The end of a message: why it came and how to stop it, as its stream requires (EM-040, EM-077,
 * EM-245). A transactional message and a confirmation say who writes and nothing else.
 */
function footer(context: CompileContext, palette: Palette): Compiled {
  const { brand, sender, kind } = context;
  const { language: wordsLanguage, words } = wordsFor(context.language);
  const bulk = kind === 'marketing' || kind === 'service';
  const html: Part[][] = [];
  const text: Part[][] = [];
  /** A line of Inlet's, which may be in another language than the message, or one of the team's, in any script. */
  const say = (line: string, ours = true): void => {
    const around = !ours ? ' dir="auto"' : wordsLanguage === context.language ? '' : ` lang="${wordsLanguage}" dir="${languageDirection(wordsLanguage)}"`;
    html.push([`<span${around}>${escapeHtml(line).replace(/\n/g, '<br>')}</span>`]);
    text.push([line]);
  };
  const link = (label: string, before: string, href: Part[], after: string): Part[] =>
    join(before, '<a', href, ` class="i-mu" style="color:${palette.muted};text-decoration:underline">${escapeHtml(label)}</a>`, after);
  const own = (ref: string): Part[] => [{ address: ref, in: 'html', before: ' href="', after: '"' }];

  if (bulk) {
    const note = brand.footerText[resolveLanguage(context.language, Object.keys(brand.footerText), Object.keys(brand.footerText)[0] ?? '')];
    if (note) say(note, false);
    if (brand.links.length > 0) {
      const names = brand.links.map((one) => ({ name: BRAND_LINKS[one.kind] ?? words.footer.website, url: one.url }));
      html.push(join(...names.map((one, index) => link(one.name, index === 0 ? '' : ' &middot; ', [` href="${escapeHtml(one.url)}"`], ''))));
      text.push([names.map((one) => `${one.name}: ${one.url}`).join('\n')]);
    }
    if (kind === 'marketing') {
      const [before, after] = words.footer.whySubscribed.split('{list}') as [string, string];
      html.push(join(escapeHtml(before), [{ value: 'list_name', as: 'html' }], escapeHtml(after)));
      text.push(join(before, [{ value: 'list_name', as: 'text' }], after));
    } else say(words.footer.whyService.replace('{sender}', () => sender.name));
  }
  if (sender.postalAddress) say(`${sender.name}\n${sender.postalAddress}`, false);
  else say(sender.name, false);
  if (bulk) {
    html.push(join(
      ...(kind === 'marketing' ? [link(words.footer.unsubscribe, '', own('unsubscribe_url'), ' &middot; ')] : []),
      link(words.footer.preferences, '', own('preferences_url'), ''),
    ));
    text.push(join(
      ...(kind === 'marketing' ? [`${words.footer.unsubscribe}: `, [{ address: 'unsubscribe_url', in: 'text', before: '', after: '\n' }] as Part[]] : []),
      `${words.footer.preferences}: `, [{ address: 'preferences_url', in: 'text', before: '', after: '' }],
    ));
  }
  if (brand.sentWithInlet) say(words.footer.sentWithInlet);
  return {
    html: join(...html.map((line) => join(FOOTER_LINE, line, '</p>\n'))),
    text: join('-- \n', ...text.map((line, index) => join(line, index === text.length - 1 ? '\n' : '\n\n'))),
  };
}
