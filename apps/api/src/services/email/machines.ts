import type { IncomingHttpHeaders } from 'node:http';

/**
 * EM-255: opens and clicks that no person made. What a request says of itself is read here, in memory, and is
 * neither stored nor logged. Raise the version when a rule changes: the figures before and after are not the same.
 */
export const MACHINE_RULES_VERSION = 1;

/** Scanners of mail security companies, mail proxies that load every image, previews, crawlers and scripts. */
const PROGRAMS = new RegExp(
  [
    'GoogleImageProxy|ggpht\\.com|YahooMailProxy|YahooCacheSystem',
    'barracuda|proofpoint|mimecast|messagelabs|symantec|trendmicro|ironport|bitdefender|sophos|fortinet|forcepoint|safelinks|urldefense|zscaler|checkpoint|cloudmark|vade|trustwave|webroot',
    'bot\\b|bot/|crawl|spider|slurp|preview|scanner|monitor|facebookexternalhit|whatsapp|telegram|embedly|headless|phantomjs|lighthouse',
    'curl/|wget/|python|go-http-client|java/|okhttp|axios|node-fetch|undici|libwww|httpclient|guzzle|ruby|perl',
  ].join('|'),
  'i',
);

/** Apple Mail loads images through its own proxies, whether or not a message is opened, and calls itself this and no more. */
const APPLE_MAIL_PRIVACY = /^Mozilla\/5\.0$/;

/** By the request alone. `clickedByMachine` adds what only the message tells. */
export function isMachine(method: string, headers: IncomingHttpHeaders): boolean {
  const agent = headers['user-agent']?.trim() ?? '';
  const purpose = `${String(headers.purpose ?? '')} ${String(headers['sec-purpose'] ?? '')} ${String(headers['x-moz'] ?? '')}`;
  return method === 'HEAD' || agent === '' || APPLE_MAIL_PRIVACY.test(agent) || PROGRAMS.test(agent) || /prefetch|preview/i.test(purpose);
}

const AT_ONCE_MS = 10_000;
const BURST_MS = 5_000;

export type Click = { linkId: string; at: Date; machine: boolean };

/**
 * EM-255, for a message tied to a person: a click within ten seconds of its delivery, or one of several that
 * open more than half of its links within five seconds. A message with one link has no half: a single click is
 * never a burst. `delivered` is what is known of it, the acceptance until the delivery is reported.
 */
export function clickedByMachine(clicks: readonly Click[], message: { links: number; delivered: Date | null }): boolean[] {
  return clicks.map(({ at, machine }) => {
    if (machine || (message.delivered && at.getTime() - message.delivered.getTime() < AT_ONCE_MS)) return true;
    // Every stretch of five seconds that holds this click begins with a click.
    return clicks.some(({ at: start }) => {
      const since = at.getTime() - start.getTime();
      if (since < 0 || since > BURST_MS) return false;
      const opened = new Set(clicks.filter((one) => one.at >= start && one.at.getTime() - start.getTime() <= BURST_MS).map(({ linkId }) => linkId));
      return opened.size > 1 && opened.size > message.links / 2;
    });
  });
}
