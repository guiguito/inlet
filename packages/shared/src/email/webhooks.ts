/**
 * Outbound webhooks (Foundations FD-034, Email EM-130 to EM-132): what an endpoint can be told of. Here, because
 * the interface offers these names and the API checks them.
 */

export const WEBHOOK_EVENTS = [
  'contact.created', 'contact.deleted', 'subscription.pending', 'subscription.confirmed', 'subscription.ended', 'contact.suppressed',
  'message.accepted', 'message.delivered', 'message.bounced', 'message.complained', 'message.clicked', 'message.failed',
] as const;
export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

/** Of EM-131, and nothing causes them yet. Refused by name, so that nobody waits for an event that cannot come. */
export const LATER_WEBHOOK_EVENTS: Readonly<Record<string, string>> = {
  'sending.finished': 'newsletters and campaigns', 'sending.paused': 'newsletters and campaigns', 'sending.held': 'newsletters and campaigns', 'sending.failed': 'newsletters and campaigns',
  'flow.completed': 'flows',
};

/** Every event there is, those of later versions included. */
export const ALL_WEBHOOK_EVENTS = '*';

export const WEBHOOK_LIMITS = { endpoints: 10, filterValues: 50, urlLength: 2_000 } as const;

/**
 * FD-034: HTTPS, except to this machine itself, for trying it out. No user name in it, which hides the true host from
 * a careless eye, and no fragment, which is never sent. Whether its origin is allowed is the server's to say.
 */
export function isWebhookAddress(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname, username, password, hash } = new URL(value);
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  return (protocol === 'https:' || (protocol === 'http:' && local)) && username === '' && password === '' && hash === '';
}
