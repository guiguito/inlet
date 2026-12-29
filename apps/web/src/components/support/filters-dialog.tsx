import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type Member } from '@/lib/api';
import type { SupportFilter } from '@/lib/support-inbox';
import { Field, usePlace } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { languageName } from '@/lib/format';
import { STATE_WORDS } from './parts';

/** SU-110: what narrows a view, in the address under these names. `from` and `to` are days, the last one included. The page of
 * a crash group leads here with the last two (CR-122): they are not among the choices of the dialog, which leaves them as they are. */
export const FILTERS = ['channel', 'tag', 'assignee', 'priority', 'state', 'language', 'version', 'from', 'to', 'crashGroupId', 'waits'] as const;
export type Filters = Partial<Record<(typeof FILTERS)[number], string>>;

export function useFilters(): Filters {
  const { params } = usePlace();
  return Object.fromEntries(FILTERS.flatMap((name) => (params.get(name) ? [[name, params.get(name)!]] : [])));
}
/** Midnight where the reader is, or what was typed in the address, which the API then refuses by its name. */
const midnight = (day: string, after = 0) => {
  const [year, month, date] = day.split('-').map(Number);
  const at = new Date(year!, month! - 1, date! + after);
  return Number.isNaN(at.getTime()) ? day : at.toISOString();
};
export const asQuery = ({ channel, tag, assignee, priority, state, language, version, from, to, crashGroupId, waits }: Filters): SupportFilter => ({
  ...(channel ? { channel } : {}),
  ...(tag ? { tag } : {}),
  ...(assignee ? { assigneeId: assignee } : {}),
  ...(priority ? { priority } : {}),
  ...(state ? { state } : {}),
  ...(language ? { language } : {}),
  ...(version ? { appVersion: version } : {}),
  ...(from ? { from: midnight(from) } : {}),
  ...(to ? { to: midnight(to, 1) } : {}),
  ...(crashGroupId ? { crashGroupId, ...(waits === 'true' ? { waits } : {}) } : {}),
});

/** Each filter that is on, in words. */
export function filterWords(filters: Filters, nameOf: (id: string) => string, tagName: (id: string) => string, crash: string | null): { name: (typeof FILTERS)[number]; words: string }[] {
  const words = (name: (typeof FILTERS)[number], value: string): string => {
    switch (name) {
      case 'channel':
        return value === 'email' ? 'Began by email' : 'Did not begin by email';
      case 'tag':
        return `Tag ${tagName(value)}`;
      case 'assignee':
        return `Assigned to ${nameOf(value)}`;
      case 'priority':
        return value === 'urgent' ? 'Urgent' : 'Not urgent';
      case 'state':
        return STATE_WORDS[value as keyof typeof STATE_WORDS] ?? value;
      case 'language':
        return languageName(value) ?? value;
      case 'version':
        return `Version ${value}`;
      case 'from':
        return `Since ${value}`;
      case 'to':
        return `Until ${value}`;
      case 'crashGroupId':
        return crash === null ? 'Linked to a crash group' : `Linked to ${crash}`;
      case 'waits':
        return 'Waits for that crash to be fixed';
    }
  };
  return FILTERS.flatMap((name) => (filters[name] && (name !== 'waits' || (filters.crashGroupId && filters.waits === 'true')) ? [{ name, words: words(name, filters[name]) }] : []));
}

export function FiltersDialog({ databaseId, members, onClose }: { databaseId: string; members: Member[]; onClose: () => void }) {
  const { go } = usePlace();
  const [draft, setDraft] = useState<Filters>(useFilters());
  const [language, setLanguage] = useState(draft.language ?? '');
  const tags = useQuery({ queryKey: ['support-tags', databaseId], queryFn: () => api.listSupportTags(databaseId) });
  const set = (name: keyof Filters) => (event: { target: { value: string } }) => setDraft({ ...draft, [name]: event.target.value });
  const select = (id: string, name: keyof Filters, options: [string, string][]) => (
    <select id={id} className="select-native w-full" value={draft[name] ?? ''} onChange={set(name)}>
      <option value="">Any</option>
      {options.map(([value, words]) => (
        <option key={value} value={value}>
          {words}
        </option>
      ))}
    </select>
  );
  const known = languageName(language);
  const apply = (filters: Filters) => {
    go(Object.fromEntries(FILTERS.map((name) => [name, filters[name]?.trim() || null])));
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            apply({ ...draft, language: known ? language : '' });
          }}
        >
          <DialogHeader>
            <DialogTitle>Narrow the view</DialogTitle>
            <DialogDescription>The address of the page keeps it, so you can send it to a colleague.</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 sm:gap-4">
            <Field label="Tag">{(id) => select(id, 'tag', (tags.data ?? []).map((tag) => [tag.id, tag.name]))}</Field>
            <Field label="Assigned to">{(id) => select(id, 'assignee', members.filter((member) => member.effectiveRole !== 'viewer').map((member) => [member.userId, member.displayName]))}</Field>
            <Field label="State">{(id) => select(id, 'state', Object.entries(STATE_WORDS))}</Field>
            <Field label="Priority">
              {(id) =>
                select(id, 'priority', [
                  ['urgent', 'Urgent'],
                  ['normal', 'Not urgent'],
                ])
              }
            </Field>
            <Field label="How it began">
              {(id) =>
                select(id, 'channel', [
                  ['email', 'By email'],
                  ['app', 'Not by email'],
                ])
              }
            </Field>
            <Field label="Language" hint={language && !known ? 'No language has that code.' : (known ?? 'A code, such as fr. It takes fr-CA too.')}>
              {(id, hint) => <Input id={id} value={language} maxLength={35} spellCheck={false} autoCapitalize="none" aria-describedby={hint} onChange={(event) => setLanguage(event.target.value)} />}
            </Field>
            <Field label="App version">{(id) => <Input id={id} value={draft.version ?? ''} maxLength={64} spellCheck={false} onChange={set('version')} />}</Field>
            <Field label="Began on or after">{(id) => <Input id={id} type="date" min="2000-01-01" max="2099-12-30" value={draft.from ?? ''} onChange={set('from')} />}</Field>
            <Field label="Began on or before">{(id) => <Input id={id} type="date" min="2000-01-01" max="2099-12-30" value={draft.to ?? ''} onChange={set('to')} />}</Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => apply({})}>
              Clear all
            </Button>
            <Button type="submit" disabled={language !== '' && !known}>
              Show them
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
