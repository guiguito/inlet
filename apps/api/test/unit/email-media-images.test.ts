import http from 'node:http';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { cleanGif, processMedia } from '../../src/services/email/media-images.js';
import { animatedPng, animatedWebp, jpeg, notAnImage, oversizedPixels, png, webp } from '../setup/images.js';

/** EM-430: what an upload becomes, and what is refused. Each hostile file is a way such a service has been attacked. */

const svg = (body: string, attributes = 'width="100" height="50"') =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attributes}>${body}</svg>`);
const refusal = (source: Buffer) => processMedia(source).then(() => 'accepted', (error: { code: string; message: string }) => `${error.code}: ${error.message}`);
const frames = (count: number, width = 40, height = 30) =>
  sharp(Buffer.alloc(width * height * count * 3).map((_, i) => (i * 37 + Math.floor(i / (width * height * 3)) * 90) % 256), { raw: { width, height: height * count, channels: 3, pageHeight: height } })
    .gif({ loop: 0, delay: Array<number>(count).fill(80) })
    .toBuffer();

/** A black PNG of any size, in a few kilobytes: libvips would refuse to write one this long. */
function blankPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

describe('raster images', () => {
  it('keeps PNG and JPEG, turns WebP into the one that suits it, and makes nothing wider than 1,200 pixels', async () => {
    expect(await processMedia(await png(2_400, 600))).toMatchObject({ mediaType: 'image/png', width: 1_200, height: 300 });
    expect(await processMedia(await jpeg(300, 200))).toMatchObject({ mediaType: 'image/jpeg', width: 300, height: 200 });
    expect((await processMedia(await webp())).mediaType).toBe('image/jpeg');
    const transparent = await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } } }).webp().toBuffer();
    const kept = await processMedia(transparent);
    expect(kept.mediaType).toBe('image/png');
    expect((await sharp(kept.data).metadata()).hasAlpha).toBe(true);
  });

  it('drops metadata and what hides after the image, and turns a photo the way it was taken', async () => {
    const photo = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } })
      .withExif({ IFD0: { Copyright: 'SECRET-OWNER' }, IFD3: { GPSLatitude: '48/1 23/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const { data, width, height } = await processMedia(Buffer.concat([photo, Buffer.from('<script>alert(1)</script>')]));
    expect([width, height]).toEqual([20, 40]);
    const metadata = await sharp(data).metadata();
    expect([metadata.exif, metadata.xmp, metadata.icc, metadata.orientation]).toEqual([undefined, undefined, undefined, undefined]);
    expect(data.includes('SECRET-OWNER') || data.includes('<script>')).toBe(false);
  });

  it('refuses what is no image, too many pixels, and animations but GIF', async () => {
    expect(await refusal(notAnImage())).toContain('unsupported_image_format');
    expect(await refusal(Buffer.alloc(0))).toContain('unsupported_image_format');
    expect(await refusal(await oversizedPixels())).toContain('image_too_many_pixels');
    // A header that claims 50,000 by 50,000 costs nothing: it is refused before a pixel is decoded.
    const bomb = Buffer.from(await png(10, 10));
    bomb.writeUInt32BE(50_000, 16);
    bomb.writeUInt32BE(50_000, 20);
    expect(await refusal(bomb)).toMatch(/image_too_many_pixels|unsupported_image_format/);
    expect(await refusal(animatedPng())).toContain('animated_image_rejected');
    expect(await refusal(await animatedWebp())).toContain('animated_image_rejected');
    expect(await refusal((await png()).subarray(0, 400))).toContain('unsupported_image_format');
    const tiff = await sharp(await png(10, 10)).tiff().toBuffer();
    expect(await refusal(tiff)).toContain('unsupported_image_format');
    expect(await refusal(Buffer.from('%PDF-1.4\n<svg></svg>'))).toContain('unsupported_image_format');
  });
});

describe('sizes made to keep a thread busy', () => {
  it('refuses an image one pixel wide and millions long: 39 KB that took the encoder 25 seconds', async () => {
    const started = Date.now();
    for (const [width, height] of [[1, 20_000_000], [20_000_000, 1], [10, 2_500_000]] as const) expect(await refusal(blankPng(width, height))).toContain('image_too_many_pixels');
    expect(await refusal(svg('<rect width="9" height="9"/>', 'width="1200" height="17000"'))).toContain('image_too_many_pixels');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await processMedia(blankPng(600, 16_000))).toMatchObject({ width: 600, height: 16_000 });
  });
});

describe('GIF', () => {
  it('keeps an animation frame for frame, without its comments, its XMP and what follows its end', async () => {
    const source = await frames(3);
    const text = (value: string) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value), Buffer.from([0])]);
    const at = source.indexOf(Buffer.from([0x21, 0xf9]));
    const loaded = Buffer.concat([
      source.subarray(0, at),
      Buffer.from([0x21, 0xfe]), text('SECRET comment'),
      Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('XMP DataXMP'), text('<x:xmpmeta>SECRET</x:xmpmeta>'),
      source.subarray(at),
      Buffer.from('<script>SECRET</script>'),
    ]);
    const result = await processMedia(loaded);
    expect(result).toMatchObject({ mediaType: 'image/gif', width: 40, height: 30 });
    expect(result.data.includes('SECRET')).toBe(false);
    const [before, after] = [await sharp(source, { animated: true }).metadata(), await sharp(result.data, { animated: true }).metadata()];
    expect([after.pages, after.delay, after.loop]).toEqual([before.pages, before.delay, before.loop]);
    expect(await sharp(result.data, { animated: true }).raw().toBuffer()).toEqual(await sharp(source, { animated: true }).raw().toBuffer());
  });

  it('stores one that does not move as PNG, and refuses a broken or an endless one', async () => {
    expect((await processMedia(await sharp(await png(30, 30)).gif().toBuffer())).mediaType).toBe('image/png');
    const source = await frames(3);
    expect(cleanGif(source.subarray(0, source.length - 40))).toBeNull();
    expect(await refusal(source.subarray(0, source.length - 40))).toContain('unsupported_image_format');
    // One small frame repeated: 4,000 pixels square, a thousand times.
    const clean = cleanGif(source)!.data;
    const large = Buffer.from(clean);
    large.writeUInt16LE(4_000, 6);
    large.writeUInt16LE(4_000, 8);
    const frame = large.subarray(large.indexOf(Buffer.from([0x21, 0xf9])), -1);
    expect(await refusal(Buffer.concat([large.subarray(0, -1), ...Array<Buffer>(300).fill(frame), Buffer.from([0x3b])]))).toContain('image_too_many_pixels');
    // A frame larger than the screen it is shown on: some readers make room for all of it.
    const second = clean.indexOf(0x2c, clean.indexOf(Buffer.from([0x21, 0xf9]), clean.indexOf(Buffer.from([0x21, 0xf9])) + 8));
    const wide = Buffer.from(clean);
    wide.writeUInt16LE(65_535, second + 5);
    wide.writeUInt16LE(65_535, second + 7);
    expect(await refusal(wide)).toContain('image_too_many_pixels');
  });
});

describe('SVG, drawn to PNG', () => {
  it('draws at twice the size it declares, up to 1,200 pixels, transparent where nothing is', async () => {
    const drawn = await processMedia(svg('<rect width="50" height="50" fill="#ff0000"/>'));
    expect(drawn).toMatchObject({ mediaType: 'image/png', width: 200, height: 100 });
    const pixels = await sharp(drawn.data).ensureAlpha().raw().toBuffer();
    expect([...pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    expect(pixels[199 * 4 + 3]).toBe(0);
    expect(await processMedia(svg('<rect width="9" height="9"/>', 'viewBox="0 0 4000 1000"'))).toMatchObject({ width: 1_200, height: 300 });
    const exported = Buffer.concat([
      Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: Adobe Illustrator -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'),
      svg('<defs><linearGradient id="g"><stop stop-color="red"/></linearGradient></defs><a href="https://example.com"><rect fill="url(#g)" width="9" height="9"/></a>'),
    ]);
    expect((await processMedia(exported)).width).toBe(200);
  });

  it('draws a picture it embeds, and never one from elsewhere, a file or an address', async () => {
    const red = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
    const embedded = await processMedia(svg(`<image width="50" height="50" xlink:href="data:image/png;base64,${red.toString('base64')}"/>`));
    expect([...(await sharp(embedded.data).ensureAlpha().raw().toBuffer()).subarray(0, 4)]).toEqual([255, 0, 0, 255]);

    const directory = await mkdtemp(path.join(os.tmpdir(), 'inlet-svg-'));
    await writeFile(path.join(directory, 'red.png'), red);
    let asked = 0;
    const server = http.createServer((_, response) => { asked += 1; response.end(red); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = `http://127.0.0.1:${(server.address() as { port: number }).port}/red.png`;
    try {
      for (const [name, source] of Object.entries({
        'a file': svg(`<image href="file://${directory}/red.png" width="50" height="50"/>`),
        'a path': svg(`<image href='${directory}/red.png' width="50" height="50"/>`),
        'an address': svg(`<image href="${address}" width="50" height="50"/>`),
        'an address written with entities': svg(`<image href="&#104;ttp${address.slice(4)}" width="50" height="50"/>`),
        'another prefix': svg(`<image xmlns:z="http://www.w3.org/1999/xlink" z:href="${address}" width="50" height="50"/>`),
        'a use': svg(`<use href="${address}#a"/>`),
        'a filter': svg(`<filter id="f"><feImage href="${address}"/></filter><rect filter="url(#f)" width="9" height="9"/>`),
        'a style sheet': svg(`<style>@import "${address}";</style><rect width="9" height="9"/>`),
        'a url in a style': svg(`<rect style="fill:url( '${address}')" width="9" height="9"/>`),
        'another drawing': svg(`<image href="data:image/svg+xml;base64,${svg(`<image href="${address}"/>`).toString('base64')}" width="50" height="50"/>`),
        'a link before an image': svg(`<a title="<a" ><image href="${address}"/></a>`),
      })) expect(await refusal(source), name).toContain('unsupported_image_format');
      // Past the check, by a comment or the escapes of CSS, the renderer opens nothing either.
      await refusal(svg(`<style>@\\69mport "${address}"; rect{fill:u\\72l(${address})}</style><rect width="9" height="9"/>`));
      const included = Buffer.concat([Buffer.from(`<?xml-stylesheet href="${address}"?>`), svg(`<x:include xmlns:x="http://www.w3.org/2001/XInclude" hre="${address}"/><rect width="9" height="9"/>`)]);
      await refusal(included);
      expect(asked).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true });
    }
  });

  it('refuses what the renderer would leave out: a GIF or a WebP embedded, one that is not what it says, a page', async () => {
    const red = sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } });
    const [asPng, asJpeg, asGif, asWebp] = await Promise.all([red.clone().png().toBuffer(), red.clone().jpeg().toBuffer(), red.clone().gif().toBuffer(), red.clone().webp().toBuffer()]);
    const embed = (type: string, data: string) => svg(`<image width="50" height="50" href="data:image/${type};base64,${data}"/>`);
    for (const type of ['jpeg', 'jpg']) {
      const { data } = await processMedia(embed(type, asJpeg!.toString('base64').replace(/.{20}/g, '$&\n  ')));
      expect([...(await sharp(data).ensureAlpha().raw().toBuffer()).subarray(0, 4)]).toEqual([254, 0, 0, 255]);
    }
    for (const [type, data] of [['gif', asGif], ['webp', asWebp], ['jpeg', asPng], ['png', asJpeg]] as const) expect(await refusal(embed(type, data!.toString('base64'))), type).toContain('PNG or JPEG');
    // Read one way by the check and another by the renderer, which takes percent signs for escapes.
    const encoded = asPng!.toString('base64');
    expect(await refusal(embed('png', `${encoded.slice(0, -1)}%${encoded.charCodeAt(encoded.length - 1).toString(16)}`))).toContain('PNG or JPEG');
    expect(await refusal(svg('<foreignObject width="90" height="40"><p xmlns="http://www.w3.org/1999/xhtml">Harbour</p></foreignObject>'))).toContain('outlines');
  });

  it('refuses entities, whatever they hold', async () => {
    const laughs = '<!DOCTYPE svg [<!ENTITY a "ha"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;">]>';
    expect(await refusal(Buffer.concat([Buffer.from(laughs), svg('<desc>&c;</desc>')]))).toContain('declares entities');
    expect(await refusal(Buffer.concat([Buffer.from('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>'), svg('<desc>&x;</desc>')]))).toContain('declares entities');
    expect(await refusal(svg('<desc>&x;</desc>'))).toContain('unsupported_image_format');
    // The same behind another encoding, or compressed.
    expect(await refusal(Buffer.from(`${laughs}<svg/>`, 'utf16le'))).toContain('unsupported_image_format');
    expect(await refusal(gzipSync(svg('<rect width="9" height="9"/>')))).toContain('unsupported_image_format');
  });

  it('refuses sizes no message needs, and pictures embedded to exhaust memory', async () => {
    expect(await refusal(svg('<rect width="9" height="9"/>', 'width="100000000" height="100000000"'))).toContain('image_too_many_pixels');
    expect(await refusal(svg('<rect width="9" height="9"/>', 'width="10" height="1000000"'))).toContain('image_too_many_pixels');
    expect(await refusal(svg('', 'width="0" height="0"'))).toContain('unsupported_image_format');
    const bomb = await oversizedPixels();
    expect(await refusal(svg(`<image href="data:image/png;base64,${bomb.toString('base64')}"/>`))).toContain('image_too_many_pixels');
  });

  it('stops a drawing made to take forever, and goes on with the next', async () => {
    const started = Date.now();
    // Dashed, it takes over a minute. The same path undashed takes about the ten seconds of the limit, on either side of it.
    const slow = refusal(svg(`<path d="${'M0 0L100 100'.repeat(100_000)}" stroke="red" stroke-dasharray="1"/>`));
    const uses = Array.from({ length: 7 }, (_, i) => `<g id="a${i + 1}">${`<use href="#a${i}"/>`.repeat(10)}</g>`).join('');
    const nested = refusal(svg(`<defs><rect id="a0" width="5" height="5"/>${uses}</defs><use href="#a7"/>`));
    const fine = processMedia(svg('<rect width="9" height="9"/>'));
    expect(await slow).toContain('takes too long');
    expect(await nested).toContain('unsupported_image_format');
    expect((await fine).width).toBe(200);
    expect(Date.now() - started).toBeLessThan(25_000);
  }, 40_000);

  it('queues a few drawings, and refuses a flood of them instead of holding every request', async () => {
    const answers = await Promise.all(Array.from({ length: 30 }, () => refusal(svg('<rect width="9" height="9"/>'))));
    expect(answers.filter((one) => one === 'accepted').length).toBeGreaterThanOrEqual(20);
    expect(answers.filter((one) => one.startsWith('rate_limit_exceeded')).length).toBeGreaterThanOrEqual(5);
    expect(await refusal(svg('<rect width="9" height="9"/>'))).toBe('accepted');
  }, 30_000);

  it('refuses text rather than draw it in another font or not at all, and reads a hostile source in linear time', async () => {
    expect(await refusal(svg('<text y="20">Harbour</text>'))).toContain('outlines');
    const started = Date.now();
    for (const unit of ['<a ', 'href="', "href='", 'url( ', '<!--', '<svg:', 'url("']) await refusal(Buffer.concat([Buffer.from('<svg '), Buffer.from(unit.repeat(Math.floor(5_000_000 / unit.length)))]));
    await refusal(svg(`<g style="url(${' '.repeat(3_000_000)}x)"/>`));
    await refusal(Buffer.from('<!---->'.repeat(700_000)));
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);
});
