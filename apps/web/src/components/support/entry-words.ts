import type { CrashLink, SupportConversation, SupportEntry } from '@/lib/support-inbox';
import { formatDateTime } from '@/lib/format';
import { FILTERED_WORDS, STATE_WORDS } from './parts';

/** Who an entry is by, for the team: a key and Inlet are named as such, never as somebody. */
export function authorOf({ author }: Pick<SupportEntry, 'author'>, userId: string, personName: string): string {
  if (author.kind === 'user') return author.id === userId ? 'You' : (author.name ?? 'Somebody who left');
  if (author.kind === 'key') return author.name ? `The key ${author.name}` : 'A key';
  if (author.kind === 'inlet') return 'Inlet';
  return author.name ?? personName;
}

/** The crash named within a sentence, in its own direction, and cut where it would hide the rest of it. */
const crashWords = (title: string | null) => (title === null ? 'a crash group' : `the crash “\u2068${title.length > 80 ? `${title.slice(0, 79)}…` : title}\u2069”`);
/** SU-015: why a conversation that waited for a crash group is back. */
const BACK: Record<string, string> = { group_resolved: 'was resolved', group_ignored: 'is now ignored', group_deleted: 'was deleted' };

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** SU-016: one change, as a sentence. `nameOf` gives a member by their ID, `crashOf` a crash group's title, to who can read it. */
export function activityWords(entry: SupportEntry, userId: string, personName: string, nameOf: (id: string) => string, crashOf: (groupId: string) => string | null): string {
  const who = authorOf(entry, userId, personName);
  const { kind, details } = entry.activity ?? { kind: '', details: {} };
  switch (kind) {
    case 'state_changed': {
      const to = details.to as keyof typeof STATE_WORDS;
      if (details.cause === 'auto_solved') return 'Solved by itself: nobody wrote for days';
      if (details.cause === 'snooze_ended') return 'Open again after its snooze';
      if (details.cause === 'group_regressed') return 'Open again: the crash came back';
      if (details.cause === 'assigned') return 'Open, since somebody has it';
      if (details.cause === 'merged_for_team') return 'Open, since one of the two waited for you';
      if (to === 'solved') return `${who} solved it`;
      if (details.from === 'solved') return details.cause === 'person_message' ? 'Open again: they wrote' : `${who} opened it again`;
      if (details.cause === 'person_message') return 'Open: they wrote';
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
      return `${who} changed the subject from “${text(details.from)}”`;
    case 'tag_added':
      return `${who} added the tag ${text(details.name)}`;
    case 'tag_removed':
      return `${who} removed the tag ${text(details.name)}`;
    case 'snoozed':
      if (details.groupId) return `${who} snoozed it until ${crashWords(crashOf(text(details.groupId)))} is fixed`;
      return details.until ? `${who} snoozed it until ${formatDateTime(text(details.until))}` : `${who} snoozed it until they write`;
    case 'snooze_ended':
      if (BACK[text(details.reason)]) return `The snooze is over: ${crashWords(crashOf(text(details.groupId)))} ${BACK[text(details.reason)]}`;
      return details.reason === 'time' ? 'The snooze is over' : `The snooze ended${entry.author.kind === 'person' ? ': they wrote' : `: ${who === 'You' ? 'you' : who} ended it`}`;
    case 'crash_linked':
      return `${who} linked it to ${crashWords(crashOf(text(details.groupId)))}`;
    case 'crash_unlinked':
      return `${who} removed the link to ${crashWords(crashOf(text(details.groupId)))}`;
    case 'group_regressed': {
      const crash = crashWords(crashOf(text(details.groupId)));
      return `${crash[0]!.toUpperCase()}${crash.slice(1)} came back after it was resolved`;
    }
    case 'filtered':
      return `Moved to Filtered. ${FILTERED_WORDS[text(details.reason)] ?? ''}`;
    case 'restored':
      return `${who} brought it back from Filtered`;
    case 'merged':
      return `${who} merged conversation ${String(details.number)} into this one`;
    default:
      return 'Something changed';
  }
}

/** What says that the links of a conversation, or the crash groups they lead to, are not what they were. */
export const aboutCrash = ({ activity }: SupportEntry) => activity !== null && typeof activity.details.groupId === 'string';

/**
 * SU-015, journey 5.2: why a conversation that waited for a crash is back, until somebody has answered. The release is
 * what the link holds, so it is told to who can read the crash group, and only while the group is still resolved.
 */
export function backWords({ entries, state, ...snooze }: SupportConversation, links: CrashLink[] | undefined): { words: string; release: string | null } | null {
  if (state === 'solved' || snooze.snoozedUntil || snooze.snoozedUntilReply || snooze.snoozedGroup) return null;
  const last = entries.findLast(({ kind, activity }) => kind === 'reply' || activity?.kind === 'group_regressed' || activity?.kind === 'snooze_ended')?.activity;
  if (last?.kind === 'group_regressed') return { words: 'came back after it was resolved', release: null };
  const reason = text(last?.details.reason);
  if (reason !== 'group_resolved') return BACK[reason] ? { words: BACK[reason], release: null } : null;
  const link = links?.find(({ groupId }) => groupId === last!.details.groupId);
  return { words: 'is resolved', release: link?.readable && link.state === 'resolved' ? link.resolvedIn : null };
}
