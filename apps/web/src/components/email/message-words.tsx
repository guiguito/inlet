import { useQuery } from '@tanstack/react-query';
import { messagesApi, type Actor, type LoggedMessage, type MessageState } from '@/lib/email-messages';
import { formatDateTime, languageName } from '@/lib/format';
import { peopleKey, usePeople } from './parts';

/** A message in words: what it is, where it stands, what it waits for and what happened to it (EM-090 to EM-092), for every page that names one. */

export const inWords = (code: string) => code.replaceAll('_', ' ').replace(/^./, (first) => first.toUpperCase());

export const KIND_WORDS: Record<string, string> = { transactional: 'Message', confirmation: 'Confirmation message', welcome: 'Welcome message', already_subscribed: 'Already subscribed', test: 'Test message', diagnostic: 'Diagnostic message', campaign: 'Campaign', issue: 'Issue of a newsletter', support: 'Support' };
type Tone = 'good' | 'warn' | 'bad' | 'paused' | 'waiting';
export const MESSAGE_STATES: Record<MessageState, { words: string; tone: Tone; explains: string }> = {
  pending: { words: 'Held', tone: 'paused', explains: 'It waits for a person.' },
  queued: { words: 'Waiting to leave', tone: 'waiting', explains: 'It has not been handed to the provider.' },
  sending: { words: 'Leaving', tone: 'waiting', explains: 'It is being handed to the provider.' },
  accepted: { words: 'Taken by the provider', tone: 'waiting', explains: 'The provider has it, and has not said more yet.' },
  delivered: { words: 'Delivered', tone: 'good', explains: 'The recipient’s mail server took it. Whether they read it, nobody can know for sure.' },
  bounced: { words: 'Bounced', tone: 'bad', explains: 'The recipient’s mail server refused it.' },
  failed: { words: 'Failed', tone: 'bad', explains: 'The provider refused it, or every attempt failed.' },
  unknown: { words: 'Outcome unknown', tone: 'warn', explains: 'It may have left: no answer came, or a backup brought it back. An event settles it when one comes.' },
  canceled: { words: 'Canceled', tone: 'warn', explains: 'It was withdrawn before it left.' },
  skipped: { words: 'Not sent', tone: 'warn', explains: 'It was stopped before it left.' },
};
export const stateWords = (state: string) => MESSAGE_STATES[state as MessageState]?.words ?? inWords(state);
const WHY: Record<string, string> = {
  canceled: 'by your team', connection_deleted: 'its connection was deleted', address_changed: 'the address changed', content_invalid: 'its content could not be made', rejected: 'refused by the provider', retries_exhausted: 'every attempt failed', authentication: 'refused for its authentication',
   suppressed: 'suppressed', not_subscribed: 'not subscribed', marketing_paused: 'marketing paused', frequency_cap: 'over the frequency cap', contact_deleted: 'contact deleted', restored_from_backup: 'restored from a backup', content_expired: 'its content was not to be kept longer', dropped: 'dropped by your team', asked_again: 'a newer one took its place', not_waiting: 'nobody had an answer to give any more', support_unlinked: 'its support database was unlinked', support_database_deleted: 'its support database was deleted', conversation_deleted: 'its conversation was deleted',
};
export const whyWords = (reason: string) => WHY[reason] ?? inWords(reason).toLowerCase();
export const EVENT_WORDS: Record<string, string> = {
  queued: 'Written',
  accepted: 'Taken by the provider',
  delayed: 'Delayed',
  delivered: 'Delivered',
  bounced: 'Bounced',
  complained: 'Reported as spam',
  opened: 'Opened',
  clicked: 'Clicked',
  unsubscribed: 'Unsubscribed from a message',
  failed: 'Failed',
  suppressed: 'On the provider’s own list',
  informational: 'News from the provider',
};

export const WAITS: Record<string, string> = {
  hold: 'this email database is held after a restore',
  connection: 'the connection does not send now',
  domain: 'its domain is paused, or not verified yet',
  quota: 'the quota of the day is used up',
  retry: 'the provider asked to try again later',
  schedule: 'its time has not come',
  turn: 'other messages go first',
  warmup: 'the warm-up plan has no more room today',
  person: 'a person has to release it',
  sending: 'its campaign is paused or held',
  wave: 'its wave has not been released',
  winner: 'the version that wins the test of its campaign is not chosen yet',
  quiet_hours: 'it is night where its recipient is',
};
export const waitText = (waiting: NonNullable<LoggedMessage['waitingFor']>) => waiting.reason === 'schedule' && waiting.until ? `it leaves on ${formatDateTime(waiting.until)}` : `${WAITS[waiting.reason] ?? 'it waits'}${waiting.until ? `, until ${formatDateTime(waiting.until)}` : ''}`;

// --- What names a message is written with. Here, and not beside the editor, so that reading the log does not load it. -------

export const calledLanguage = (code: string) => languageName(code) ?? code;

export function useTemplates() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'templates'), queryFn: () => messagesApi.templates(database.id) });
}

/** A colleague, a key, or somebody who left. */
export function useActorName() {
  const { members } = usePeople();
  return (actor: Actor) => (actor === null ? 'somebody who left' : actor.kind === 'key' ? 'an API key' : (members.find(({ userId }) => userId === actor.id)?.displayName ?? 'somebody who left'));
}
