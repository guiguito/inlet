import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { ApiError, type CrashGroup } from '@/lib/api';
import { inboxApi, isSessionError, type CrashLink, type SupportConversation } from '@/lib/support-inbox';
import { Failed, Field, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { formatRelative, pluralize } from '@/lib/format';
import { groupTitle } from '@/pages/crash-database';
import { aboutCrash } from './entry-words';
import { crashTitle, crashWords, useRefreshInbox } from './parts';

/** The crash groups a conversation is linked to (Customer Support SU-072): what they are, and linking by hand. */

export const linksKey = (databaseId: string, conversationId: string) => ['support-links', databaseId, conversationId];
/** A linked group within a sentence, whatever the reader may know of it. */
export const crashWord = (link: CrashLink) => (link.readable ? crashWords(link.title) : link.deleted ? 'a crash group that was deleted' : 'a crash group you cannot open');

/** Whoever goes through the list with a key passes conversations: what Inlet knows beside one is asked once they stay on it. */
export const STAY_MS = 250;
export function useStayed(): boolean {
  const [stayed, setStayed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setStayed(true), STAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return stayed;
}

/** Read once the reader stays on the conversation, and again when an entry says that they changed: never by the poll. */
export const useCrashLinks = (databaseId: string, conversationId: string) =>
  useQuery({ queryKey: linksKey(databaseId, conversationId), queryFn: async ({ signal }) => (await inboxApi.links(databaseId, conversationId, signal)).links, staleTime: Infinity, gcTime: 0, enabled: useStayed() });
/** Asks again, and answers whether that failed. One that hangs is given up first: to ask would only join it. */
export async function askAgain(queryClient: QueryClient, queryKey: QueryKey, refetch: () => Promise<{ isError: boolean }>): Promise<boolean> {
  await queryClient.cancelQueries({ queryKey, exact: true });
  return (await refetch()).isError;
}
export function useFreshLinks(databaseId: string, { id, entries }: SupportConversation): void {
  const queryClient = useQueryClient();
  const last = entries.findLast(aboutCrash)?.id;
  const known = useRef(last);
  useEffect(() => {
    if (known.current === last) return;
    known.current = last;
    void queryClient.invalidateQueries({ queryKey: linksKey(databaseId, id) });
  }, [last]);
}

/** Links a group, or with `crashDatabaseId: null` removes its link, which ends a snooze on it. */
export function useLinking(databaseId: string, conversationId: string, onDone?: () => void) {
  const queryClient = useQueryClient();
  const refresh = useRefreshInbox(databaseId);
  return useAct({
    mutationFn: async ({ crashDatabaseId, groupId }: { crashDatabaseId: string | null; groupId: string }) => {
      if (crashDatabaseId !== null) return (await inboxApi.link(databaseId, conversationId, { crashDatabaseId, groupId })).links;
      return void (await inboxApi.unlink(databaseId, conversationId, groupId));
    },
    onSuccess: async (links, { groupId }) => {
      const queryKey = linksKey(databaseId, conversationId);
      // An answer that was asked for before this is older than it.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<CrashLink[]>(queryKey, (held) => links ?? held?.filter((link) => link.groupId !== groupId));
      onDone?.();
      await refresh();
    },
  });
}

/** Whether linking by hand is offered: to who can read a crash database, and when it could not be asked, which the dialog says. */
export const mayLink = ({ data, error }: { data: unknown[] | undefined; error: unknown }) => (data ? data.length > 0 : error !== null && !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && !isSessionError(error));
/** None for who can read no crash database of the project. Refused to who has no role on it. */
export const useCrashDatabases = (databaseId: string, conversationId: string, projectId: string, enabled: boolean) =>
  useQuery({ queryKey: ['support-crash-databases', databaseId], queryFn: ({ signal }) => inboxApi.crashDatabases(databaseId, conversationId, projectId, signal), enabled, staleTime: 60_000 });

const SHOWN = 20;

export function LinkDialog({ databaseId, projectId, conversation, onClose }: { databaseId: string; projectId: string; conversation: SupportConversation; onClose: () => void }) {
  const { id } = conversation;
  const known = useCrashDatabases(databaseId, id, projectId, true);
  const databases = known.data ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const crashDatabaseId = chosen ?? databases[0]?.id;
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const links = useCrashLinks(databaseId, id);
  const linked = new Set(links.data?.map(({ groupId }) => groupId));
  const groups = useQuery({
    queryKey: ['support-crash-groups', databaseId, id, crashDatabaseId, q],
    queryFn: ({ signal }) => inboxApi.crashGroups(databaseId, id, crashDatabaseId!, { q: q || undefined, limit: SHOWN }, signal),
    enabled: crashDatabaseId !== undefined,
    gcTime: 0,
  });
  const link = useLinking(databaseId, id, onClose);
  const line = (group: CrashGroup) => (
    <li key={group.id} className="flex items-start gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <p dir="auto" id={`crash-${group.id}`} className="line-clamp-3 break-words text-left text-sm font-medium">
          {crashTitle(groupTitle(group))}
        </p>
        {group.sampleMessage ? (
          <p dir="auto" className="line-clamp-2 break-words text-left text-xs text-muted-foreground">
            {group.sampleMessage}
          </p>
        ) : null}
        <p className="numeric text-xs text-muted-foreground">
          {{ open: 'Open', resolved: 'Resolved', ignored: 'Ignored' }[group.state]}, {pluralize(group.count, 'report')}, the last {formatRelative(group.lastSeenAt)}
        </p>
      </div>
      {linked.has(group.id) ? (
        <Badge>Linked</Badge>
      ) : (
        <Button variant="outline" size="sm" disabled={link.isPending} aria-describedby={`crash-${group.id}`} onClick={() => link.mutate({ crashDatabaseId: crashDatabaseId!, groupId: group.id })}>
          Link
        </Button>
      )}
    </li>
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Link a crash</DialogTitle>
          <DialogDescription>Your team sees the link, and the person does not. The conversation can then wait until the crash is fixed.</DialogDescription>
        </DialogHeader>
        <form
          role="search"
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setQ(typed.trim());
          }}
        >
          {databases.length > 1 ? (
            <Field label="Crash database" className="w-full">
              {(field) => (
                <select id={field} className="select-native w-full" value={crashDatabaseId} onChange={(event) => setChosen(event.target.value)}>
                  {databases.map((one) => (
                    <option key={one.id} value={one.id}>
                      {one.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : null}
          <Field label="Its type, or words of its message" className="flex-1">
            {(field) => <Input id={field} autoFocus dir="auto" autoComplete="off" spellCheck={false} maxLength={200} value={typed} onChange={(event) => setTyped(event.target.value)} />}
          </Field>
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
        <Problem>{link.error ? errorText(link.error) : null}</Problem>
        {/* As high while it is asked as once it is there: the buttons do not move under the pointer. */}
        <div className="h-72 overflow-y-auto rounded-md border bg-card">
          {known.data?.length === 0 ? (
            <p className="px-3 py-10 text-center text-sm">You can read no crash database in this project.</p>
          ) : known.error && !known.data ? (
            isSessionError(known.error) ? null : (
              <div className="p-3">
                <Failed error={known.error} retry={known.refetch} />
              </div>
            )
          ) : groups.data ? (
            groups.data.groups.length > 0 ? (
              <>
                <ul aria-label="Crash groups" className="divide-y">
                  {groups.data.groups.map(line)}
                </ul>
                {groups.data.total > SHOWN ? <p className="border-t px-3 py-2 text-xs text-muted-foreground">The {SHOWN} seen last, of {groups.data.total.toLocaleString()}. Search for the others.</p> : null}
              </>
            ) : (
              <p className="px-3 py-10 text-center text-sm">{q ? 'No crash has these words.' : 'No crash was reported here yet.'}</p>
            )
          ) : groups.error ? (
            isSessionError(groups.error) ? null : (
              <div className="p-3">
                <Failed error={groups.error} retry={groups.refetch} />
              </div>
            )
          ) : (
            <Skeleton className="m-3 h-40" />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
