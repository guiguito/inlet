import { execFile } from 'node:child_process';
import sharp, { type Metadata } from 'sharp';
import { LIMITS } from '@inlet/shared';
import { ApiError, apiError } from '../../lib/errors.js';
import { isAnimatedContainer } from '../../lib/images.js';

/**
 * EM-430: an uploaded file as it is stored and served. Beside `lib/images.ts` and not in it, because
 * mail needs other formats: Outlook shows no WebP, a drawing must become pixels, and an animated GIF
 * keeps its frames. The format is read from the content, never from the name or the declared type, and
 * what is stored is written by our encoder, or for an animated GIF rebuilt from its blocks that show
 * something, so no metadata survives.
 */

export type MediaImage = { data: Buffer; mediaType: 'image/png' | 'image/jpeg' | 'image/gif'; width: number; height: number };

const MAX_WIDTH = 1_200;
const MAX_PIXELS = LIMITS.attachmentMaxPixels;
/** What WebP allows. libvips writes row by row: 39 KB of PNG, one pixel wide and 20 million long, held a thread for 25 seconds. */
const MAX_SIDE = 16_383;
/** Every frame of an animation decoded: what showing it costs a reader. */
const MAX_ANIMATED_PIXELS = 20 * MAX_PIXELS;
const JPEG_QUALITY = 85;

const unsupported = (message: string) => apiError('unsupported_image_format', message);
const tooManyPixels = () => apiError('image_too_many_pixels', `An image may be at most ${MAX_PIXELS / 1_000_000} megapixels, and ${MAX_SIDE.toLocaleString('en')} pixels on a side.`);
const unreadable = () => unsupported('That file is not a readable image.');
const oversized = (width: number, height: number) => width * height > MAX_PIXELS || Math.max(width, height) > MAX_SIDE;
const ACCEPTED = 'Send a PNG, JPEG, WebP, GIF or SVG image.';

export async function processMedia(source: Buffer): Promise<MediaImage> {
  if (source.length === 0) throw apiError('upload_failed', 'The uploaded file is empty.');
  if (source.length > LIMITS.imageMaxSourceBytes) throw apiError('file_too_large', `A file may be at most ${LIMITS.imageMaxSourceBytes / (1024 * 1024)} MB.`);
  // Known by its first bytes before anything decodes it: libvips would accept many formats more.
  const format = rasterFormat(source);
  if (format === null) return drawSvg(source);

  const { hasAlpha } = await readHeader(source, format);
  if (isAnimatedContainer(source, format)) throw apiError('animated_image_rejected', 'Only a GIF may be animated. Mail clients show nothing else that moves.');
  if (format === 'gif') {
    const gif = cleanGif(source);
    if (gif === null) throw unreadable();
    if (gif.frames > 1) {
      // The size of the screen it declares, which is what a mail client lays out: libvips shrinks it to the frames.
      const { pixels, width, height } = gif;
      if (width === 0 || height === 0) throw unreadable();
      if (oversized(width, height)) throw tooManyPixels();
      if (pixels > MAX_ANIMATED_PIXELS) throw apiError('image_too_many_pixels', 'This animation is too large. Shorten it, or make it smaller.');
      await sharp(gif.data, { failOn: 'error', limitInputPixels: MAX_PIXELS }).resize(16).raw().toBuffer().catch(() => { throw unreadable(); });
      return { data: gif.data, mediaType: 'image/gif', width, height };
    }
  }
  // Turned as its EXIF says before that tag is dropped with the rest.
  const image = sharp(source, { failOn: 'error', limitInputPixels: MAX_PIXELS }).rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true });
  const asJpeg = format === 'jpeg' || (format === 'webp' && !hasAlpha);
  const { data, info } = await (asJpeg ? image.jpeg({ quality: JPEG_QUALITY }) : image.png()).toBuffer({ resolveWithObject: true }).catch(() => { throw unreadable(); });
  return { data, mediaType: asJpeg ? 'image/jpeg' : 'image/png', width: info.width, height: info.height };
}

type RasterFormat = 'png' | 'jpeg' | 'gif' | 'webp';

function rasterFormat(source: Buffer): RasterFormat | null {
  const starts = (text: string, at = 0) => source.subarray(at, at + text.length).equals(Buffer.from(text, 'latin1'));
  if (starts('\x89PNG\r\n\x1a\n')) return 'png';
  if (starts('\xff\xd8\xff')) return 'jpeg';
  if (starts('GIF87a') || starts('GIF89a')) return 'gif';
  return starts('RIFF') && starts('WEBP', 8) ? 'webp' : null;
}

