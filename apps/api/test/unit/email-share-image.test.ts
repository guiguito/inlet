import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BRAND } from '@inlet/shared/email';
import type { AppContext } from '../../src/context.js';
import { iconImage, shareImage } from '../../src/services/email/share-image.js';

const ctx = {} as AppContext;
const brand = { ...DEFAULT_BRAND, name: 'Harbour Notes' };

/** The first and last dark pixel of each line of the title. */
async function lines(title: string): Promise<{ from: number; to: number }[]> {
  const { data, info } = await sharp((await shareImage(ctx, brand, title).png())!).greyscale().raw().toBuffer({ resolveWithObject: true });
  const found: { from: number; to: number; last: number }[] = [];
  for (let y = 210; y < 590; y += 1) {
    const row = data.subarray(y * info.width * info.channels, (y + 1) * info.width * info.channels);
    const dark = [...row.keys()].filter((at) => at % info.channels === 0 && row[at]! < 100).map((at) => at / info.channels);
    if (dark.length === 0) continue;
    const line = found.at(-1);
    if (line && y - line.last < 14) Object.assign(line, { from: Math.min(line.from, dark[0]!), to: Math.max(line.to, dark.at(-1)!), last: y });
    else found.push({ from: dark[0]!, to: dark.at(-1)!, last: y });
  }
  return found;
}

describe('EM-469: the sharing image', () => {
  it('begins each line of a title where its language does', async () => {
    const [latin, arabic] = [await lines('What the spring tide left on the old slipway'), await lines('ما تركه المد العالي على المنحدر في الميناء القديم ليلة أمس')];
    expect(Math.max(...latin.map(({ from }) => from))).toBeLessThan(110);
    expect(Math.min(...arabic.map(({ to }) => to))).toBeGreaterThan(1_090);
  });

  it.each(['\u200B', '\u200E \u200F', '\u2800\u2800', '\u00AD', '\uE000', ' '])('takes words that nobody would see for no words: %j', async (nothing) => {
    expect(await lines(nothing)).toEqual([]);
    expect((await shareImage(ctx, { ...brand, name: nothing }, nothing).png())!.length).toBeGreaterThan(1_000);
    expect((await iconImage({ ...brand, name: nothing }).png())!.length).toBeGreaterThan(100);
  });

  it('is drawn once for all who ask, few at once, and the others are told to come back', async () => {
    const same = await Promise.all(Array.from({ length: 50 }, () => shareImage(ctx, brand, 'The same').png()));
    expect(new Set(same).size).toBe(1);
    const many = await Promise.all(Array.from({ length: 60 }, (_, i) => shareImage(ctx, brand, `Another ${i}`).png()));
    expect(many.filter((one) => one === null)).toHaveLength(60 - 22);
    expect(await shareImage(ctx, brand, 'Another 59').png()).not.toBeNull();
    expect(shareImage(ctx, brand, 'a').hash).not.toBe(shareImage(ctx, { ...brand, light: { ...brand.light, accent: '#C2410C' } }, 'a').hash);
  });

  it('fetches nothing, whatever the logo or the title says, and leaves off what the server has no font for', async () => {
    const asked = vi.spyOn(globalThis, 'fetch');
    const png = await shareImage(ctx, { ...brand, logo: { url: 'http://169.254.169.254/latest/meta-data', alt: '' } }, '<image href="file:///etc/passwd"/><span font="x">&xxe;').png();
    expect(await sharp(png!).metadata()).toMatchObject({ width: 1200, height: 630 });
    expect(asked).not.toHaveBeenCalled();
    expect([await lines('冬の潮'), await lines('겨울 조수')]).toEqual([[], []]);
    asked.mockRestore();
  });
});
