import { expect, it } from 'vitest';
import { addressNetwork } from '../../src/lib/ip.js';

it.each([
  ['203.0.113.9', '203.0.113.9'],
  ['::ffff:203.0.113.9', '203.0.113.9'],
  ['::FFFF:cb00:7109', '203.0.113.9'],
  ['0:0:0:0:0:ffff:203.0.113.9', '203.0.113.9'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
  ['2001:0DB8:0001:0002::9', '2001:db8:1:2::/64'],
  ['2001:db8::1', '2001:db8:0:0::/64'],
  ['2001:db8::', '2001:db8:0:0::/64'],
  ['1::2:3:4:5:6:7', '1:0:2:3::/64'],
  ['::1', '0:0:0:0::/64'],
  ['fe80::1%eth0', 'fe80:0:0:0::/64'],
  // Neither: it counts as itself, and no longer than an address.
  ['unknown', 'unknown'],
  ['', ''],
  ['x'.repeat(5_000), 'x'.repeat(45)],
])('%.40s counts as %.40s', (given, network) => {
  expect(addressNetwork(given)).toBe(network);
});
