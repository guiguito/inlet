import { isIPv6 } from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * FR-062C, section 12.1: the observed request IP, resolved after applying the
 * deployment's trusted-proxy configuration.
 *
 * Fastify's `trustProxy` option does the resolution: with it unset, `request.ip` is
 * the socket peer and any `X-Forwarded-For` header is ignored, which is the safe
 * default for a directly exposed listener. A deployment behind a reverse proxy names
 * that proxy in INLET_TRUSTED_PROXIES and `request.ip` becomes the client address the
 * proxy reported.
 *
 * For a server-to-server submission this identifies the integrating server, not the
 * respondent, and the product never presents it as respondent location (section 4).
 */
export function observedIp(request: FastifyRequest): string | null {
  const ip = request.ip;
  if (!ip) return null;
  // Normalize the IPv4-mapped IPv6 form so stored values compare cleanly.
  return ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
}

/**
 * What a limit counts an address by. A host on IPv6 has a /64 to itself, 2^64 addresses, so the /64 is what counts as one. An
 * IPv4 address counts whole, also written as IPv6 (`::ffff:a.b.c.d`), as a listener on both gives it.
 *
 * What is no address is returned as it is, no longer than one: where every proxy is trusted, it is whatever the client wrote. A
 * copy, since what a proxy names is a piece of a header of kilobytes, which the piece would hold in memory.
 */
export function addressNetwork(given: string): string {
  // Without its zone (`fe80::1%eth0`), which is the server's own name for a link.
  const address = Buffer.from(given.split('%', 1)[0]!.slice(0, 45)).toString();
  if (!isIPv6(address)) return address;
  // The parser of URLs writes each address in one way: hexadecimal, and one `::` at most.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::').map((side) => side.split(':').filter(Boolean));
  const groups = tail === undefined ? head! : [...head!, ...Array<string>(8 - head!.length - tail.length).fill('0'), ...tail];
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') return groups.slice(6).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join('.');
  return `${groups.slice(0, 4).join(':')}::/64`;
}
