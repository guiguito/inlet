import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { InboxIcon } from 'lucide-react';
import { SUPPORT_VIEWS, type SupportView } from '@inlet/shared/support-core';
import { api, type SupportDatabase } from '@/lib/api';
import { EmptyState } from '@/components/empty-state';
import { Failed, Pager, ViewHeader, usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime, formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ExportMenu } from './export-menu';
import { ReplyMarkdown } from './reply-markdown';
import { STATE_WORDS, VIEW_WORDS, useCursors, type SupportPanelProps } from './parts';

const PAGE = 50;
/** Asked again while the page is seen (DECISIONS 38, the interface polls). */
const EVERY_MS = 4_000;

/**
 * The inbox, to be read: which conversations there are, and what was said in one. The addresses that Slack links to
 * open here, `conversation` with an ID or a number, and `view` with one of SU-110.
 * Working in it (8.1, SU-080 to SU-088) is Task 20 of the plan, which takes this file over.
 */
export default function InboxPanel({ database }: SupportPanelProps) {
  const { params } = usePlace();
  const conversation = params.get('conversation');
  const view = SUPPORT_VIEWS.find((one) => one === params.get('view')) ?? 'to_answer';
  return conversation ? <Conversation key={conversation} database={database} id={conversation} /> : <Conversations key={view} database={database} view={view} />;
}

function Conversations({ database, view }: { database: SupportDatabase; view: SupportView }) {
  const { go, to } = usePlace();
  const pages = useCursors();
  const list = useQuery({
    queryKey: ['support-conversations', database.id, view, pages.cursor],
    queryFn: () => api.listSupportConversations(database.id, { view, cursor: pages.cursor, limit: PAGE }),
    placeholderData: keepPreviousData,
    refetchInterval: EVERY_MS,
  });
  if (list.error && !list.data) return <Failed error={list.error} retry={list.refetch} />;
  if (!list.data) return <Skeleton className="h-64" />;
  const { conversations, counts, nextCursor } = list.data;
  const isNew = counts.all + counts.filtered === 0;
  return (
    <div className="space-y-4">
      {isNew ? null : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Label htmlFor="support-view">View</Label>
            <select id="support-view" className="select-native" value={view} onChange={(event) => go({ view: event.target.value })}>
              {SUPPORT_VIEWS.map((one) => (
                <option key={one} value={one}>
                  {VIEW_WORDS[one]} ({counts[one].toLocaleString()})
                </option>
              ))}
            </select>
          </div>
          <ExportMenu databaseId={database.id} />
        </div>
      )}
      {isNew ? (
        <EmptyState
          icon={<InboxIcon />}
          title="Nobody has written yet"
          description="People write to you from your application. Channels has the code to put in it, and the first message shows here within seconds."
          action={
            <Button asChild>
              <Link to="?tab=channels">Connect an application</Link>
            </Button>
          }
        />
      ) : conversations.length === 0 ? (
        <EmptyState icon={<InboxIcon />} title={view === 'to_answer' ? 'Nothing waits for you.' : 'No conversations in this view'} />
      ) : (
        <Card className={cn(list.isPlaceholderData && 'opacity-60')} aria-busy={list.isPlaceholderData}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16 text-right">Number</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="hidden sm:table-cell">Last written in</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {conversations.map((one) => (
                <TableRow key={one.id} className="relative">
                  <TableCell className="numeric text-right text-muted-foreground">{one.number}</TableCell>
                  <TableCell className="min-w-40 break-words">
                    {/* The link covers its row, so the whole row opens the conversation. */}
                    <Link to={to({ conversation: one.id })} className="font-medium after:absolute after:inset-0">
                      {one.subject || 'No subject'}
                    </Link>
                    {one.proposal ? <Badge className="ml-2">Reply to review</Badge> : null}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{STATE_WORDS[one.state]}</TableCell>
                  <TableCell className="numeric hidden whitespace-nowrap text-muted-foreground sm:table-cell">{formatRelative(one.lastEntryAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={conversations.length} next={nextCursor} noun="conversations" busy={list.isPlaceholderData} />
        </Card>
      )}
    </div>
  );
}

const WROTE = { message: 'Message', reply: 'Reply', note: 'Note, for the team' };

function Conversation({ database, id }: { database: SupportDatabase; id: string }) {
  const read = useQuery({ queryKey: ['support-conversation', database.id, id], queryFn: () => api.getSupportConversation(database.id, id), refetchInterval: EVERY_MS });
  if (read.error && !read.data) return <Failed error={read.error} retry={read.refetch} />;
  if (!read.data) return <Skeleton className="h-64" />;
  const { subject, number, state, entries, before } = read.data;
  return (
    <div className="max-w-3xl space-y-5">
      <ViewHeader
        back="Inbox"
        backTo={{ conversation: null }}
        title={subject || 'No subject'}
        meta={
          <>
            <span className="numeric">Conversation {number}</span>
            <span>{STATE_WORDS[state]}</span>
          </>
        }
      />
      {before === null ? null : <p className="text-[13px] text-muted-foreground">Only the latest entries are shown. An export has them all.</p>}
      <ol className="space-y-3">
        {entries.map(({ id: entry, kind, author, createdAt, text, markdown, attachments }) =>
          kind === 'activity' ? null : (
            <li key={entry}>
              <Card className="space-y-2 p-4">
                <p className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-muted-foreground">
                  <span className="font-medium text-foreground">{WROTE[kind]}</span>
                  <span>{author.name ?? (author.kind === 'person' ? 'Somebody who gave no name' : author.kind === 'key' ? 'A key' : 'Somebody who left')}</span>
                  <span className="numeric">{formatDateTime(createdAt)}</span>
                </p>
                {/* What a person wrote is text, whatever it looks like. */}
                {kind === 'message' ? <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{text}</p> : <ReplyMarkdown markdown={markdown ?? text ?? ''} />}
                {attachments.length > 0 ? <p className="text-[13px] text-muted-foreground">Images: {attachments.map(({ name }) => name).join(', ')}</p> : null}
              </Card>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}
