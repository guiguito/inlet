import type { SupportEntry } from '@/lib/support-inbox';
import { formatDateTime } from '@/lib/format';
import { FILTERED_WORDS, STATE_WORDS } from './parts';

/** Who an entry is by, for the team: a key and Inlet are named as such, never as somebody. */
export function authorOf({ author }: Pick<SupportEntry, 'author'>, userId: string, personName: string): string {
  if (author.kind === 'user') return author.id === userId ? 'You' : (author.name ?? 'Somebody who left');
  if (author.kind === 'key') return author.name ? `The key ${author.name}` : 'A key';
  if (author.kind === 'inlet') return 'Inlet';
  return author.name ?? personName;
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** SU-016: one change, as a sentence. `nameOf` gives a member by their ID. */
export function activityWords(entry: SupportEntry, userId: string, personName: string, nameOf: (id: string) => string): string {
  const who = authorOf(entry, userId, personName);
  const { kind, details } = entry.activity ?? { kind: '', details: {} };
  switch (kind) {
    case 'state_changed': {
      const to = details.to as keyof typeof STATE_WORDS;
      if (details.cause === 'auto_solved') return 'Solved by itself: nobody wrote for days';
      if (details.cause === 'snooze_ended') return 'Open again after its snooze';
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
      return details.until ? `${who} snoozed it until ${formatDateTime(text(details.until))}` : `${who} snoozed it until they write`;
    case 'snooze_ended':
      return details.reason === 'time' ? 'The snooze is over' : `The snooze ended${entry.author.kind === 'user' ? `: ${who === 'You' ? 'you' : who} ended it` : ': they wrote'}`;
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
