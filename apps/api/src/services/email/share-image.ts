import sharp from 'sharp';
import { brandPalette, escapeHtml, RADIUS_PX, type Brand, type Palette } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { canonicalJson, sha256 } from '../../lib/crypto.js';
import { Lru } from '../../lib/lru.js';
import { openMedia } from './media.js';

/**
 * The sharing image of a public page and the icon of a newsletter without one of its own (EM-469): the colours of the brand, its logo and the title. They are drawn here from
 * parts: rectangles whose colours were checked, the logo out of the media library, and words that are text to the renderer, escaped. Nothing names a file or an address, so nothing is fetched.
 *
 * Each is kept by the hash of what it shows, so another title or colour is another image. Two are drawn at once, and few may wait: visitors ask for them.
 */

const [WIDTH, HEIGHT, MARGIN] = [1200, 630, 80];
const ICON = 180;

export type Drawing = {
  /** Known without drawing it. */
  hash: string;
  /** Null when too many wait already. */
  png: () => Promise<Buffer | null>;
};

/** Some 40 KB each. */
const drawn = new Lru<string, Promise<Buffer>>(200);
const [AT_ONCE, WAITING_MOST] = [2, 20];
let running = 0;
const waiting: (() => void)[] = [];

function drawing(subject: unknown, draw: () => Promise<Buffer>): Drawing {
  const hash = sha256(canonicalJson(subject));
  return {
    hash,
    png: async () => {
      const known = drawn.get(hash);
      if (known) return known;
      if (running >= AT_ONCE && waiting.length >= WAITING_MOST) return null;
      const made = (async () => {
        if (running < AT_ONCE) running += 1;
        else await new Promise<void>((resolve) => void waiting.push(resolve));
        try {
          return await draw();
        } finally {
          const next = waiting.shift();
          if (next) next();
          else running -= 1;
        }
      })();
      // The promise is kept, so that all who ask at once wait for one drawing.
      drawn.set(hash, made);
      made.catch(() => drawn.delete(hash));
      return made;
    },
  };
}

/**
 * What the fonts of the server can write. ponytail: a title in Chinese, Japanese or Korean is left off, since their fonts would add some 90 MB to the image of the server
 * (`fonts-noto-cjk`); the logo and the colours stand alone. So are pictures in a title.
 */
const UNWRITTEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
/** Nothing that a person would see: marks without a form, and the braille cell without a dot. The renderer refuses a text of these. */
const isBlank = (text: string): boolean => !/[\p{L}\p{N}\p{P}\p{S}]/u.test(text.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ''));
const cleaned = (text: string): string => text.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u200D\uFE0F\u20E3]/gu, '').replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]+/gu, ' ').replace(/\s+/g, ' ').trim();
const writable = (text: string): string => (UNWRITTEN.test(text) || isBlank(cleaned(text)) ? '' : cleaned(text));
/** By its first letter, as a browser finds the direction of a line. */
const isRtl = (text: string): boolean => /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(/\p{L}/u.exec(text)?.[0] ?? '');

const FONTS: Record<Brand['typeface'], string> = { sans: 'Noto Sans, sans-serif', serif: 'Noto Serif, Noto Naskh Arabic, serif', mono: 'Noto Sans Mono, monospace' };

type Written = { input: Buffer; width: number; height: number };
/** The words of a team as a picture of them, as large as fits in the box. No alignment is named: the renderer begins each line where its script does. */
async function write(text: string, { typeface, color, sizes, width, height }: { typeface: Brand['typeface']; color: string; sizes: readonly number[]; width: number; height: number }): Promise<Written> {
  for (const size of sizes) {
    const { data, info } = await sharp({ text: { text: `<span foreground="${color}">${escapeHtml(text)}</span>`, font: `${FONTS[typeface]} Bold ${size}`, width, wrap: 'word-char', dpi: 72, rgba: true } }).png().toBuffer({ resolveWithObject: true });
    if (info.width <= width && info.height <= height) return { input: data, width: info.width, height: info.height };
  }
  const { data, info } = await sharp({ text: { text: `<span foreground="${color}">${escapeHtml(text)}</span>`, font: FONTS[typeface], width, height, rgba: true } }).png().toBuffer({ resolveWithObject: true });
  return { input: data, width: info.width, height: info.height };
}

/** Out of the media library by its key, and from nowhere else: its files were drawn anew when they were uploaded. */
async function logoOf(ctx: AppContext, brand: Brand): Promise<Written | null> {
  const key = brand.logo && /\/m\/([\w-]{43})$/.exec(brand.logo.url)?.[1];
  const file = key ? await openMedia(ctx, key) : null;
  if (!file) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of file.stream) chunks.push(chunk as Buffer);
  const { data, info } = await sharp(Buffer.concat(chunks), { limitInputPixels: 50_000_000 }).resize({ width: 560, height: 96, fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
  return { input: data, width: info.width, height: info.height };
}

const canvas = (width: number, height: number, inside: string): Buffer => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${inside}</svg>`);
const colours = ({ surface, accent, text }: Palette): string => `<rect width="100%" height="100%" fill="${surface}"/><rect y="${HEIGHT - 28}" width="100%" height="28" fill="${accent}"/><rect x="${MARGIN}" y="196" width="${WIDTH - 2 * MARGIN}" height="2" fill="${text}" fill-opacity="0.16"/>`;

/** EM-469: 1200 by 630, in the light colours of the brand. */
export function shareImage(ctx: AppContext, brand: Brand, title: string): Drawing {
  const { name, logo, light, typeface } = brand;
  const said = writable(title.length > 200 ? `${title.slice(0, 199)}…` : title);
  return drawing(['share', 1, name, logo?.url ?? null, light, typeface, said], async () => {
    const palette = brandPalette(light);
    const words = { typeface, color: palette.text, width: WIDTH - 2 * MARGIN };
    const rtl = isRtl(said || name);
    const left = (width: number): number => (rtl ? WIDTH - MARGIN - width : MARGIN);
    const head = (await logoOf(ctx, brand)) ?? (writable(name) ? await write(writable(name), { ...words, sizes: [40, 30], height: 96 }) : null);
    const body = said ? await write(said, { ...words, sizes: [80, 66, 54, 44], height: 300 }) : null;
    return sharp(canvas(WIDTH, HEIGHT, colours(palette)))
      .composite([...(head ? [{ input: head.input, left: left(head.width), top: 132 - Math.round(head.height / 2) }] : []), ...(body ? [{ input: body.input, left: left(body.width), top: 246 }] : [])])
      .png().toBuffer();
  });
}

/** The first letter of the brand on its colour, where it has no icon of its own. */
export function iconImage(brand: Brand): Drawing {
  const { name, light, typeface, cornerRadius } = brand;
  const letter = [...writable(name)].find((one) => /[\p{L}\p{N}]/u.test(one))?.toUpperCase() ?? '';
  return drawing(['icon', 1, letter, light.accent, typeface, cornerRadius], async () => {
    const { accent, onAccent } = brandPalette(light);
    const mark = letter ? await write(letter, { typeface, color: onAccent, sizes: [112, 90], width: ICON, height: ICON }) : null;
    return sharp(canvas(ICON, ICON, `<rect width="100%" height="100%" rx="${RADIUS_PX[cornerRadius] * 2.5}" fill="${accent}"/>`))
      .composite(mark ? [{ input: mark.input, left: Math.round((ICON - mark.width) / 2), top: Math.round((ICON - mark.height) / 2) }] : []).png().toBuffer();
  });
}
