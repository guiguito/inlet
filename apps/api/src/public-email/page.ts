import { createHash } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { brandPalette, escapeHtml, fillWords, FONT_STACK, languageDirection, RADIUS_PX, type Brand, type Palette, type WordsLanguage } from '@inlet/shared/email';
import { sha256 } from '../lib/crypto.js';

/**
 * The shell of the public pages (EM-046): plain HTML from the server, with no script, no cookie, no storage and
 * nothing from a third party. What follows is what every page of `/e/` has in common.
 */

// --- HTML --------------------------------------------------------------------------

/** Text that is HTML already. Everything else a template is given is escaped. */
export class Html {
  constructor(readonly text: string) {}
}
type Piece = Html | string | number | null | false | readonly Piece[];
const write = (piece: Piece): string =>
  piece === null || piece === false ? '' : piece instanceof Html ? piece.text : Array.isArray(piece) ? piece.map(write).join('') : escapeHtml(String(piece));

export const html = (strings: TemplateStringsArray, ...pieces: Piece[]): Html => new Html(strings.reduce((out, part, index) => out + part + (index < pieces.length ? write(pieces[index]!) : ''), ''));

/** One of Inlet's sentences around what others wrote, whose direction stays its own (EM-450). */
export const say = (words: string, values: Record<string, string> = {}): Html =>
  new Html(fillWords(escapeHtml(words), Object.fromEntries(Object.entries(values).map(([name, value]) => [name, `<bdi>${escapeHtml(value)}</bdi>`]))));

// --- Style ---------------------------------------------------------------------------

const colours = (palette: Palette): string =>
  `--accent:${palette.accent};--on-accent:${palette.onAccent};--background:${palette.background};--surface:${palette.surface};--text:${palette.text};--link:${palette.link};--soft:${palette.soft};--on-soft:${palette.onSoft};--border:${palette.border};--muted:${palette.muted}`;

/**
 * The brand as it is now (EM-453), in light and dark. Logical sides throughout, so that Arabic needs no other sheet.
 * Text stands on the surface in the colour `brandPalette` made readable there, and never paler.
 */
function style(brand: Brand): string {
  const radius = RADIUS_PX[brand.cornerRadius];
  return `:root{color-scheme:light dark;${colours(brandPalette(brand.light))}}
@media (prefers-color-scheme:dark){:root{${colours(brandPalette(brand.dark))}}}
*{box-sizing:border-box}
body{margin:0;background:var(--background);color:var(--text);font:16px/1.55 ${FONT_STACK[brand.typeface]};-webkit-text-size-adjust:100%;overflow-wrap:anywhere}
.page{max-width:35rem;margin:0 auto;padding:2.5rem 1rem 3rem}
header{margin:0 .25rem 1.25rem;text-align:${brand.headerAlign};color:var(--muted);font-weight:600}
header img{display:inline-block;height:40px;width:auto;max-width:100%;vertical-align:middle}
main{background:var(--surface);border:1px solid var(--border);border-radius:${radius}px;padding:2rem}
h1{margin:0;font-size:1.5rem;line-height:1.25;letter-spacing:-.01em;text-wrap:balance}
h2,legend{margin:0;padding:0;font-size:1rem;line-height:1.4;font-weight:650}
p{margin:.75rem 0 0}
form{margin:1.5rem 0 0}
fieldset{margin:1.75rem 0 0;padding:1.75rem 0 0;border:0;border-top:1px solid var(--border);min-width:0}
legend{float:inline-start;width:100%;padding-bottom:.625rem}
legend~*{clear:both}
.note{font-size:.9375rem}
.choices{display:grid;gap:.25rem}
.choice{display:grid;grid-template-columns:1.25rem 1fr;gap:0 .75rem;align-items:start;padding:.625rem 0;min-height:2.75rem;cursor:pointer}
.choice input{width:1.25rem;height:1.25rem;margin:.15rem 0 0;accent-color:var(--link)}
.choice b{font-weight:600}
.choice small{display:block;font-size:.875rem;line-height:1.45}
.field{display:block}
.field+.field{margin-top:1rem}
.field span{display:block;font-weight:600;font-size:.9375rem}
.field input,.field select{display:block;width:100%;min-height:2.75rem;margin-top:.375rem;padding:.5rem .75rem;font:inherit;color:var(--text);background:var(--surface);border:1px solid color-mix(in srgb,var(--text) 80%,var(--surface));border-radius:${Math.min(radius, 8)}px}
button{display:inline-block;min-height:2.75rem;padding:.625rem 1.25rem;font:inherit;font-weight:600;line-height:1.3;color:var(--on-accent);background:var(--accent);border:1px solid var(--accent);border-radius:${Math.min(radius, 12)}px;cursor:pointer}
button.quiet{color:var(--text);background:var(--surface);border-color:color-mix(in srgb,var(--text) 80%,var(--surface))}
button:hover{text-decoration:underline;text-underline-offset:.2em}
:focus-visible{outline:3px solid var(--link);outline-offset:2px}
a{color:var(--link);text-underline-offset:.2em}
.end{margin-top:1.75rem}
.end>a{display:inline-block;padding:.625rem 0}
.text{white-space:pre-wrap}
.status{margin:1.25rem 0 0;padding:.875rem 1rem;background:var(--soft);color:var(--on-soft);border-radius:${Math.min(radius, 8)}px;font-weight:600}
.apart{margin-top:1.75rem;padding-top:1.75rem;border-top:1px solid var(--border)}
@media (max-width:480px){.page{padding:1.25rem .75rem 2rem}main{padding:1.5rem 1.25rem}form.wide button{width:100%}}`;
}

