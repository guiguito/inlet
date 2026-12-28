import { and, desc, eq, lt } from 'drizzle-orm';
import type { SupportNotificationKind } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { projectCredentials, supportActivity, users } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { CHANNEL_PROBLEMS, SUPPORT_SLACK_HEADINGS, type ChannelProblem } from '../support-slack-message.js';

/** The activity log of a support database (SU-134). Every piece adds the kinds of what it records. */
export const SUPPORT_ACTIVITY_KINDS = ['settings_changed', 'key_replies_changed', 'member_invited', 'sender_blocked', 'sender_unblocked', 'conversation_deleted', 'conversations_unassigned', 'conversations_assigned', 'notifications_changed', 'conversations_held', 'mail_held', 'conversations_late', 'replies_proposed', 'tag_deleted', 'saved_reply_deleted', 'conversations_exported', 'person_exported', 'person_erased', 'channel_linked', 'channel_changed', 'channel_unlinked', 'address_added', 'address_changed', 'address_deleted', 'channel_problem', 'channel_recovered', 'restore_released', 'rule_added', 'rule_deleted', 'webhook_created', 'webhook_changed', 'webhook_secret_rotated', 'webhook_paused', 'webhook_resumed', 'webhook_deleted', 'webhook_disabled'] as const;

export type SupportActivityKind = (typeof SUPPORT_ACTIVITY_KINDS)[number];

/**
 * Called in the transaction of what it records. `principal` null means Inlet itself. `details`
 * holds counts, and settings before and after; never a text nor the address of a person: a support address is the team's. Returns the entry's ID.
 */
export async function recordSupportActivity(
  tx: Db,
  entry: { databaseId: string; kind: SupportActivityKind; principal: Principal | null; subjectId?: string; details?: Record<string, unknown> },
): Promise<number> {
  const actor = entry.principal ? actorOf(entry.principal) : { userId: null, credentialId: null };
  const [row] = await tx
    .insert(supportActivity)
    .values({
      supportDatabaseId: entry.databaseId,
      kind: entry.kind,
      actorUserId: actor.userId,
      actorCredentialId: actor.credentialId,
      subjectId: entry.subjectId ?? null,
      details: entry.details ?? {},
    })
    .returning({ id: supportActivity.id });
  return row!.id;
}

/** Newest first, a page at a time. An actor whose account or key is gone keeps its ID and has no name. */
export async function listSupportActivity(ctx: AppContext, databaseId: string, page: { before?: number | undefined; limit: number }) {
  const rows = await ctx.db
    .select({ entry: supportActivity, userName: users.displayName, keyLabel: projectCredentials.label })
    .from(supportActivity)
    .leftJoin(users, eq(users.id, supportActivity.actorUserId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, supportActivity.actorCredentialId))
    .where(and(eq(supportActivity.supportDatabaseId, databaseId), page.before === undefined ? undefined : lt(supportActivity.id, page.before)))
    .orderBy(desc(supportActivity.id))
    .limit(page.limit + 1);
  const activity = rows.slice(0, page.limit).map(({ entry, userName, keyLabel }) => {
    const kind = entry.kind as SupportActivityKind;
    return {
      id: entry.id,
      kind,
      summary: supportActivityWords(kind, entry.details),
      actor: entry.actorUserId
        ? { kind: 'user' as const, id: entry.actorUserId, name: userName }
        : entry.actorCredentialId
          ? { kind: 'key' as const, id: entry.actorCredentialId, name: keyLabel }
          : null,
      subjectId: entry.subjectId,
      details: entry.details,
      createdAt: entry.createdAt,
    };
  });
  return { activity, nextCursor: rows.length > page.limit ? String(activity.at(-1)!.id) : null };
}

// --- Words -----------------------------------------------------------------------------------------

