import { escapeSlackText, truncateByCodePoint, type EmailNotificationKind } from '@inlet/shared';
import { durationText } from './analytics-slack-message.js';
import type { SlackMessage } from './slack-message.js';

/**
 * Rendering an incident of an email database as a Slack message (Email EM-121 to EM-123, section 8.2). Pure, like the
 * builders beside it.
 *
 * Each comes from an incident, or, for what is over at once, from an entry of the activity.
 *
 * EM-122: a message never carries an address, a contact's name, an attribute, a subject or a user ID. The input is the
 * database's name, the figures of the incident (counts, names of settings, the provider's words about the account),
 * and who ended it. A provider may still name an address in its words, so what looks like one is taken out here.
 */
export type EmailSlackMessageInput = {
  databaseName: string;
  databaseUrl: string;
  incident: { kind: string; subject: string; openedAt: Date; closedAt: Date | null; figures: Record<string, unknown> };
  /** Whether this message announces the end rather than the opening. */
  resolution: boolean;
  /** The label of the key a ceiling is about. */
  keyLabel: string | null;
  /** Who ended it, when a person did. */
  endedBy: string | null;
  /** Who caused it, when a person did. */
  openedBy: string | null;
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

/** An issue or a campaign, by the name a team gave it, and where its page is. */
const titled = (what: unknown, name: unknown): string => `the ${what === 'issue' ? 'issue' : 'campaign'} ${said(name) || 'without a name'}`;
export const pageOf = (what: unknown, id: string): string => `tab=messages&panel=${what === 'issue' ? 'newsletters' : 'campaigns'}&open=${encodeURIComponent(id)}`;

/** EM-217: what a held one waits for. */
function waitsFor({ code, confirmed, recipients }: Record<string, unknown>, why: string): string {
  switch (code) {
    case 'audience_grew': return `${count(recipients)} people would receive it now, and ${count(confirmed)} were confirmed. Confirm the new number, or change it.`;
    case 'preflight_failed': return `A check failed at its time. ${why}`.trim();
    case 'events_missing': return `${why || 'No news of its messages arrives.'} The next wave waits until somebody confirms it.`;
    case 'key_sending_off': return 'An API key had started it, and key sending was turned off. It waits until somebody confirms it.';
    case 'restored_from_backup': return 'Its email database was restored from a backup, and it may have left since. Say whether it had.';
    case 'wave_held': return 'Its next wave waits until somebody releases it.';
    default: return why;
  }
}

/** The same for the Overview, which names it apart. */
export const sendingAttention = (kind: string, figures: Record<string, unknown>): string =>
  kind === 'sending_paused' ? `The guard paused it: ${count(figures.count)} of ${count(figures.of)} messages ${figures.measure === 'complaints' ? 'were reported as spam' : 'bounced for good'}, above the limit of ${Number(figures.limitPercent)}%. ${count(figures.sent)} of ${count(figures.people)} were sent.` : waitsFor(figures, sentence(String(figures.message ?? '')));

/** What is wrong, what is over, and the part of the page that shows it. */
function words({ kind, subject, figures }: EmailSlackMessageInput['incident'], keyLabel: string | null, openedBy: string | null): { opened: string; over: string; at: string } {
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
        opened: `automatic messages that API keys caused wait for a person. ${figures.perHour ? `With key sending off, keys may cause them for ${count(figures.perHour)} people an hour and ${count(figures.perDay)} a day.` : 'Key sending was turned off before they left.'} Send them or drop them.`,
        over: 'no automatic message waits any more.',
        at: 'tab=settings&panel=keys',
      };
    case 'sending_paused': {
      const [name, rate] = [titled(figures.what, figures.sending), (100 * Number(figures.count)) / Math.max(1, Number(figures.of))];
      return {
        opened: `${name} is paused. ${rate.toFixed(rate < 1 ? 2 : 1)}% of messages ${figures.measure === 'complaints' ? 'were reported as spam' : 'hard bounced'}, above the ${Number(figures.limitPercent)}% limit. ${count(figures.sent)} of ${count(figures.people)} were sent.`,
        over: `${name} goes on.`,
        at: pageOf(figures.what, subject),
      };
    }
    case 'sending_held': {
      const by = openedBy !== null ? ` by ${said(openedBy)}` : keyLabel !== null ? ` by the API key ${said(keyLabel)}` : '';
      return { opened: `${titled(figures.what, figures.sending)} is held${by}. ${waitsFor(figures, why)}`, over: `${titled(figures.what, figures.sending)} goes on.`, at: pageOf(figures.what, subject) };
    }
    case 'receiving_domain':
      return figures.about === 'provider'
        ? { opened: `mail for ${said(figures.domain)} may not arrive. ${why}`, over: `nothing at the mail provider keeps the mail for ${said(figures.domain)} away any more.`, at: 'tab=delivery&panel=domains' }
        : { opened: `mail for ${said(figures.domain)} no longer arrives. ${why}`, over: `mail for ${said(figures.domain)} arrives again.`, at: 'tab=delivery&panel=domains' };
    case 'receiving':
      switch (figures.about) {
        case 'lost': return { opened: `some mail received through ${said(figures.connection)} could not be taken in. ${why}`, over: `no more mail received through ${said(figures.connection)} was given up.`, at: 'tab=delivery&panel=connections' };
        case 'hanging': return { opened: `mail received through ${said(figures.connection)} is late. ${why}`, over: `mail received through ${said(figures.connection)} arrives without delay again.`, at: 'tab=delivery&panel=connections' };
        default: return { opened: `mail received through ${said(figures.connection)} is not read. ${why}`, over: `mail received through ${said(figures.connection)} is read again.`, at: 'tab=delivery&panel=connections' };
      }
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
  const { opened, over, at } = words(incident, input.keyLabel, input.openedBy);
  const lines = [`${said(input.databaseName)}: ${resolution ? over : opened}`];
  if (resolution && incident.closedAt) lines.push(`It lasted ${durationText(incident.closedAt.getTime() - incident.openedAt.getTime())}.${input.endedBy ? ` Resumed by ${said(input.endedBy)}.` : ''}`);
  return assemble(kind, settings, lines, `${input.databaseUrl}?${at}`, incident.kind === 'receiving_domain' ? 'Receiving domain' : undefined);
}

