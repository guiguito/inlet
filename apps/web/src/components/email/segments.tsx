import { Link } from 'react-router';
import { FileUpIcon, FilterIcon, PlusIcon } from 'lucide-react';
import type { SegmentDefinition } from '@inlet/shared/email';
import type { Segment } from '@/lib/email';
import { formatRelative } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Failed, useLists, usePeople, usePlace, useSegments } from './parts';
import { describeRule, inPageWords } from './segment-form';

/** EM-060: the saved questions about contacts. Counting each would take seconds, so one is counted when it is opened. */
export function SegmentsPanel() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const segments = useSegments();
  const lists = useLists();
  const listName = (id: string) => lists.data?.find((list) => list.id === id)?.name ?? 'A list since deleted';
  const who = (segment: Segment) => (
    <>
      <p className="line-clamp-3 wrap-anywhere">{summary(segment.definition, listName)}</p>
      {segment.problems.length > 0 ? (
        <p className="mt-1">
          <Badge variant="destructive">Cannot be used</Badge> <span className="text-destructive">{inPageWords(segment.problems[0]!.message)}</span>
        </p>
      ) : null}
    </>
  );
  const create = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-segment' })}>
        <PlusIcon />
        New segment
      </Link>
    </Button>
  ) : undefined;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-[72ch] text-sm text-muted-foreground">A saved question about your contacts, answered again each time it is used. Filter contacts, change them or export them by it.</p>
        <div className="flex gap-2">
          {canEdit ? (
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ open: 'import' })}>
                <FileUpIcon />
                Import a CSV
              </Link>
            </Button>
          ) : null}
          {segments.data && segments.data.length > 0 ? create : null}
        </div>
      </div>
      {segments.isLoading ? (
        <Skeleton className="h-48" />
      ) : !segments.data ? (
        <Failed error={segments.error} retry={segments.refetch} />
      ) : segments.data.length === 0 ? (
        <EmptyState icon={<FilterIcon />} title="No segments yet" description="For example: customers on the Pro plan, subscribed to Product updates, added in the last 30 days." action={create} />
      ) : (
        <Card>
          <Table>
            <caption className="sr-only">Segments</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Segment</TableHead>
                <TableHead className="max-sm:hidden">Who is in it</TableHead>
                <TableHead>Changed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {segments.data.map((segment) => (
                <TableRow key={segment.id} data-testid="segment-row">
                  <TableCell className="align-top sm:min-w-44 sm:max-w-sm">
                    <Link className="line-clamp-3 wrap-anywhere font-medium underline-offset-4 hover:underline" to={to({ open: segment.id })}>
                      {segment.name}
                    </Link>
                    {segment.description ? <p className="line-clamp-2 wrap-anywhere text-[13px] text-muted-foreground">{segment.description}</p> : null}
                    {/* On a phone the rules go under the name: beside it, they would be out of sight. */}
                    <div className="mt-1 text-[13px] sm:hidden">{who(segment)}</div>
                  </TableCell>
                  <TableCell className="min-w-64 max-w-xl align-top text-[13px] max-sm:hidden">{who(segment)}</TableCell>
                  <TableCell className="numeric whitespace-nowrap align-top text-muted-foreground">{formatRelative(segment.updatedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function summary({ match, groups }: SegmentDefinition, listName: (id: string) => string): string {
  const join = (parts: string[], how: 'all' | 'any') => parts.join(how === 'all' ? ', and ' : ', or ');
  const rules = groups.map((group) => {
    const words = join(group.rules.map((rule) => describeRule(rule, listName)), group.match);
    return groups.length > 1 && group.rules.length > 1 ? `(${words})` : words;
  });
  return join(rules, match);
}
