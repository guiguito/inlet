import { useId, useState } from 'react';
import { TagIcon, XIcon } from 'lucide-react';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { Member } from '@/lib/api';
import { inboxApi, type SupportBulkChange, type SupportConversationRow } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Choice, Field, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { pluralize } from '@/lib/format';
import { SnoozeDialog } from './conversation-dialogs';
import { useRefreshInbox } from './parts';
import { SnoozeMenu } from './snooze-menu';
import { TagNames } from './tag-bar';

/** SU-088: what `POST …/bulk` takes at once. */
export const BULK_MAX = 200;

type Change = SupportBulkChange & { spam?: true };
/** The API answers a code for each: the same thing said of the change that was asked. */
function whyWords(code: string, change: Change): string {
  if (code === 'conversation_not_found') return 'it was deleted meanwhile';
  if (code === 'validation_failed' && change.snooze && 'crashGroupId' in change.snooze) return 'it is solved, or no longer linked to that crash';
  if (code === 'validation_failed' && change.snooze) return 'it is solved, and a solved conversation cannot be snoozed';
  if (code === 'support_limit_reached') return 'this support database holds as many tags as it can';
  return code === 'internal_error' || code === 'support_busy' ? 'Inlet failed at it. Try again' : `Inlet refused it (${code})`;
}

export type Outcome = { did: string; refused: { row: SupportConversationRow | undefined; id: string; why: string }[] };

/** The same thing on every conversation that is selected (SU-088). Replies are not among them: they are written one at a time. */
export function BulkBar({ databaseId, crash, onSnoozeOpen, selected, members, userId, onClear, onDone }: { databaseId: string; /** The open crash group that the whole list is linked to, when it is narrowed to one. */ crash: { groupId: string; title: string } | null; onSnoozeOpen: () => void; selected: Map<string, SupportConversationRow>; members: Member[]; userId: string; onClear: () => void; onDone: (outcome: Outcome) => void }) {
  const refresh = useRefreshInbox(databaseId);
  const [asking, setAsking] = useState<'tag' | 'snooze' | 'spam' | null>(null);
  const act = useAct({
    mutationFn: ({ change }: { change: Change; did: string }) => inboxApi.changeMany(databaseId, [...selected.keys()], change),
    onSuccess: async ({ changed, refused }, { change, did }) => {
      setAsking(null);
      onDone({ did: `${pluralize(changed, 'conversation')} ${did}.`, refused: refused.map(({ id, code }) => ({ id, row: selected.get(id), why: whyWords(code, change) })) });
      await refresh();
    },
  });
  const run = (did: string, change: Change) => act.mutate({ did, change });
  const problem = act.error ? errorText(act.error) : null;
  const count = pluralize(selected.size, 'conversation');
  const assignable = members.filter(({ effectiveRole }) => effectiveRole !== 'viewer').toSorted((a, b) => Number(b.userId === userId) - Number(a.userId === userId));
  const menu = (words: string, items: { words: string; run: () => void }[]) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="px-2.5" disabled={act.isPending}>
          {words}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-72">
        {items.map((item) => (
          <DropdownMenuItem key={item.words} onSelect={item.run}>
            {item.words}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return (
    <div role="group" aria-label="Selected conversations" className="space-y-2 border-b bg-primary/8 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <p role="status" className="numeric text-[13px] font-medium">
          {act.isPending ? 'Changing them' : `${selected.size.toLocaleString()} selected`}
          {selected.size === BULK_MAX ? ', the most at once' : ''}
        </p>
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={onClear}>
          <XIcon />
          Clear
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {menu('Assign', [...assignable.map((member) => ({ words: member.userId === userId ? 'Me' : member.displayName, run: () => run(member.userId === userId ? 'assigned to you' : `assigned to ${member.displayName}`, { assigneeId: member.userId }) })), { words: 'Nobody', run: () => run('assigned to nobody', { assigneeId: null }) }])}
        {menu('State', [
          { words: 'Solve', run: () => run('solved', { state: 'solved' }) },
          { words: 'Mark as open', run: () => run('marked as open', { state: 'open' }) },
          { words: 'Mark as waiting for the person', run: () => run('marked as waiting', { state: 'waiting' }) },
        ])}
        <Button variant="outline" size="sm" className="px-2.5" disabled={act.isPending} onClick={() => setAsking('tag')}>
          <TagIcon />
          Tag
        </Button>
        <SnoozeMenu snoozed crashes={crash ? [crash] : []} onOpenChange={(open) => open && onSnoozeOpen()} disabled={act.isPending} onSnooze={(snooze) => run(snooze ? 'snoozed' : 'no longer snoozed', { snooze })} onDate={() => setAsking('snooze')} />
        <Button variant="outline" size="sm" className="px-2.5" disabled={act.isPending} onClick={() => setAsking('spam')}>
          Spam
        </Button>
      </div>
      {asking === null ? <Problem>{problem}</Problem> : null}
      {asking === 'tag' ? <TagDialog databaseId={databaseId} count={count} busy={act.isPending} problem={problem} onClose={() => (act.reset(), setAsking(null))} onRun={(name, on) => run(on ? `tagged ${name}` : `no longer tagged ${name}`, { tags: on ? { add: [name] } : { remove: [name] } })} /> : null}
      {asking === 'snooze' ? <SnoozeDialog onClose={() => setAsking(null)} onSnooze={(snooze) => run('snoozed', { snooze })} /> : null}
      <ConfirmDialog
        open={asking === 'spam'}
        onOpenChange={(open) => !open && (act.reset(), setAsking(null))}
        title={`Mark ${count} as spam?`}
        confirmLabel="Mark as spam"
        pendingLabel="Marking"
        pending={act.isPending}
        onConfirm={() => run('marked as spam', { spam: true })}
        description={<p>They leave the inbox for Filtered. You can bring each back for 30 days. Then they are deleted, with their images, and that cannot be undone. Nobody is told.</p>}
      >
        <Problem>{problem}</Problem>
      </ConfirmDialog>
    </div>
  );
}

function TagDialog({ databaseId, count, busy, problem, onRun, onClose }: { databaseId: string; count: string; busy: boolean; problem: string | null; onRun: (name: string, on: boolean) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const [on, setOn] = useState(true);
  const names = useId();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            onRun(name.trim(), on);
          }}
        >
          <DialogHeader>
            <DialogTitle>Tag {count}</DialogTitle>
            <DialogDescription>A name that is not used yet makes a new tag.</DialogDescription>
          </DialogHeader>
          <Field label="Tag">{(id) => <Input id={id} autoFocus required autoComplete="off" list={names} value={name} maxLength={SUPPORT_LIMITS.tagNameMax} onChange={(event) => setName(event.target.value)} />}</Field>
          <TagNames id={names} databaseId={databaseId} />
          <RadioGroup aria-label="What to do with it" className="gap-2.5" value={on ? 'add' : 'remove'} onValueChange={(value) => setOn(value === 'add')}>
            <Choice value="add" label="Add it" explains="To those that do not have it yet." />
            <Choice value="remove" label="Take it off" explains="From those that have it." />
          </RadioGroup>
          <Problem>{problem}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || name.trim() === ''}>
              {on ? 'Add the tag' : 'Take the tag off'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
