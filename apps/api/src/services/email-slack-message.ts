import { escapeSlackText, truncateByCodePoint, type EmailNotificationKind } from '@inlet/shared';
import { durationText } from './analytics-slack-message.js';
import type { SlackMessage } from './slack-message.js';

/**
 * Rendering an incident of an email database as a Slack message (Email EM-121 to EM-123, section 8.2). Pure, like the
 * builders beside it.
 *
 * EM-122: a message never carries an address, a contact's name, an attribute, a subject or a user ID. The input is the
 * database's name, the figures of the incident (counts, names of settings, the provider's words about the account),
 * and who ended it. A provider may still name an address in its words, so what looks like one is taken out here.
 */
export type EmailSlackMessageInput = {
  databaseName: string;
  databaseUrl: string;
  incident: { kind: string; openedAt: Date; closedAt: Date | null; figures: Record<string, unknown> };
  /** Whether this message announces the end rather than the opening. */
  resolution: boolean;
  /** The label of the key a ceiling is about. */
  keyLabel: string | null;
  /** Who ended it, when a person did. */
  endedBy: string | null;
  settings: { messageTitle: string | null; channel: string | null; username: string | null; iconEmoji: string | null };
};

export const EMAIL_SLACK_HEADINGS: Record<EmailNotificationKind, string> = {
  email_connection_problem: 'Mail connection',
  email_domain_problem: 'Sending domain',
  email_transactional_guard: 'Transactional mail',
  email_key_ceiling: 'API key near its daily limit',
  email_webhook_disabled: 'Outbound webhook',
  email_sending_finished: 'Sent',
  email_sending_paused: 'Sending paused',
  email_sending_held: 'Sending held',
  email_sending_failed: 'Sending failed',
  email_automatic_held: 'Automatic messages waiting',
};

