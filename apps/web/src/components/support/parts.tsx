import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import type { SupportState, SupportView, TagColor } from '@inlet/shared/support-core';
import { api, type Member, type SupportDatabase, type SupportDatabasePatch } from '@/lib/api';
import { errorText, useAct } from '@/components/email/parts';

/** What the panels of a support database share. */
export type SupportPanelProps = { database: SupportDatabase; role: Role | undefined; members: Member[] };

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
