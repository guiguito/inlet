import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CodeIcon, SendIcon } from 'lucide-react';
import { messagesApi, type ReportKind } from '@/lib/email-messages';
import { pluralize } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Note, useConnections } from './delivery-parts';
import { Failed, peopleKey, usePeople, usePlace } from './parts';
import { Switcher } from './preview';
import { COLUMNS, RangeField, rangeText, todayIn, useRange } from './report-parts';

/** Transactional (hub 8.1): what became of the messages a backend sends, by template and by label (EM-081), and how to send one (EM-080). */

/** EM-202: the messages of the test connection are a side of their own, and never among the others. */
export function useSide(): { test: boolean; field: ReactNode } {
  const { params, go } = usePlace();
  const test = params.get('test') === 'true';
  return {
    test,
    field: (
      <Switcher
        label="Which messages"
        options={[
          { value: 'real', label: 'Really sent' },
          { value: 'test', label: 'Test connection' },
        ]}
        value={test ? 'test' : 'real'}
        onChange={(side) => go({ test: side === 'test' ? 'true' : null }, { replace: true })}
      />
    ),
  };
}

export function TransactionalPanel() {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const range = useRange();
  const { test, field } = useSide();
  const testing = useConnections().data?.find(({ streams }) => streams.includes('transactional'))?.test === true;
  return (
    <div className="space-y-5">
      <h2 className="sr-only">Transactional messages</h2>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-[72ch] text-sm text-muted-foreground">One message to one person, because of something they did: a receipt, a sign-in link, an alert. Your code sends them, and so can you.</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link to={to({ open: 'samples' })}>
              <CodeIcon />
              Code samples
            </Link>
          </Button>
          {canEdit ? (
            <Button size="sm" asChild>
              <Link to={to({ open: 'send' })}>
                <SendIcon />
                Send a message
              </Link>
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <RangeField range={range} today={todayIn(database.timezone)} />
        {field}
      </div>
      {testing && !test ? (
        <Note
          tone="plain"
          action={
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ test: 'true' })}>See the test messages</Link>
            </Button>
          }
        >
          <p>Transactional messages go to the test connection, which delivers nothing. They are counted apart.</p>
        </Note>
      ) : null}
      <Reports kind="transactional" title="By template" explains="Messages that name a template, and those that carried their own content." none="No message in these days." range={range} test={test} />
      <Reports kind="label" title="By label" explains="Labels are words your code gives a message, such as receipt. The first 200 are counted by name." none="No message with a label in these days." range={range} test={test} />
      <Reports kind="confirmation" title="Confirmations, by list" explains="The messages that ask people to confirm that they want to be on a list." none="Nobody was asked to confirm in these days." range={range} test={test} />
    </div>
  );
}

export const reportAddress = (kind: ReportKind, id: string) => (kind === 'label' ? `label:${id}` : `report:${id}`);
export const INLINE = 'Content given with the request';

function Reports({ kind, title, explains, none, range, test }: { kind: ReportKind; title: string; explains: string; none: string; range: ReturnType<typeof useRange>; test: boolean }) {
  const { database } = usePeople();
  const { to } = usePlace();
  const reports = useQuery({ queryKey: peopleKey(database.id, 'reports', kind, range, test), queryFn: () => messagesApi.reports(database.id, kind, range, test), placeholderData: (before) => before });
  return (
    <Card data-testid={`reports-${kind}`}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>
          {explains}
          {reports.data ? ` ${rangeText(reports.data.range)}.` : ''}
        </CardDescription>
      </CardHeader>
      {reports.isLoading ? (
        <CardContent>
          <Skeleton className="h-24" />
        </CardContent>
      ) : !reports.data ? (
        <CardContent>
          <Failed error={reports.error} retry={reports.refetch} />
        </CardContent>
      ) : reports.data.reports.length === 0 ? (
        <CardContent>
          <p className="text-sm text-muted-foreground">{none}</p>
        </CardContent>
      ) : (
        <>
          <Table>
            <caption className="sr-only">{title}</caption>
            <TableHeader>
              <TableRow>
                <TableHead>{kind === 'label' ? 'Label' : kind === 'confirmation' ? 'List' : 'Template'}</TableHead>
                {COLUMNS.map(({ label }) => (
                  <TableHead key={label} className="text-right">
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {reports.data.reports.map((row) => (
                <TableRow key={row.id} data-testid="report-row">
                  <TableCell className="min-w-44 max-w-md">
                    <Link className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline" to={to({ open: reportAddress(kind, row.id) })}>
                      {kind === 'label' ? row.id : row.id === 'inline' ? INLINE : (row.name ?? `Deleted since (${row.id})`)}
                    </Link>
                  </TableCell>
                  {COLUMNS.map(({ label, cell }) => (
                    <TableCell key={label} className="numeric whitespace-nowrap text-right">
                      {cell(row)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {reports.data.total > reports.data.reports.length ? <p className="px-5 py-3 text-[13px] text-muted-foreground">The {reports.data.reports.length} with the most messages, of {pluralize(reports.data.total, 'report')}.</p> : null}
        </>
      )}
    </Card>
  );
}

