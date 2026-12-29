import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import type { SupportState, SupportView, TagColor } from '@inlet/shared/support-core';
import { api, type Member, type SupportDatabase, type SupportDatabasePatch } from '@/lib/api';
import type { MailSender, SupportRequester } from '@/lib/support-inbox';
import { errorText, useAct } from '@/components/email/parts';

/** What the panels of a support database share. */
export type SupportPanelProps = { database: SupportDatabase; role: Role | undefined; members: Member[]; /** Whoever is reading. */ userId: string };

/** Matrix 7.3: who changes what is not a setting. The API enforces it. */
export const canEdit = (role: Role | undefined) => role === 'admin' || role === 'creator';

export const STATE_WORDS: Record<SupportState, string> = { new: 'New', open: 'Open', waiting: 'Waiting for the person', solved: 'Solved' };
/** SU-110. */
export const VIEW_WORDS: Record<SupportView, string> = {
  to_answer: 'To answer',
  mine: 'Assigned to me',
  mentions: 'Mentions of me',
  unassigned: 'Unassigned',
  waiting: 'Waiting for the person',
  snoozed: 'Snoozed',
  solved: 'Solved',
  filtered: 'Filtered',
  all: 'All',
};
/** SU-063: why a conversation is in Filtered. */
export const FILTERED_WORDS: Record<string, string> = { held: 'Held: too many at once', spam: 'Marked as spam', blocked: 'From a blocked sender',
  automatic: 'An automatic message', too_many: 'Too many from one address', too_much_mail: 'Too much mail at once', lost: 'A message that was lost', conversation_full: 'Its conversation is full', database_full: 'The inbox is full',
};
/** SU-110: exact up to 1,000. Above, the server counts once a minute, and a figure to the unit would claim more than it knows. */
export const countWords = (count: number) => (count > 1_000 ? `about ${Number(count.toPrecision(2)).toLocaleString()}` : count.toLocaleString());

/** What turns the direction of the words after it, which are Inlet's. */
export const withoutDirection = (text: string) => text.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
/** Whether anybody can see something of it. A title or a subject of other characters alone would leave a link of nothing. */
export const isSeen = (text: string) => /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
const QUOTED_MAX = 80;
/**
 * What others wrote (a crash title, a subject), where Inlet speaks: between quotation marks that it cannot close,
 * in its own direction, and cut before it hides the rest of the sentence. Without them, a title is a statement of Inlet's.
 */