/** The dimensions a header claims, checked before a pixel is decoded. */
async function readHeader(source: Buffer, format: RasterFormat): Promise<{ width: number; height: number; hasAlpha: boolean }> {
  let metadata: Metadata;
  try {
    metadata = await sharp(source, { failOn: 'error', limitInputPixels: false }).metadata();
  } catch {
    throw unreadable();
  }
  const { width = 0, height = 0 } = metadata;
  if (metadata.format !== format || width <= 0 || height <= 0) throw unreadable();
  if (oversized(width, height)) throw tooManyPixels();
  return { width, height, hasAlpha: metadata.hasAlpha ?? false };
}

// --- Animated GIF ---------------------------------------------------------------------------

/**
 * The same animation without its metadata: header, colours, timings, frames and how often it repeats
 * are copied; comments, texts, XMP and whatever follows the end are not. Null when it is no GIF.
 * `pixels` counts every frame at the size of the screen, or at its own when it claims a larger one.
 */
export function cleanGif(source: Buffer): { data: Buffer; frames: number; pixels: number; width: number; height: number } | null {
  const kept: Buffer[] = [];
  let at = 0;
  const take = (length: number): Buffer => {
    if (at + length > source.length) throw new RangeError('truncated');
    at += length;
    return source.subarray(at - length, at);
  };
  /** Data in blocks that each begin with their length, up to an empty one. */
  const blocks = (): Buffer => {
    const start = at;
    for (let length = take(1)[0]!; length > 0; length = take(1)[0]!) take(length);
    return source.subarray(start, at);
  };
  const colours = (packed: number) => (packed & 0x80 ? take(3 * 2 ** ((packed & 7) + 1)) : Buffer.alloc(0));
  let frames = 0;
  let pixels = 0;
  try {
    const screen = take(13);
    kept.push(screen, colours(screen[10]!));
    for (;;) {
      const kind = take(1)[0];
      if (kind === 0x3b) break;
      if (kind === 0x2c) {
        const frame = take(9);
        kept.push(Buffer.from([kind]), frame, colours(frame[8]!), take(1), blocks());
        frames += 1;
        pixels += Math.max(screen.readUInt16LE(6) * screen.readUInt16LE(8), frame.readUInt16LE(4) * frame.readUInt16LE(6));
      } else if (kind === 0x21) {
        const label = take(1)[0]!;
        const data = blocks();
        if (label === 0xf9) kept.push(Buffer.from([kind, label]), data);
        // The number of repetitions, and only that: 03 01, two bytes, 00.
        if (label === 0xff && /^\x0b(?:NETSCAPE2\.0|ANIMEXTS1\.0)\x03\x01/.test(data.toString('latin1', 0, 14))) {
          kept.push(Buffer.from([kind, label]), data.subarray(0, 16), Buffer.from([0]));
        }
      } else return null;
    }
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  return { data: Buffer.concat([...kept, Buffer.from([0x3b])]), frames, pixels, width: source.readUInt16LE(6), height: source.readUInt16LE(8) };
}

// --- SVG ------------------------------------------------------------------------------------

const EMBEDDED_MAX = 100;
const DRAW_TIMEOUT_MS = 10_000;

/**
 * Draws to PNG in a process of its own. A few megabytes of paths keep librsvg busy for a quarter of a
 * minute, and neither it nor libvips can be interrupted in the middle, so the process is killed: here it
 * would hold a thread every other image and password check waits for. It gets no environment, and so no secret.
 * A few hundred bytes of nested groups fill two gigabytes on the way: on Linux it asks to be the first
 * the kernel ends when memory runs out, in place of the API.
 *
 * A drawing has no size in pixels, and most logos declare a small one: drawn at twice that, it is sharp
 * on the screens people read mail on.
 */
const DRAW = `
import { writeFileSync } from 'node:fs';
try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {}
const { default: sharp } = await import(process.argv[1]);
const [maxWidth, maxPixels, maxSide] = process.argv.slice(2).map(Number);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const svg = Buffer.concat(chunks);
const { width, height } = await sharp(svg, { limitInputPixels: false }).metadata();
const scale = Math.min(2, maxWidth / width);
if (!(72 * scale >= 1) || width * scale * height * scale > maxPixels || height * scale > maxSide) process.exit(3);
const png = await sharp(svg, { density: 72 * scale, limitInputPixels: 2 * maxPixels }).resize({ width: maxWidth, withoutEnlargement: true }).png().toBuffer();
process.stdout.write(png);
`;

/** One at a time, so that costly drawings queue instead of taking every processor, and not without end: each holds a request. */
const QUEUE_MAX = 20;
let queued = 0;
let drawing: Promise<unknown> = Promise.resolve();

async function drawSvg(source: Buffer): Promise<MediaImage> {
  const svg = await checkSvg(source);
  if (queued >= QUEUE_MAX) throw new ApiError('rate_limit_exceeded', 'Many SVG files are being drawn. Send this one again in a minute.', undefined, { retryAfterSeconds: 30 });
  queued += 1;
  const next = drawing.then(() => draw(svg)).finally(() => { queued -= 1; });
  drawing = next.catch(() => undefined);
  const data = await next;
  // The width and height of a PNG are at a fixed place of its header.
  return { data, mediaType: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

function draw(svg: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--input-type=module', '-e', DRAW, import.meta.resolve('sharp'), String(MAX_WIDTH), String(MAX_PIXELS), String(MAX_SIDE)],
      { encoding: 'buffer', env: {}, timeout: DRAW_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * MAX_PIXELS },
      (error, stdout) => {
        if (!error) return stdout.length > 24 ? resolve(stdout) : reject(unreadable());
        if (error.code === 3) return reject(tooManyPixels());
        // Ended by a signal: ours after ten seconds, or the kernel's for want of memory.
        reject(error.signal ? unsupported('This SVG takes too long to draw. Export it as a PNG instead.') : unreadable());
      },
    );
    // A process that ended before reading it all: its exit says why.
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(svg);
  });
}