export type SendingEnd = { state: string; accepted: number; delivered: number; bounced: number; recipients: number; skipped: number; failed: number; unknown: number };

/** `email_sending_finished` and `email_sending_failed` (section 8.2), with its figures as the message leaves: news of the last messages is on its way, and "so far" says so. */
export function buildSendingEndedMessage(kind: EmailNotificationKind, input: Pick<EmailSlackMessageInput, 'databaseName' | 'databaseUrl' | 'settings'> & { sending: { id: string; kind: string; name: string }; end: SendingEnd }): SlackMessage {
  const { sending, end } = input;
  const messages = `${count(end.recipients)} ${end.recipients === 1 ? 'message' : 'messages'}`;
  const beside = (['skipped', 'failed', 'unknown'] as const).filter((name) => end[name] > 0).map((name) => `, ${count(end[name])} ${name}`).join('');
  const says =
    kind === 'email_sending_failed' ? `failed. None of its ${messages} was accepted.`
    : end.accepted === 0 ? `is over. No message was accepted${beside}.`
    : `was sent to ${count(end.accepted)} ${end.accepted === 1 ? 'person' : 'people'}. ${((100 * end.delivered) / end.accepted).toFixed(1)}% delivered${end.delivered + end.bounced < end.accepted ? ' so far' : ''}${beside}.`;
  return assemble(kind, input.settings, [`${said(input.databaseName)}: ${titled(sending.kind, sending.name)} ${says}`], `${input.databaseUrl}?${pageOf(sending.kind, sending.id)}`);
}

function assemble(kind: EmailNotificationKind, settings: EmailSlackMessageInput['settings'], lines: readonly string[], link: string, title = EMAIL_SLACK_HEADINGS[kind]): SlackMessage {
  // The heading is the operator's and may carry Slack markup on purpose, as for the other types.
  const heading = settings.messageTitle?.trim() || title;
  return {
    text: heading,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: [`*${heading}*`, ...lines, `<${link}|Open in Inlet>`].join('\n') } }],
    ...(settings.channel ? { channel: settings.channel } : {}),
    ...(settings.username ? { username: settings.username } : {}),
    ...(settings.iconEmoji ? { icon_emoji: settings.iconEmoji } : {}),
  };
}