export function quoted(text: string): string {
  const plain = withoutDirection(text).replace(/["\u00AB\u00BB\u201C-\u201F\u2033\u2036\u300C-\u300F\u301D-\u301F\uFF02]/g, '').replace(/\s+/g, ' ').trim();
  if (!isSeen(plain)) return 'an empty text';
  return `“\u2068${plain.length > QUOTED_MAX ? `${plain.slice(0, QUOTED_MAX - 1)}…` : plain}\u2069”`;
}
/** A crash within a sentence. Null: not known, or not to this reader. */
export const crashWords = (title: string | null) => (title === null ? 'a crash group' : isSeen(title) ? `the crash ${quoted(title)}` : 'a crash without a name');
/** The same where it stands alone, as a link or a row. */
export const crashTitle = (title: string) => (isSeen(title) ? title : 'A crash without a name');
export const subjectOf = (subject: string) => (isSeen(subject) ? subject : 'No subject');
export const capital = (words: string) => words.replace(/^./, (first) => first.toUpperCase());

const BRIEF_MAX = 56;
/** A name or an address in a line that has to stay short, with its beginning and its end: of an address, the end is whose it is. Its title says all of it. */
export const brief = (text: string) => (text.length > BRIEF_MAX ? `${text.slice(0, BRIEF_MAX / 2)}…${text.slice(1 - BRIEF_MAX / 2)}` : text);

type Who = Pick<SupportRequester, 'name' | 'email' | 'emailCertainty' | 'userId' | 'userIdVerified'>;
/** Whoever wrote, by the best that is known of them: what a backend says goes before what anybody can type. A mail provider proves an address, and not the name that its holder chose. */
export const personName = ({ name, email, emailCertainty, userId, userIdVerified }: Who) => {
  // Without what turns the direction of the words after it: `claimed, not verified` stands there, also in a title or a toast.
  const proven = emailCertainty === 'verified' && !userIdVerified ? email : null;
  const known = withoutDirection(proven ?? name ?? (emailCertainty !== 'claimed' ? email : null) ?? (userIdVerified ? userId : null) ?? email ?? userId ?? '');
  return isSeen(known) ? known : 'Somebody without a name';
};
/** SU-103, journey 5.7: nothing but their own word says that they are who that name says. */
export const isClaimed = ({ name, email, emailCertainty, userId, userIdVerified }: Who) => !userIdVerified && emailCertainty !== 'vouched' && emailCertainty !== 'verified' && (name ?? email ?? userId) !== null;
export const CLAIMED = 'claimed, not verified';
/** SU-057: what is to be known of who sent an email, beside their address. Null: they take part, and are who they say. */
export const senderWords = ({ verified, partOfConversation }: MailSender): string | null =>
  partOfConversation ? (verified ? null : 'sender not verified') : `not part of this conversation${verified ? '' : ', sender not verified'}`;

/** How long, in the fewest words: a wait is compared at a glance. */
export function ageWords(since: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1_440).toLocaleString()} days`;
}

/** Whatever changes a conversation changes the list, its counts, and how many wait. */
export function useRefreshInbox(databaseId: string) {
  const queryClient = useQueryClient();
  return () => Promise.all(['support-conversation', 'support-conversations', 'support-search', 'support-waiting', 'support-tags', 'support-reach'].map((key) => queryClient.invalidateQueries({ queryKey: [key, databaseId] })));
}

/** SU-087: a colour repeats nothing the name does not say. The hues are those of the charts, which have both themes. */
export const TAG_COLOR: Record<TagColor, { word: string; value: string }> = {
  gray: { word: 'Grey', value: 'var(--muted-foreground)' },
  red: { word: 'Red', value: 'var(--series-8)' },
  orange: { word: 'Orange', value: 'var(--series-2)' },
  yellow: { word: 'Yellow', value: 'var(--series-4)' },
  green: { word: 'Green', value: 'var(--series-6)' },
  teal: { word: 'Teal', value: 'var(--series-3)' },
  blue: { word: 'Blue', value: 'var(--series-1)' },
  purple: { word: 'Purple', value: 'var(--series-7)' },
};
export function TagDot({ color }: { color: TagColor }) {
  return <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ background: TAG_COLOR[color].value }} />;
}

/** One change of the settings, with its failure where it was made (8.1). */
export function useSupportUpdate(database: SupportDatabase, success: string | ((patch: SupportDatabasePatch) => string), onSaved?: () => void) {
  const queryClient = useQueryClient();
  const update = useAct({
    mutationFn: (patch: SupportDatabasePatch) => api.updateSupportDatabase(database.id, patch),
    onSuccess: async (saved, patch) => {
      // Before what was typed is let go, so that the old value does not come back for a moment.
      queryClient.setQueryData(['support-database', database.id], saved);
      onSaved?.();
      await queryClient.invalidateQueries({ queryKey: ['support-databases', database.projectId] });
      toast.success(typeof success === 'string' ? success : success(patch));
    },
    // Without an answer it may have been done: what holds is read again.
    onError: () => queryClient.invalidateQueries({ queryKey: ['support-database', database.id] }),
  });
  return { ...update, problem: update.error ? errorText(update.error, 'The change did not complete. Try again.') : null };
}

export function OnlyAdmins({ role }: { role: Role | undefined }) {
  return role !== undefined && role !== 'admin' ? <p className="text-[13px] text-muted-foreground">Only an Admin can change these settings.</p> : null;
}

/** The cursors of the pages gone through, as `Pager` takes them. */
export function useCursors() {
  const [cursors, setCursors] = useState<string[]>([]);
  return { cursor: cursors.at(-1), index: cursors.length, back: () => setCursors((all) => all.slice(0, -1)), next: (cursor: string) => setCursors((all) => [...all, cursor]) };
}