/**
 * The drawing alone, from its root element, once it is known to stand by itself. librsvg opens no file
 * and no address for a drawing given as bytes; refusing them here says so, instead of drawing without.
 */
async function checkSvg(source: Buffer): Promise<string> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(source);
  } catch {
    throw unsupported(ACCEPTED);
  }
  // What stands before the root goes: the declaration of another encoding, a style sheet, a DOCTYPE.
  for (;;) {
    text = text.trimStart();
    const close = text.startsWith('<?') ? '?>' : text.startsWith('<!--') ? '-->' : /^<!doctype/i.test(text) ? '>' : null;
    if (close === null) break;
    const end = text.indexOf(close);
    if (end === -1) throw unsupported(ACCEPTED);
    if (close === '>' && text.slice(0, end).includes('[')) throw unsupported('This SVG declares entities, which are not read. Save it again as plain SVG.');
    text = text.slice(end + close.length);
  }
  if (!/^<(?:[\w.-]+:)?svg[\s/>]/.test(text)) throw unsupported(ACCEPTED);

  // The server has no font of the author's, and often none, and draws no HTML: the words would be missing from the picture.
  if (/<(?:[\w.-]+:)?(?:text|foreignObject)[\s/>]/.test(text)) throw unsupported('This SVG holds text, and its font is not on this server. Convert the text to outlines, or export a PNG.');
  if (/@import|url\((?!\s*(?:["']\s*)?#)/i.test(text)) throw elsewhere();
  let pixels = 0;
  let embedded = 0;
  // Where a link leads is no matter here: a picture of it has none.
  for (const [, quoted] of text.replace(/<(?:[\w.-]+:)?a\s[^<>]*>/g, '<a>').matchAll(/href\s*=\s*("[^"]*"|'[^']*')/g)) {
    const target = quoted!.slice(1, -1).trim();
    if (target === '' || target.startsWith('#')) continue;
    // The two formats that are drawn, being what they say. Nothing but base64, so that what is measured here is
    // what the renderer reads: it takes a percent sign for an escape, and Node.js skips it.
    const data = /^data:image\/(png|jpe?g);base64,/.exec(target);
    const encoded = target.slice(data?.[0].length);
    if (!data || /[^A-Za-z0-9+/=\s]/.test(encoded)) throw elsewhere();
    const image = Buffer.from(encoded, 'base64');
    const format = data[1] === 'png' ? 'png' : 'jpeg';
    if (rasterFormat(image) !== format) throw elsewhere();
    const { width, height } = await readHeader(image, format);
    pixels += width * height;
    embedded += 1;
    if (pixels > MAX_PIXELS || embedded > EMBEDDED_MAX) throw tooManyPixels();
  }
  return text;
}

const elsewhere = () => unsupported('This SVG refers to a file outside it, or embeds one that is not a PNG or JPEG. Embed it as one of these, or export a PNG.');
