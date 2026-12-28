/** Addresses (EM-011). One function decides what is an address and when two are the same. */

export const ADDRESS_MAX = 254;

/** What a mailbox may be written with before the `@`: the unquoted characters of RFC 5322. */
const LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A domain in lower case and in ASCII, or null when it is not one. The URL parser of the platform
 * does the conversion (UTS #46), in Node.js and in a browser alike; what a URL accepts and a domain
 * does not hold is refused before it, and what it reads as a network address after. So is what is far too long: the conversion
 * takes a time that grows with its square, and whoever writes to Inlet writes the domain.
 */
export function domainToAscii(domain: string): string | null {
  if (domain.length > 1_000 || /[\s/?#@:%\\[\]<>^|\u0000-\u001F\u007F]/.test(domain) || !URL.canParse(`http://${domain}`)) return null;
  const ascii = new URL(`http://${domain}`).hostname;
  const labels = ascii.split('.');
  if (ascii.length > 253 || labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  return /^\d+$/.test(labels.at(-1)!) ? null : ascii;
}

export interface NormalizedAddress {
  /** What a message is sent to: the mailbox as given, at its domain in ASCII. */
  address: string;
  /** What is compared, looked up and hashed, and never shown. */
  key: string;
}

/** EM-011. Null is `invalid_email_address`. */
export function normalizeAddress(input: string): NormalizedAddress | null {
  const trimmed = input.trim();
  const at = trimmed.lastIndexOf('@');
  if (at < 1) return null;
  const local = trimmed.slice(0, at);
  const domain = domainToAscii(trimmed.slice(at + 1));
  if (domain === null || !LOCAL.test(local)) return null;
  const address = `${local}@${domain}`;
  return address.length > ADDRESS_MAX ? null : { address, key: address.toLowerCase() };
}
