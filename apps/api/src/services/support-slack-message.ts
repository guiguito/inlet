import { NOTIFICATION_LIMITS, escapeSlackText, truncateByCodePoint, type SlackContentLevel, type SupportNotificationKind } from '@inlet/shared';
import type { SupportConversationRow } from '../db/schema.js';
import type { SlackMessage } from './slack-message.js';

/**
 * Rendering what a support database announces as a Slack message (Customer Support SU-130 to SU-132, section 8.2). Pure,
 * like the builders beside it.
 *
 * SU-131: Slack keeps what it receives, so nothing of who wrote is in the input: no name, address, ID, attribute, note,
 * and no subject, which is the first line of what they wrote. `excerpt` is their text, which only the content level adds.
 */
type AboutConversation = {
  kind: Extract<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied' | 'support_assigned' | 'support_late'>;
  number: number;
  /** The number of the one it was merged into since. */
  mergedInto: number | null;
  source: SupportConversationRow['source'];
  tags: string[];
  /** The name their account shows to colleagues. */
  assignee: string | null;
  excerpt: string | null;
  /** Of `support_late`: the reply target, in hours. */
  targetHours?: number | null;
};
/** SU-130: what may be wrong with the email channel, for whoever reads the support database: no name of the email database, nor the words of its provider. */
export const CHANNEL_PROBLEMS = {
  connection_not_ready: 'The connection that replies leave through cannot send, so no reply leaves by email.',
  domain_not_verified: 'The domain of the sender is not verified on the connection that replies leave through, so no reply leaves by email.',
  receiving_domain: 'Mail to a receiving domain that is used here does not arrive.',
  mail_unreadable: 'What people write by email cannot be read at the mail provider.',
} as const;
export type ChannelProblem = keyof typeof CHANNEL_PROBLEMS;

export type SupportDatabaseNews =
  /** A selection. */
  | { kind: 'support_assigned'; count: number; assignee: string }
  | { kind: 'support_unassigned'; count: number; accessRemoved: boolean }
  | { kind: 'support_proposals_waiting'; count: number }
  | { kind: 'support_held'; count: number; mail: boolean }
  /** Several at once (SU-124). */
  | { kind: 'support_late'; count: number; targetHours: number }
  | { kind: 'support_webhook_disabled'; webhook: string; since: Date }
  /** Null: it works again. */
  | { kind: 'support_channel_problem'; problem: ChannelProblem | null };

export type SupportSlackMessageInput = (AboutConversation | SupportDatabaseNews) & {
  databaseName: string;
  url: string;
  settings: { contentLevel: SlackContentLevel; messageTitle: string | null; channel: string | null; username: string | null; iconEmoji: string | null };
};

export const SUPPORT_SLACK_HEADINGS: Record<SupportNotificationKind, string> = {
  support_conversation_opened: 'New conversation',
  support_person_replied: 'New reply',
  support_assigned: 'Assigned',
  support_unassigned: 'Unassigned',
  support_proposals_waiting: 'Replies to review',
  support_held: 'Conversations held',
  support_channel_problem: 'Email channel',
  support_webhook_disabled: 'Outbound webhook',
  support_late: 'Late',
};

const FROM = { app: 'from the app', team: 'opened by the team', backend: 'from your backend', email: 'by email', submission: 'from a submission' };

/** On one line, cut before it is escaped, which grows it five times at most: a section stays under its 3,000 characters. */
const said = (value: string, most: number): string => escapeSlackText(truncateByCodePoint(value.replace(/\s+/g, ' ').trim(), most));
const some = (count: number, noun: string, plural = `${noun}s`): string => `${count.toLocaleString('en-US')} ${count === 1 ? noun : plural}`;

function words(input: AboutConversation | SupportDatabaseNews): string {
  if (input.kind === 'support_assigned' && 'count' in input) return `${some(input.count, 'conversation was', 'conversations were')} assigned to ${said(input.assignee, 80)}.`;
  if (input.kind === 'support_late' && 'count' in input) return `${some(input.count, 'conversation has', 'conversations have')} waited for an answer for longer than ${some(input.targetHours, 'hour')}.`;
  switch (input.kind) {
    case 'support_unassigned':
      return `${some(input.count, 'conversation')} lost ${input.count === 1 ? 'its' : 'their'} assignee, who ${input.accessRemoved ? 'no longer has access' : 'may no longer reply'}. Nobody has ${input.count === 1 ? 'it' : 'them'}.`;
    case 'support_proposals_waiting':
      return `${some(input.count, 'proposed reply waits', 'proposed replies wait')} for a member.`;
    case 'support_held':
      return `${some(input.count, 'conversation waits', 'conversations wait')} in Filtered, because ${input.mail ? 'too much mail arrived' : 'too many were opened'} at once.`;
    case 'support_webhook_disabled':
      return `the webhook ${said(input.webhook, 120)} has failed since ${input.since.toISOString().slice(0, 16).replace('T', ' ')} UTC, and is disabled. Its events wait, 30 days at most, until an Admin resumes it.`;
    case 'support_channel_problem':
      return input.problem === null ? 'the email channel works again.' : CHANNEL_PROBLEMS[input.problem];
    default: {
      const about = [
        `conversation ${input.number}`,
        ...(input.mergedInto === null ? [] : [`now part of conversation ${input.mergedInto}`]),
        FROM[input.source],
        ...(input.tags.length === 0 ? [] : [`tagged ${said(input.tags.join(', '), 200)}`]),
      ];
      const waits = input.kind === 'support_late' && input.targetHours ? ` It has waited for an answer for longer than ${some(input.targetHours, 'hour')}.` : '';
      return `${about.join(', ')}.${waits} ${input.assignee === null ? 'Nobody has taken it.' : `Assigned to ${said(input.assignee, 80)}.`}`;
    }
  }
}

export function buildSupportSlackMessage(input: SupportSlackMessageInput): SlackMessage {
  const { settings } = input;
  // The heading is the operator's and may carry Slack markup on purpose, as for the other types.
  const heading = settings.messageTitle?.trim() || SUPPORT_SLACK_HEADINGS[input.kind];
  const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });
  const excerpt = settings.contentLevel === 'answers' && 'excerpt' in input && input.excerpt ? said(input.excerpt, NOTIFICATION_LIMITS.answerValueMaxLength) : '';
  return {
    text: heading,
    blocks: [section(`*${heading}*\n${said(input.databaseName, 80)}: ${words(input)}\n<${input.url}|Open in Inlet>`), ...(excerpt === '' ? [] : [section(`>${excerpt}`)])],
    ...(settings.channel ? { channel: settings.channel } : {}),
    ...(settings.username ? { username: settings.username } : {}),
    ...(settings.iconEmoji ? { icon_emoji: settings.iconEmoji } : {}),
  };
}
