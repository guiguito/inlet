import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PlusIcon, ShieldOffIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError, type SupportBlock } from '@/lib/api';
import { inboxApi } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { ActProblem } from '@/components/email/delivery-parts';
import { Choice, Failed, Field, focusNext, useAct } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime } from '@/lib/format';
import { canEdit, type SupportPanelProps } from './parts';

/** SU-142: the hash that stands for an erased person is nobody's to read. */
const isErased = (block: SupportBlock) => block.value.startsWith('erased:');

/** Settings, Blocked (SU-064). */
export default function BlockedSettings({ database, role, members }: SupportPanelProps) {
  const queryClient = useQueryClient();
  const blocks = useQuery({ queryKey: ['support-blocks', database.id], queryFn: () => api.listSupportBlocks(database.id) });
  const [lifting, setLifting] = useState<SupportBlock | null>(null);
  const [blocking, setBlocking] = useState(false);
  const head = useRef<HTMLParagraphElement>(null);
  const lift = useAct({
    mutationFn: (block: SupportBlock) => api.liftSupportBlock(database.id, block.id),
    onSuccess: async () => {
      await look();
      done();
    },
    // Without an answer it may have been done, and the list says so.
    onError: async (error, block) => {
      if (error instanceof ApiError && error.status !== 404) return;
      await look();
      if (queryClient.getQueryData<SupportBlock[]>(['support-blocks', database.id])?.every(({ id }) => id !== block.id)) done();
    },
  });
  const look = () => queryClient.invalidateQueries({ queryKey: ['support-blocks', database.id] });
  const done = () => {
    setLifting(null);
    focusNext(head);
    toast.success('The block is lifted.');
  };
  const by = (block: SupportBlock) => (block.createdByCredentialId ? 'A key' : (members.find(({ userId }) => userId === block.createdByUserId)?.displayName ?? 'Somebody who left'));

  if (blocks.error && !blocks.data) return <Failed error={blocks.error} retry={blocks.refetch} />;
  if (!blocks.data) return <Skeleton className="h-64" />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <p ref={head} tabIndex={-1} className="max-w-[84ch] flex-1 basis-80 text-sm text-muted-foreground">
          Somebody who is blocked can no longer write from your app, and still reads the answers they have. Your app is told, so that it can say so. What a blocked address or domain sends by email goes to Filtered, and the sender is not told.
        </p>
        {canEdit(role) ? (
          <Button size="sm" variant="outline" onClick={() => setBlocking(true)}>
            <PlusIcon />
            Block an address or a domain
          </Button>
        ) : null}
      </div>
      {blocks.data.length === 0 ? (
        <EmptyState icon={<ShieldOffIcon />} title="Nobody is blocked" description="You block somebody who uses your app from one of their conversations, and an address or a domain here too." />
      ) : (
        <Card data-testid="blocks">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Who</TableHead>
                <TableHead>Note</TableHead>
                <TableHead className="hidden sm:table-cell">By</TableHead>
                <TableHead className="hidden sm:table-cell">Since</TableHead>
                {canEdit(role) ? (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {blocks.data.map((block) => (
                <TableRow key={block.id}>
                  <TableCell className="min-w-36">
                    {isErased(block) ? (
                      <>
                        <span className="font-medium">An erased person</span>
                        <span className="block text-xs text-muted-foreground">The block still holds, and Inlet no longer knows who they are.</span>
                      </>
                    ) : (
                      <>
                        <span className="font-medium">{{ user: 'A user', device: 'A device', address: 'An address', domain: 'A domain' }[block.kind]}</span>
                        <span className="block break-all font-mono text-xs text-muted-foreground">{block.value}</span>
                      </>
                    )}
                  </TableCell>
                  <TableCell className="max-w-md break-words text-muted-foreground">{block.note ?? 'None'}</TableCell>
                  <TableCell className="hidden sm:table-cell">{by(block)}</TableCell>
                  <TableCell className="numeric hidden whitespace-nowrap text-muted-foreground sm:table-cell">{formatDateTime(block.createdAt)}</TableCell>
                  {canEdit(role) ? (
                    <TableCell className="text-right">
                      <Button variant="outline" size="sm" onClick={() => setLifting(block)}>
                        Lift
                      </Button>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <ConfirmDialog
        open={lifting !== null}
        onOpenChange={() => lift.isBusy() || (lift.reset(), setLifting(null))}
        title="Lift this block?"
        confirmLabel="Lift the block"
        pendingLabel="Lifting"
        pending={lift.isPending}
        onConfirm={() => lifting && lift.mutate(lifting)}
        description={
          <p>
            {lifting?.kind === 'address' || lifting?.kind === 'domain' ? 'Mail from there no longer goes to Filtered for it. What is in Filtered already stays there.' : 'They can write to your team again.'}
            {lifting && isErased(lifting) ? ' They were erased, so you can block them again only from a conversation they open.' : ''}
          </p>
        }
      >
        <ActProblem error={lift.error} lost="No answer came. If it was done, the list behind shows it. Otherwise, press again." />
      </ConfirmDialog>
      {blocking ? <BlockDialog databaseId={database.id} onClose={() => setBlocking(false)} /> : null}
    </div>
  );
}

/** Of mail alone: whoever uses the application is blocked from a conversation, where it is seen who they are. */
function BlockDialog({ databaseId, onClose }: { databaseId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<'address' | 'domain'>('address');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const look = () => queryClient.invalidateQueries({ queryKey: ['support-blocks', databaseId] });
  const block = useAct({
    mutationFn: () => inboxApi.block(databaseId, { kind, value: value.trim(), note: note.trim() || null }),
    onSuccess: async () => {
      await look();
      onClose();
      toast.success(kind === 'address' ? 'The address is blocked.' : 'The domain is blocked.');
    },
    onError: (error) => (error instanceof ApiError ? undefined : look()),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !block.isBusy() && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            block.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Block an address or a domain</DialogTitle>
            <DialogDescription>What it sends by email from now on goes to Filtered. Nobody who uses your app is blocked by it.</DialogDescription>
          </DialogHeader>
          <RadioGroup aria-label="What to block" className="gap-3" value={kind} onValueChange={(next) => (block.reset(), setKind(next as typeof kind))}>
            <Choice value="address" label="An address" explains="One sender." />
            <Choice value="domain" label="A domain" explains="Every address of it. Not that of a public mailbox provider, such as gmail.com." />
          </RadioGroup>
          <Field label={kind === 'address' ? 'Address' : 'Domain'}>
            {(id) => <Input id={id} value={value} required maxLength={kind === 'address' ? 320 : 255} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={kind === 'address' ? 'somebody@example.com' : 'example.com'} onChange={(event) => setValue(event.target.value)} />}
          </Field>
          <Field label="Note" hint="For your team: why. It can stay empty.">
            {(id, hint) => <Input id={id} value={note} maxLength={500} aria-describedby={hint} onChange={(event) => setNote(event.target.value)} />}
          </Field>
          <ActProblem error={block.error} lost="No answer came, so it may be done already. The list behind shows what is." />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={block.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={block.isPending || value.trim() === ''}>
              {block.isPending ? 'Blocking' : 'Block'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
