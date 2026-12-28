import type { CrashLink, SupportConversation, SupportEntry } from '@/lib/support-inbox';
import { formatDateTime } from '@/lib/format';
import { FILTERED_WORDS, STATE_WORDS, capital, crashWords, quoted, senderWords } from './parts';

/** Who an entry is by, for the team: a key and Inlet are named as such, never as somebody. */
export function authorOf({ author, email }: Pick<SupportEntry, 'author' | 'email'>, userId: string, personName: string): string {
  if (author.kind === 'user') return author.id === userId ? 'You' : (author.name ?? 'Somebody who left');
  if (author.kind === 'key') return author.name ? `The key ${author.name}` : 'A key';
  if (author.kind === 'inlet') return 'Inlet';
  // Of an email its address: the name in it is whatever its sender chose.
  if (email) return email.sender ?? 'An unknown sender';
  return author.name ?? personName;
}

/** SU-015: why a conversation that waited for a crash group is back. It stays true, whatever becomes of the group. */
const BACK: Record<string, string> = { group_resolved: 'was resolved', group_ignored: 'was ignored', group_deleted: 'was deleted' };

/** Who a message by email was from that did something nobody proves the person did (SU-055). Null: they wrote. */
const mailWords = ({ entryId, sender, verified, partOfConversation }: Record<string, unknown>): string | null => {
  if (entryId === undefined) return null;
  const about = senderWords({ sender: null, verified: verified === true, partOfConversation: partOfConversation === true });
  return `an email came from ${typeof sender === 'string' ? sender : 'an unknown sender'}${about === null ? '' : ` (${about})`}`;
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** SU-016: one change, as a sentence. `nameOf` gives a member by their ID, `crashOf` a crash group's title, to who can read it. */
export function activityWords(entry: SupportEntry, userId: string, personName: string, nameOf: (id: string) => string, crashOf: (groupId: string) => string | null, addressOf: (participantId: string) => string | null = () => null): string {
  const who = authorOf(entry, userId, personName);
  const { kind, details } = entry.activity ?? { kind: '', details: {} };
  switch (kind) {
    case 'state_changed': {
      const to = details.to as keyof typeof STATE_WORDS;
      if (details.cause === 'auto_solved') return 'Solved by itself: nobody wrote for days';
      if (details.cause === 'snooze_ended') return 'Open again after its snooze';
      if (details.cause === 'group_regressed') return 'Open again: the crash came back';
      if (details.cause === 'rated_no') return 'Open again: they said it did not solve their problem';
      if (details.cause === 'delivery_failed') return 'Open again: they did not receive a reply by email';
      if (details.cause === 'assigned') return 'Open, since somebody has it';
      if (details.cause === 'merged_for_team') return 'Open, since one of the two waited for you';
      if (to === 'solved') return `${who} solved it`;
      if (details.from === 'solved') return details.cause === 'person_message' || details.cause === 'unseen_message' ? `Open again: ${mailWords(details) ?? 'they wrote'}` : `${who} opened it again`;
      if (details.cause === 'person_message' || details.cause === 'unseen_message') return `Open: ${mailWords(details) ?? 'they wrote'}`;
      if (to === 'waiting') return 'Now waiting for the person';
      return `${who} marked it as ${(STATE_WORDS[to] ?? '').toLowerCase()}`;
    }
    case 'assigned': {
      const to = details.to === null ? null : text(details.to);
      if (details.reason) return `Assigned to nobody: ${nameOf(text(details.from))} can no longer reply here`;
      if (to === null) return `${who} assigned it to nobody`;
      if (entry.author.kind === 'user' && to === entry.author.id) return `${who} took it`;
      return `${who} assigned it to ${to === userId ? 'you' : nameOf(to)}`;
    }
    case 'priority_changed':
      return details.to === 'urgent' ? `${who} marked it as urgent` : `${who} marked it as not urgent`;
    case 'subject_changed':
      return `${who} changed the subject from ${quoted(text(details.from))}`;
    case 'tag_added':
      return `${who} added the tag ${text(details.name)}`;
    case 'tag_removed':
      return `${who} removed the tag ${text(details.name)}`;
    case 'snoozed':
      if (details.groupId) return `${who} snoozed it until ${crashWords(crashOf(text(details.groupId)))} is fixed`;
      return details.until ? `${who} snoozed it until ${formatDateTime(text(details.until))}` : `${who} snoozed it until they write`;
    case 'snooze_ended':
      if (BACK[text(details.reason)]) return `The snooze is over: ${crashWords(crashOf(text(details.groupId)))} ${BACK[text(details.reason)]}`;
      if (details.reason === 'delivery_failed') return 'The snooze is over: they did not receive the reply it waited on';
      return details.reason === 'time' ? 'The snooze is over' : `The snooze ended${entry.author.kind === 'person' ? `: ${mailWords(details) ?? 'they wrote'}` : `: ${who === 'You' ? 'you' : who} ended it`}`;
    case 'crash_linked':
      return `${who} linked it to ${crashWords(crashOf(text(details.groupId)))}`;
    case 'crash_unlinked':
      return `${who} removed the link to ${crashWords(crashOf(text(details.groupId)))}`;
    case 'group_regressed':
      return `${capital(crashWords(crashOf(text(details.groupId))))} came back after it was resolved`;
    case 'filtered':
      return `Moved to Filtered. ${FILTERED_WORDS[text(details.reason)] ?? ''}`;
    case 'restored':
      return `${who} brought it back from Filtered`;
    case 'merged':
      return `${who} merged conversation ${String(details.number)} into this one`;
    case 'channel_closed':
      return 'Email is no longer linked: nobody can answer this message by email';
    case 'participant_added':
      return `${who} added ${typeof details.address === 'string' ? details.address : 'somebody'}, who receives the replies from here on`;
    case 'participant_removed':
      return `${who} removed ${typeof details.address === 'string' ? details.address : 'somebody'}, who receives nothing more`;
    case 'address_changed':
      return `${who} changed the address that replies to the person go to`;
    case 'attached':
      return `${who} attached it to a verified user ID: that person reads it in the app`;
    case 'email_outcome':
      return `${details.outcome === 'delivered' ? 'A reply arrived by email at' : 'A reply did not arrive by email at'} ${details.oldAddress === true ? 'an address that is no longer theirs' : (addressOf(text(details.participantId)) ?? 'the address of somebody who was added')}`;
    case 'opened_from_submission': {
      const left = Array.isArray(details.leftOut) ? (details.leftOut as { reason?: unknown }[]) : [];
      const without = left.length === 0 ? '' : `, without ${left.length === 1 ? 'one image' : `${left.length} images`} it had${left.some(({ reason }) => reason === 'held') ? ': too many were opened at once' : ''}`;
      return `${entry.author.kind === 'inlet' ? 'A rule' : who} opened it from a submission${without}`;
    }
    case 'sent_again':
      return `${who} sent a reply again by email`;
    default:
      return 'Something changed';
  }
}

/** What says that the links of a conversation, or the crash groups they lead to, are not what they were. */
export const aboutCrash = ({ activity }: SupportEntry) => activity !== null && typeof activity.details.groupId === 'string';

/**
 * SU-015, journey 5.2: why a conversation that waited for a crash is back, until somebody has answered. How the crash stands now
 * is what its link says, to who can read it, and it decides the sentence. To others, only what happened.
 */
export function backWords({ entries, state, ...snooze }: SupportConversation, links: CrashLink[] | undefined): { words: string; release: string | null } | null {
  if (state === 'solved' || snooze.snoozedUntil || snooze.snoozedUntilReply || snooze.snoozedGroup) return null;
  const last = entries.findLast(({ kind, activity }) => kind === 'reply' || activity?.kind === 'group_regressed' || activity?.kind === 'snooze_ended')?.activity;
  const regressed = last?.kind === 'group_regressed';
  const reason = text(last?.details.reason);
  const happened = regressed ? 'came back after it was resolved' : BACK[reason];
  if (!happened) return null;
  const link = links?.find(({ groupId }) => groupId === last!.details.groupId);
  const says = (words: string, release: string | null = null) => ({ words, release });
  if (!link || reason === 'group_deleted') return says(happened);
  const then = regressed ? 'came back' : happened;
  if (!link.readable) return says(link.deleted ? `${then}, and was deleted since` : happened);
  if (link.state === 'resolved') return says(reason === 'group_resolved' ? 'is resolved' : `${then}, and is now resolved`, link.resolvedIn);
  if (link.state === 'ignored') return says(reason === 'group_ignored' ? 'is now ignored' : `${then}, and is now ignored`);
  return says(regressed ? happened : `${then}, and is open again`);
}
