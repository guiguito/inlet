import { describe, expect, it } from 'vitest';
import { clickedByMachine, isMachine, type Click } from '../../src/services/email/machines.js';

/** EM-255: which opens and clicks no person made. */
describe('opens and clicks of machines', () => {
  const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1';
  it.each([
    ['a person’s browser', 'GET', { 'user-agent': SAFARI }, false],
    ['Firefox', 'GET', { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' }, false],
    ['a phone named CUBOT', 'GET', { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; CUBOT_X30) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36' }, false],
    ['a HEAD request', 'HEAD', { 'user-agent': SAFARI }, true],
    ['nobody named', 'GET', {}, true],
    ['Apple Mail’s proxy', 'GET', { 'user-agent': 'Mozilla/5.0' }, true],
    ['Gmail’s image proxy', 'GET', { 'user-agent': 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)' }, true],
    ['a scanner', 'GET', { 'user-agent': 'Mozilla/5.0 (compatible; Barracuda Sentinel)' }, true],
    ['a crawler', 'GET', { 'user-agent': 'Mozilla/5.0 (compatible; bingbot/2.0)' }, true],
    ['a script', 'GET', { 'user-agent': 'python-requests/2.32' }, true],
    ['a page fetched ahead', 'GET', { 'user-agent': SAFARI, 'sec-purpose': 'prefetch;prerender' }, true],
  ])('%s', (_, method, headers, machine) => {
    expect(isMachine(method, headers)).toBe(machine);
  });

  const at = (seconds: number, linkId: string, machine = false): Click => ({ linkId, machine, at: new Date(1_800_000_000_000 + seconds * 1_000) });
  const delivered = new Date(1_800_000_000_000);
  it.each([
    ['nine seconds after delivery', [at(9, 'a')], 5, [true]],
    ['ten seconds after', [at(10, 'a')], 5, [false]],
    ['two of five links at once', [at(60, 'a'), at(61, 'b')], 5, [false, false]],
    ['three of five within five seconds', [at(60, 'a'), at(62, 'b'), at(65, 'c')], 5, [true, true, true]],
    ['three of five, a second too slowly', [at(60, 'a'), at(62, 'b'), at(66, 'c')], 5, [false, false, false]],
    ['a burst, then a person', [at(60, 'a'), at(61, 'b'), at(62, 'c'), at(300, 'a')], 5, [true, true, true, false]],
    ['the only link, twice', [at(60, 'a'), at(61, 'a')], 1, [false, false]],
    ['both links of two', [at(60, 'a'), at(61, 'b')], 2, [true, true]],
    ['one that says so itself', [at(60, 'a', true), at(300, 'a')], 5, [true, false]],
  ] as const)('%s', (_, clicks, links, expected) => {
    expect(clickedByMachine([...clicks], { links, delivered })).toEqual(expected);
  });

  it('judges a message whose delivery is unknown by the rest', () => {
    expect(clickedByMachine([at(1, 'a')], { links: 5, delivered: null })).toEqual([false]);
  });
});