type Facts = Record<string, unknown>;
const facts = (value: unknown): Facts => (typeof value === 'object' && value !== null ? (value as Facts) : {});
const some = (count: unknown, noun: string) => `${(typeof count === 'number' ? count : 0).toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;

/** The settings of a support database, and how the value of each is said. */
const SETTINGS: Record<string, { name: string; say?: (value: unknown) => string }> = {
  publicName: { name: 'public name' },
  keyReplyName: { name: 'name shown on key replies' },
  defaultLanguage: { name: 'default language', say: String },
  userTokensRequired: { name: 'user tokens required', say: (value) => (value ? 'yes' : 'no') },
  autoSolveDays: { name: 'automatic solving', say: (value) => (value === null ? 'off' : some(value, 'day')) },
  commonSignature: { name: 'common signature' },
  acknowledgements: { name: 'acknowledgement texts' },
  acknowledges: { name: 'acknowledgement', say: (value) => (value ? 'on' : 'off') },
  emailDelayMinutes: { name: 'delay before a reply is emailed', say: (value) => some(value, 'minute') },
  replyTargetHours: { name: 'reply target', say: (value) => (value === null ? 'off' : some(value, 'hour')) },
  ratings: { name: 'ratings', say: (value) => (value ? 'on' : 'off') },
  retentionMonths: { name: 'retention', say: (value) => (value === null ? 'without limit' : some(value, 'month')) },
};
/** Those of its Slack notifications. The webhook is a credential, and is named without its value. */
const SLACK_SETTINGS: typeof SETTINGS = {
  enabled: { name: 'sending', say: (value) => (value ? 'on' : 'off') },
  contentLevel: { name: 'what people write', say: (value) => (value === 'answers' ? 'the first 300 characters' : 'left out') },
  mutedKinds: { name: 'switched off', say: (value) => (value as SupportNotificationKind[]).map((kind) => SUPPORT_SLACK_HEADINGS[kind]).join(' and ') || 'nothing' },
  webhookUrl: { name: 'webhook' },
  messageTitle: { name: 'heading' },
  iconEmoji: { name: 'icon' },
};
function settingsChanged({ changed, before, after }: Facts, what: string, settings: typeof SETTINGS): string {
  if (!Array.isArray(changed) || changed.length === 0) return `${what} changed.`;
  const [was, is] = [facts(before), facts(after)];
  const each = (changed as string[]).map((field) => {
    const { name, say } = settings[field] ?? { name: field };
    return say && field in is ? `${name} from ${say(was[field] ?? null)} to ${say(is[field])}` : name;
  });
  return `${what} changed: ${each.join(', ')}.`;
}

const who = (kind: unknown) => (kind === 'device' ? 'a device' : kind === 'user' ? 'a user' : kind === 'address' ? 'an address' : kind === 'domain' ? 'a domain' : 'a person');

const webhook = ({ name }: Facts) => `webhook ${typeof name === 'string' ? name : 'of a program'}`;
const supportAddress = ({ address }: Facts) => `${typeof address === 'string' ? `The support address ${address}` : 'A support address'}`;

/** What an entry says to a person, here once for the interface and for MCP. The actor stands beside it. A new kind does not compile without its words. */
export function supportActivityWords(kind: SupportActivityKind, details: Facts): string {
  switch (kind) {
    case 'settings_changed': return settingsChanged(details, 'Settings', SETTINGS);
    case 'notifications_changed': return settingsChanged(details, 'Slack notifications', SLACK_SETTINGS);
    case 'key_replies_changed': return details.keyReplies ? 'Keys may reply to people.' : 'Keys may no longer reply to people.';
    case 'member_invited': return `Somebody was invited${typeof details.role === 'string' ? ` as ${details.role}` : ''}${details.scope === 'project' ? ' of the project' : ''}.`;
    case 'sender_blocked': return details.attached ? 'A conversation of a blocked device was attached to a user ID, who is blocked now.' : details.claimed ? 'A blocked device signed in, and its user is blocked now.' : `${who(details.kind).replace(/^a/, 'A')} was blocked.`;
    case 'sender_unblocked': return `The block of ${who(details.kind)} was lifted.`;
    case 'conversation_deleted': return details.number === undefined ? 'A conversation was deleted.' : `Conversation ${String(details.number)} was deleted.`;
    case 'conversations_unassigned': return `${some(details.count, 'conversation')} lost ${details.count === 1 ? 'its' : 'their'} assignee, who ${details.reason === 'access_removed' ? 'no longer has access' : 'may no longer reply'}.`;
    case 'conversations_assigned': return `${some(details.count, 'conversation')} ${details.count === 1 ? 'was' : 'were'} assigned at once.`;
    case 'conversations_held': return 'Conversations began to be held in Filtered, because too many were opened at once.';
    case 'mail_held': return 'New conversations by email began to go in Filtered, because too much mail arrived at once.';
    case 'conversations_late': return `${some(details.count, 'conversation')} had waited for longer than the reply target, and ${details.count === 1 ? 'was' : 'were'} announced together.`;
    case 'replies_proposed': return 'Replies were proposed, and wait for a member.';
    case 'tag_deleted': return `A tag was deleted, and taken from ${some(details.conversations, 'conversation')}.`;
    case 'saved_reply_deleted': return 'A saved reply was deleted.';
    case 'conversations_exported': return `Conversations were exported${typeof details.format === 'string' ? ` as ${details.format.toUpperCase()}` : ''}.`;
    case 'person_exported': return 'The conversations of one person were exported.';
    case 'person_erased': return `A person was erased, with ${some(details.conversations, 'conversation')}.`;
    case 'channel_linked': return 'Email was linked, and replies may leave by it.';
    case 'channel_changed': return 'The sender or the receiving domain of the email channel was changed.';
    case 'channel_unlinked': return `Email was unlinked${details.reason === 'email_database_deleted' ? ', since its email database was deleted' : ''}. ${some(details.addresses, 'support address').replace(/addresss$/, 'addresses')} went with it${details.repliesLost ? `, and ${some(details.repliesLost, 'reply').replace(/replys$/, 'replies')} that had not left` : ''}.`;
    case 'address_added': return `${supportAddress(details)} was added.`;
    case 'address_changed': return `${supportAddress(details)} was changed.`;
    case 'address_deleted': return `${supportAddress(details)} was deleted.`;
    case 'channel_problem': return `The email channel stopped working. ${CHANNEL_PROBLEMS[details.code as ChannelProblem] ?? 'Look at it in Channels.'}`;
    case 'channel_recovered': return 'The email channel works again.';
    case 'rule_added': return `A rule was added: ${details.options === undefined ? 'every new submission' : `the new submissions with ${details.options === 1 ? 'an answer' : `one of ${String(details.options)} answers`}`} of a feedback database ${details.options === undefined ? 'opens' : 'open'} a conversation.`;
    case 'rule_deleted': return 'A rule was removed: submissions open no conversation by it any more.';
    case 'webhook_created': return `The ${webhook(details)} was added.`;
    case 'webhook_changed': return `The ${webhook(details)} was changed.`;
    case 'webhook_secret_rotated': return `The secret of the ${webhook(details)} was replaced.`;
    case 'webhook_paused': return `The ${webhook(details)} was paused.`;
    case 'webhook_resumed': return `The ${webhook(details)} was resumed.`;
    case 'webhook_deleted': return `The ${webhook(details)} was deleted.`;
    case 'webhook_disabled': return `The ${webhook(details)} had failed for three days, and was disabled.`;
    case 'restore_released': return `It was released after a restore. ${some(details.unknown, 'reply').replace(/replys$/, 'replies')} may have left or not, and ${details.unknown === 1 ? 'is' : 'are'} sent again only by a person.`;
  }
}