/** Escaping grows a text five times at most: with these, a message stays under the 3,000 characters of a section. */
const [NAME_MOST, WORDS_MOST] = [80, 300];
const said = (value: unknown, most = NAME_MOST): string => escapeSlackText(truncateByCodePoint(String(value ?? '').replace(/[^\s<>()"']+@[^\s<>()"']+/g, 'an address').replace(/\s+/g, ' ').trim(), most));
const count = (value: unknown): string => Math.round(Number(value ?? 0)).toLocaleString('en-US');
const time = (value: unknown): string => `${new Date(String(value)).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const sentence = (words: string): string => (words === '' || /[.!?]$/.test(words) ? words : `${words}.`);

/** What is wrong, what is over, and the part of the page that shows it. */
function words({ kind, figures }: EmailSlackMessageInput['incident'], keyLabel: string | null): { opened: string; over: string; at: string } {
  const why = sentence(said(figures.message, WORDS_MOST));
  switch (kind) {
    case 'connection':
      return {
        opened: `the connection ${said(figures.connection)} does not send. ${why} Messages wait${figures.until ? ` until ${time(figures.until)}` : ''}.`,
        over: `the connection ${said(figures.connection)} sends again.`,
        at: 'tab=delivery&panel=connections',
      };
    case 'events_missing':
      return {
        opened: `no news of ${count(figures.messages)} messages that left through ${said(figures.connection)} since ${time(figures.since)}. Until its events arrive, bounces and complaints are not seen, and nobody is suppressed for them.`,
        over: `events arrive again through ${said(figures.connection)}.`,
        at: 'tab=delivery&panel=connections',
      };
    case 'domain': {
      const [name, at] = [said(figures.domain), 'tab=delivery&panel=domains'];
      if (figures.about === 'verification') return { opened: `the mail provider no longer finds ${name} verified, so marketing and service messages from it are refused and others may be. ${why}`, over: `${name} is verified again.`, at };
      if (figures.about === 'authentication') return { opened: `mail from ${name} was refused for its authentication. ${why} Nobody was suppressed, and nothing was stopped.`, over: `the records of ${name} were found right.`, at };
      if (figures.about === 'authentication_pause') return { opened: `marketing and service messages from ${name} wait: its mail is refused for its authentication. ${why} Transactional messages go on, and nobody was suppressed.`, over: `marketing and service messages leave from ${name} again.`, at };
      if (figures.about === 'link_domain') {
        const now = figures.meanwhile ? `The links of new messages lead to ${said(figures.meanwhile)} until it does.` : 'The links of new messages lead there all the same, because INLET_PUBLIC_URL is no address readers can open.';
        return { opened: `the link domain ${name} no longer answers as Inlet. ${why} ${now} The links of messages already sent, unsubscribe links among them, work again only with it.`, over: `links lead to ${name} again.`, at };
      }
      return { opened: `nothing leaves from ${said(figures.domain)}. ${why}`, over: `messages leave from ${said(figures.domain)} again.`, at: 'tab=delivery&panel=domains' };
    }
    case 'guard': {
      const [did, rate] = [figures.measure === 'complaints' ? 'were reported as spam' : 'hard bounced', (100 * Number(figures.count)) / Math.max(1, Number(figures.messages))];
      return {
        opened: `${rate.toFixed(rate < 1 ? 2 : 1)}% of transactional messages ${did} over the last seven days (${count(figures.count)} of ${count(figures.messages)}), above the ${Number(figures.limitPercent)}% limit. Nothing was stopped.`,
        over: `transactional messages that ${did} are below the ${Number(figures.limitPercent)}% limit again.`,
        at: 'tab=delivery',
      };
    }
    case 'key_ceiling': {
      const key = keyLabel === null ? 'a deleted API key' : `the API key ${said(keyLabel)}`;
      const critical = figures.purpose === 'critical' ? ' with critical messages' : '';
      return {
        opened: `${key} has written to ${count(figures.reached)} different addresses today${critical}, of the ${count(figures.ceiling)} it may. Past that its messages are refused until midnight UTC. If you do not expect this, revoke the key.`,
        over: `the day of ${key} is over, and its count${critical} starts again.`,
        at: 'tab=settings&panel=keys',
      };
    }
    case 'automatic_held':
      return {
        opened: `automatic messages that API keys caused wait for a person. ${figures.perHour ? `With key sending off, keys may cause them for ${count(figures.perHour)} people an hour and ${count(figures.perDay)} a day.` : 'Key sending was turned off before they left.'} Send them or drop them. After seven days they are dropped.`,
        over: 'no automatic message waits any more.',
        at: 'tab=settings&panel=keys',
      };
    default:
      return {
        opened: `the webhook ${said(figures.webhook)} has failed since ${time(figures.since)}${figures.status ? `, last with HTTP ${Number(figures.status)}` : ''}, and is disabled. Its events wait, 30 days at most, until an Admin resumes it.`,
        over: `the webhook ${said(figures.webhook)} is sent events again.`,
        at: 'tab=settings&panel=webhooks',
      };
  }
}

export function buildEmailSlackMessage(kind: EmailNotificationKind, input: EmailSlackMessageInput): SlackMessage {
  const { incident, resolution, settings } = input;
  // The heading is the operator's and may carry Slack markup on purpose, as for the other types.
  const heading = settings.messageTitle?.trim() || EMAIL_SLACK_HEADINGS[kind];
  const { opened, over, at } = words(incident, input.keyLabel);
  const lines = [`*${heading}*`, `${said(input.databaseName)}: ${resolution ? over : opened}`];
  if (resolution && incident.closedAt) lines.push(`It lasted ${durationText(incident.closedAt.getTime() - incident.openedAt.getTime())}.${input.endedBy ? ` Resumed by ${said(input.endedBy)}.` : ''}`);
  lines.push(`<${input.databaseUrl}?${at}|Open in Inlet>`);
  return {
    text: heading,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }],
    ...(settings.channel ? { channel: settings.channel } : {}),
    ...(settings.username ? { username: settings.username } : {}),
    ...(settings.iconEmoji ? { icon_emoji: settings.iconEmoji } : {}),
  };
}
