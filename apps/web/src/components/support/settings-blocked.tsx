import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldOffIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, type SupportBlock } from '@/lib/api';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Failed, errorText, focusNext, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
  const head = useRef<HTMLParagraphElement>(null);
  const lift = useAct({
    mutationFn: (block: SupportBlock) => api.liftSupportBlock(database.id, block.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['support-blocks', database.id] });
      setLifting(null);
      focusNext(head);
      toast.success('The block is lifted.');
    },
  });
  const by = (block: SupportBlock) => (block.createdByCredentialId ? 'A key' : (members.find(({ userId }) => userId === block.createdByUserId)?.displayName ?? 'Somebody who left'));

  if (blocks.error && !blocks.data) return <Failed error={blocks.error} retry={blocks.refetch} />;
  if (!blocks.data) return <Skeleton className="h-64" />;
  return (
    <div className="space-y-4">
      <p ref={head} tabIndex={-1} className="max-w-[84ch] text-sm text-muted-foreground">Somebody who is blocked can no longer write from your app, and still reads the answers they have. Your app is told, so that it can say so.</p>
      {blocks.data.length === 0 ? (
        <EmptyState icon={<ShieldOffIcon />} title="Nobody is blocked" description="You block somebody from one of their conversations." />
      ) : (
        <Card>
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
        onOpenChange={() => (lift.reset(), setLifting(null))}
        title="Lift this block?"
        confirmLabel="Lift the block"
        pendingLabel="Lifting"
        pending={lift.isPending}
        onConfirm={() => lifting && lift.mutate(lifting)}
        description={
          <p>
            They can write to your team again.
            {lifting && isErased(lifting) ? ' They were erased, so you can block them again only from a conversation they open.' : ''}
          </p>
        }
      >
        <Problem>{lift.error ? errorText(lift.error) : null}</Problem>
      </ConfirmDialog>
    </div>
  );
}
