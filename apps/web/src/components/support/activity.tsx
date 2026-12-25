import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { EmptyState } from '@/components/empty-state';
import { Failed, Pager } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useCursors, type SupportPanelProps } from './parts';

const PAGE = 50;

/** SU-134: who changed what. The server writes the sentences, for this page and for MCP alike. */
export default function ActivityPanel({ database }: SupportPanelProps) {
  const pages = useCursors();
  const log = useQuery({ queryKey: ['support-activity', database.id, pages.cursor], queryFn: () => api.listSupportActivity(database.id, { cursor: pages.cursor, limit: PAGE }), placeholderData: keepPreviousData, staleTime: 0 });
  if (log.error && !log.data) return <Failed error={log.error} retry={log.refetch} />;
  if (!log.data) return <Skeleton className="h-64" />;
  return (
    <div className="space-y-4">
      <p className="max-w-[84ch] text-sm text-muted-foreground">Who changed what in this support database, kept for as long as it exists. It names conversations by number, and never the people who write.</p>
      {log.data.activity.length === 0 ? (
        <EmptyState title="Nothing has changed yet" description="Changes of settings, blocks, exports and deletions are listed here." />
      ) : (
        <Card className={cn(log.isPlaceholderData && 'opacity-60')} aria-busy={log.isPlaceholderData}>
          <Table region="Activity">
            <caption className="sr-only">Activity, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>What</TableHead>
                <TableHead>Who</TableHead>
                <TableHead>When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {log.data.activity.map(({ id, summary, actor, createdAt }) => (
                <TableRow key={id} data-testid="activity-row">
                  <TableCell className="min-w-64 max-w-2xl break-words">{summary}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {actor === null ? (
                      <span className="text-muted-foreground">Inlet itself</span>
                    ) : actor.kind === 'key' ? (
                      <>
                        <Badge variant="outline">Key</Badge> {actor.name ?? 'since deleted'}
                      </>
                    ) : (
                      (actor.name ?? 'Somebody who left')
                    )}
                  </TableCell>
                  <TableCell className="numeric whitespace-nowrap text-muted-foreground">{formatDateTime(createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={log.data.activity.length} next={log.data.nextCursor} noun="entries" busy={log.isPlaceholderData} />
        </Card>
      )}
    </div>
  );
}