// --- The page --------------------------------------------------------------------------

export type Page = {
  status?: number;
  language: WordsLanguage;
  brand: Brand;
  title: string;
  body: Html;
  /** More of the sheet, for the pages of newsletters. */
  css?: string;
  /** Search engines may list it (EM-469). No page with a token in its address. */
  index?: boolean;
  /** Who may frame it, as `frameHeaders` says: it is then laid out for a frame, without its header and its card. */
  frame?: Record<string, string>;
  /** The one script of a page, allowed by its hash. The page works without it. */
  script?: string;
  /** More of its head: what search engines and sites that show a link read (EM-469). */
  head?: Html;
  /** Beside the brand, at the top. */
  bar?: Html;
  /** The address of an icon, where the brand has none. */
  icon?: string;
  /** It shows an article: the pictures of the team, from wherever they are, and the styles on its elements. */
  article?: boolean;
  /** It is the same for everybody who asks in that language, and may be kept as long as it is asked for again each time. */
  shared?: boolean;
};

const hashOf = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

const sheetOf = ({ brand, css }: Page): string => style(brand) + (css ?? '');
/** The whole page as HTML: what `send` answers, and what a preview of the interface shows. */
export function documentOf(page: Page): Html {
  const { brand, language, title, index = false, frame, script } = page;
  return html`<!doctype html>
<html lang="${language}" dir="${languageDirection(language)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${index ? null : new Html('<meta name="robots" content="noindex,nofollow">\n')}<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${title} · ${brand.name}</title>
${brand.icon || page.icon ? html`<link rel="icon" href="${brand.icon ?? page.icon!}">` : html`<link rel="icon" href="data:,">`}
${page.head ? html`${page.head}
` : null}<style>${new Html(sheetOf(page))}</style>
</head>
<body>
<div class="page">
${frame ? null : html`<header>${brand.logo ? html`<img src="${brand.logo.url}" alt="${brand.logo.alt || brand.name}">` : html`<bdi>${brand.name}</bdi>`}${page.bar ?? null}</header>
`}<main>
${page.body}
</main>
</div>
${script ? html`<script>${new Html(script)}</script>
` : null}</body>
</html>
`;
}

/**
 * Sent with everything that keeps a page with a token in its address to itself: never stored, listed, framed or
 * named to another site, and able to load only its own style and the logo of its brand.
 */
export function send(reply: FastifyReply, page: Page): FastifyReply {
  const { brand, language, index = false, frame, script, article = false } = page;
  const sheet = sheetOf(page);
  const logo = brand.logo ? new URL(brand.logo.url).origin : null;
  const icon = brand.icon ? new URL(brand.icon).origin : null;
  const images = article ? 'https: http:' : [...new Set([logo, icon, page.icon ? "'self'" : null].filter((one) => one !== null))].join(' ');
  const document = documentOf(page);
  guarded(reply);
  if (index) reply.removeHeader('x-robots-tag');
  if (frame) reply.removeHeader('x-frame-options');
  const known = page.shared === true && fresh(reply, sha256(document.text));
  if (page.shared) reply.header('vary', 'accept-language');
  // What a frame may be in is a policy of its own there, and one part of this one here.
  const { 'content-security-policy': ancestors = "frame-ancestors 'none'", ...framing } = frame ?? {};
  return reply
    .headers(framing)
    .code(known ? 304 : (page.status ?? 200))
    .type('text/html; charset=utf-8')
    .header('content-security-policy', `default-src 'none'; style-src ${hashOf(sheet)};${article ? " style-src-attr 'unsafe-inline';" : ''}${script ? ` script-src ${hashOf(script)};` : ''}${article && script ? " connect-src 'self';" : ''} img-src data: ${images}; form-action 'self'; base-uri 'none'; ${ancestors}`)
    .header('content-language', language)
    .send(known ? undefined : document.text);
}

/** On every answer under `/e/`, a redirect and an image included. */
export const guarded = (reply: FastifyReply): FastifyReply =>
  reply
    .header('cache-control', 'no-store, no-cache, must-revalidate, private')
    .header('referrer-policy', 'no-referrer')
    .header('x-robots-tag', 'noindex, nofollow')
    .header('x-content-type-options', 'nosniff')
    .header('x-frame-options', 'DENY');

/**
 * What anybody may read and keep, a cache between us included, on one condition: to ask again each time, which costs an empty answer while it is the same. So what is corrected or
 * made private stops showing at the next visit, and each visit is counted. True when the asker has it already, to be answered `304`.
 */
export function fresh(reply: FastifyReply, hash: string): boolean {
  const tag = `"${hash.slice(0, 32)}"`;
  reply.header('cache-control', 'public, no-cache').header('etag', tag);
  // A proxy that compresses makes it a weak one.
  return (reply.request.headers['if-none-match'] ?? '').split(',').some((one) => one.trim().replace(/^W\//, '') === tag);
}
