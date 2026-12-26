import { useState } from 'react';
import { DownloadIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { SupportView } from '@inlet/shared/support-core';
import { api, type SupportPerson } from '@/lib/api';
import { inboxApi, type SupportFilter } from '@/lib/support-inbox';
import { Choice, Field, MenuWords, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { pluralize } from '@/lib/format';

/** SU-141: whoever can read may export what a view and its filters select, the whole inbox, or what is held about one person. */
export function ExportMenu({ databaseId, view, filter }: { databaseId: string; view: SupportView; filter: SupportFilter }) {
  const [asking, setAsking] = useState(false);
  // Mine and Mentions are of whoever reads, and an export is of the database.
  const narrowed = view !== 'mine' && view !== 'mentions' && (view !== 'all' || Object.keys(filter).length > 0);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label="Export" title="Export">
            <DownloadIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-72">
          {narrowed ? (
            <>
              <DropdownMenuItem asChild>
                <a href={inboxApi.exportHref(databaseId, 'csv', { view, ...filter })} download>
                  <MenuWords label="This view, as CSV" hint="With its filters, on every page" />
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <a href={inboxApi.exportHref(databaseId, 'json', { view, ...filter })} download>
                  <MenuWords label="This view, as JSON" hint="With every message and note" />
                </a>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem asChild>
            <a href={inboxApi.exportHref(databaseId, 'csv')} download>
              <MenuWords label="All conversations, as CSV" hint="One row each" />
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a href={inboxApi.exportHref(databaseId, 'json')} download>
              <MenuWords label="All conversations, as JSON" hint="With every message and note" />
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setAsking(true)}>
            <MenuWords label="One person…" hint="To answer somebody who asks what you hold about them" />
          </DropdownMenuItem>
          <p className="px-2 py-1.5 text-xs text-muted-foreground">Images are named, and not in the file. “All conversations” leaves out what is in Filtered.</p>
        </DropdownMenuContent>
      </DropdownMenu>
      {asking ? <PersonDialog databaseId={databaseId} onClose={() => setAsking(false)} /> : null}
    </>
  );
}

const KINDS: { value: SupportPerson['kind']; label: string; explains: string }[] = [
  { value: 'user', label: 'User ID', explains: 'The one your app gives Inlet.' },
  { value: 'address', label: 'Email address', explains: 'In any letter case.' },
  { value: 'installation', label: 'Installation ID', explains: 'Of one app on one device.' },
];
const THEIRS = { user: 'Their user ID', address: 'Their email address', installation: 'Their installation ID' };

function PersonDialog({ databaseId, onClose }: { databaseId: string; onClose: () => void }) {
  const [kind, setKind] = useState<SupportPerson['kind']>('user');
  const [id, setId] = useState('');
  // A request with a body, since an address must not be in one's history: the file is made here.
  const save = useAct({
    mutationFn: () => api.exportSupportPerson(databaseId, { kind, id: id.trim() }),
    onSuccess: (person) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(person, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `inlet-${databaseId}-person-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      const certain = pluralize(person.conversations.length, 'conversation');
      toast.success(person.claimed.length > 0 ? `${certain} exported, and ${person.claimed.length.toLocaleString()} that may be somebody else’s, apart.` : `${certain} exported.`);
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Export what is held about one person</DialogTitle>
            <DialogDescription>
              One JSON file with their messages, the answers they were sent and what is known of them. It lists apart the conversations that only claim to be theirs, and your team’s notes: read both before you hand it over.
            </DialogDescription>
          </DialogHeader>
          <RadioGroup aria-label="Find them by" className="gap-3" value={kind} onValueChange={(value) => setKind(value as SupportPerson['kind'])}>
            {KINDS.map((one) => (
              <Choice key={one.value} {...one} />
            ))}
          </RadioGroup>
          <Field label={THEIRS[kind]}>{(field) => <Input id={field} value={id} required maxLength={1_000} autoComplete="off" spellCheck={false} onChange={(event) => setId(event.target.value)} />}</Field>
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || id.trim() === ''}>
              {save.isPending ? 'Exporting' : 'Export'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
