import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { deliveryApi, type Held, type NamedSending } from '@/lib/email-delivery';
import { countNow, isLost } from '@/lib/email-sendings';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActProblem, Note, State } from './delivery-parts';
import { ContactLink, Failed, focusNext, Pager, peopleKey, useAct, usePages, usePeople, usePlace, useRefresh } from './parts';
import { people, SendingLink, sendingsText } from './sending-parts';

/** What a key made wait for a person, with key sending off (EM-150, EM-153), and the switch itself. A person alone sends or drops, and states the number. */

const PAGE = 25;
/** Beyond these, how many more. */
const NAMED = 5;
export function SendingNames({ sendings }: { sendings: NamedSending[] }) {
  return (
    <ul className="list-disc space-y-0.5 pl-5">
      {sendings.slice(0, NAMED).map(({ id, name }) => (
        <li key={id} className="break-words">
          <SendingLink id={id}>{name}</SendingLink>
        </li>
      ))}
      {sendings.length > NAMED ? <li className="list-none">and {(sendings.length - NAMED).toLocaleString()} more</li> : null}
    </ul>
  );
}
const useHeld = (ask: Parameters<typeof deliveryApi.held>[1] = {}) => {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'held', ask), queryFn: () => deliveryApi.held(database.id, ask), placeholderData: keepPreviousData, refetchInterval: 30_000 });
};

/** On the page of a list and of its welcome message: how many of theirs wait, and the way to them. */
export function HeldNote({ listId }: { listId: string }) {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const waiting = useHeld({ listId, limit: 1 }).data?.people ?? 0;
  if (waiting === 0) return null;
  return (
    <div data-testid="held-note">
      <Note
        action={
          <Button size="sm" variant="outline" asChild>
            <Link to={to({ tab: 'settings', panel: 'keys', open: null, on: null })}>{canEdit ? 'Send them or drop them' : 'See them'}</Link>
          </Button>
        }
      >
        <p>
          The messages of this list to {people(waiting)} wait for somebody: API keys caused more of them than they may, or key sending was turned off before they left.
        </p>
      </Note>
    </div>
  );
}

// --- What waits ---------------------------------------------------------------------------

const KINDS: Record<string, string> = { welcome: 'Welcome', confirmation: 'Asks them to come back' };
type Choice = { act: 'release' | 'drop'; ids: string[] | null };

export function HeldCard() {
  const { canEdit } = usePeople();
  const pages = usePages('held', '');
  const held = useHeld({ limit: PAGE, ...(pages.cursor ? { cursor: pages.cursor } : {}) });
  const [chosen, setChosen] = useState<string[]>([]);
  const [asking, setAsking] = useState<Choice | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const { data } = held;
  const rows = data?.messages ?? [];
  // What went meanwhile is not chosen any more.
  const ids = chosen.filter((id) => rows.some((row) => row.id === id));
  // The last page is gone with what was on it.
  useEffect(() => {
    if (data && !held.isPlaceholderData && rows.length === 0 && pages.index > 0) pages.back();
  }, [data, held.isPlaceholderData]);
  const empty = data && data.people === 0 && data.sendings.length === 0;
  const act = (what: Choice['act'], words: string, those: string[] | null) => (
    <Button size="sm" variant={what === 'drop' ? 'destructive-outline' : those ? 'default' : 'outline'} onClick={() => setAsking({ act: what, ids: those })}>
      {words}
    </Button>
  );
  return (
    <Card data-testid="held" className={cn(data && !empty && 'border-warning/60')}>
      <CardHeader>
        <CardTitle ref={title} tabIndex={-1} className="scroll-mt-20">
          What waits for a person
        </CardTitle>
        <CardDescription>
          {empty
            ? 'Nothing waits for you. When a key causes more automatic messages than it may, or key sending is turned off, what has not left is here.'
            : 'Automatic messages that keys caused beyond their limits, and what a key was sending when key sending was turned off. It waits as long as it takes.'}
        </CardDescription>
      </CardHeader>
      {!data ? (
        <CardContent>{held.error ? <Failed error={held.error} retry={held.refetch} /> : <Skeleton className="h-16" />}</CardContent>
      ) : (
        <>
          {data.sendings.length > 0 ? (
            <CardContent className="space-y-1.5 text-sm" data-testid="held-sendings">
              <p className="font-medium">{data.sendings.length >= 50 ? '50 issues and campaigns or more' : sendingsText(data.sendings.length)}, on hold since key sending was turned off</p>
              <SendingNames sendings={data.sendings} />
              <p className="text-[13px] text-muted-foreground">Read each on its page, then let it go on or stop it.</p>
            </CardContent>
          ) : null}
          {data.people > 0 ? (
            <>
              <CardContent className="space-y-3 text-sm">
                <div role="status" className="numeric space-y-0.5">
                  <p className="font-medium">Automatic messages to {people(data.people)}</p>
                  <p>
                    {data.recipients === data.people ? 'All of them would receive one now.' : data.recipients === 0 ? 'None of them would receive one now: they have left since, or are suppressed.' : `${data.recipients.toLocaleString()} of them would receive one now. The others have left since, or are suppressed.`}
                  </p>
                </div>
                {canEdit ? (
                  <div className="flex flex-wrap gap-2">
                    {ids.length > 0 ? (
                      <>
                        {act('release', `Send the ${ids.length} chosen`, ids)}
                        {act('drop', `Drop the ${ids.length} chosen`, ids)}
                      </>
                    ) : (
                      <>
                        {act('release', 'Send them all', null)}
                        {act('drop', 'Drop them all', null)}
                      </>
                    )}
                  </div>
                ) : (
                  <p className="text-[13px] text-muted-foreground">A Creator or an Admin sends them or drops them.</p>
                )}
              </CardContent>
              <Rows held={data} chosen={ids} onChosen={canEdit ? setChosen : null} />
              {pages.index > 0 || data.nextCursor ? <Pager pages={pages} size={PAGE} shown={rows.length} next={data.nextCursor} noun="messages" busy={held.isPlaceholderData} /> : null}
            </>
          ) : null}
        </>
      )}
      {asking ? <Deciding {...asking} onClose={() => (setAsking(null), setChosen([]), focusNext(title))} /> : null}
    </Card>
  );
}

function Rows({ held: { messages }, chosen, onChosen }: { held: Held; chosen: string[]; onChosen: ((ids: string[]) => void) | null }) {
  const { to } = usePlace();
  const all = chosen.length === messages.length;
  return (
    <Table region="Automatic messages that wait">
      <caption className="sr-only">Automatic messages that wait, the oldest first</caption>
      <TableHeader>
        <TableRow>
          {onChosen ? (
            <TableHead className="w-10">
              <Checkbox aria-label="Choose all of this page" checked={all ? true : chosen.length > 0 ? 'indeterminate' : false} onCheckedChange={() => onChosen(all ? [] : messages.map(({ id }) => id))} />
            </TableHead>
          ) : null}
          <TableHead>To</TableHead>
          <TableHead>What</TableHead>
          <TableHead>Waits since</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {messages.map((one) => (
          <TableRow key={one.id}>
            {onChosen ? (
              <TableCell className="align-top">
                <Checkbox aria-label={`Choose the message to ${one.to ?? 'somebody deleted'}`} checked={chosen.includes(one.id)} onCheckedChange={(on) => onChosen(on ? [...chosen, one.id] : chosen.filter((id) => id !== one.id))} />
              </TableCell>
            ) : null}
            <TableCell className="min-w-44 max-w-sm break-words align-top">
              {one.contactId ? (
                <Link className="font-medium underline-offset-4 hover:underline" to={to({ tab: 'people', panel: 'contacts', open: one.contactId, on: null })}>
                  {one.to}
                </Link>
              ) : (
                (one.to ?? 'Somebody deleted')
              )}
            </TableCell>
            <TableCell className="min-w-40 align-top">
              {KINDS[one.kind] ?? 'Automatic message'}
              {one.listName ? <span className="block break-words text-[13px] text-muted-foreground">{one.listName}</span> : null}
            </TableCell>
            <TableCell className="numeric whitespace-nowrap align-top text-muted-foreground">{formatDateTime(one.heldAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** EM-151: asked without a number, the server says it and does nothing. So the one on the button is of that moment, for some as for all. */
function Deciding({ act, ids, onClose }: Choice & { onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const choice = ids ? { messageIds: ids } : ({ all: true } as const);
  const send = act === 'release';
  const ask = (confirmed?: number): Promise<{ released?: number; skipped?: number }> => {
    const body = { ...choice, ...(confirmed === undefined ? {} : { confirmRecipientCount: confirmed }) };
    return send ? deliveryApi.releaseHeld(database.id, body) : deliveryApi.dropHeld(database.id, body).then(() => ({}));
  };
  const counted = useQuery({
    queryKey: ['email-held-count', database.id, act, ids],
    queryFn: async () => {
      try {
        await ask();
      } catch (error) {
        const count = countNow(error);
        if (count !== null) return count;
        throw error;
      }
      throw new Error('No number was asked for.');
    },
    // A number that moved by itself under the pointer would be confirmed unread.
    staleTime: Infinity, gcTime: 0, refetchOnReconnect: false,
  });
  const count = counted.data ?? null;
  const [notice, setNotice] = useState<string | null>(null);
  const [resting, setResting] = useState(false);
  const said = useRef<HTMLDivElement>(null);
  const run = useAct({
    mutationFn: () => ask(count!),
    onMutate: () => setNotice(null),
    onSuccess: ({ released = 0, skipped = 0 }) => {
      toast.success(send ? `${released === 0 ? 'Nothing was sent' : `Sent to ${people(released)}`}${skipped > 0 ? `. ${pluralize(skipped, 'message')} to people it no longer concerns ${skipped === 1 ? 'is' : 'are'} over` : ''}.` : 'Dropped. They are never sent.');
      void refresh();
      onClose();
    },
    onError: async (error) => {
      const now = countNow(error);
      setResting(true);
      const again = await counted.refetch();
      if (now !== null) setNotice(`It is for ${people(now)} now, not ${count!.toLocaleString()}. Nothing was ${send ? 'sent' : 'dropped'}. Press again if that is right.`);
      else if (isLost(error)) {
        const waits = await deliveryApi.held(database.id, { limit: 200 }).catch(() => null);
        // Asked twice it does nothing the second time, so what still waits says what is left to do.
        if (waits && (ids ? !waits.messages.some(({ id }) => ids.includes(id)) && waits.nextCursor === null : waits.people === 0)) {
          toast.info('No answer came, and nothing of it waits any more. The log says what became of each message.');
          void refresh();
          return onClose();
        }
        setNotice(`No answer came. ${again.data === undefined ? 'Check your connection, and look again before you press.' : `It is for ${people(again.data)} now: press again to ${send ? 'send to' : 'drop those of'} whoever is left. Nobody is written to twice.`}`);
      }
      void refresh();
      window.setTimeout(() => setResting(false), 1_000);
    },
  });
  useEffect(() => {
    if (notice || run.error) said.current?.focus();
  }, [notice, run.error]);
  const nobody = count === 0;
  const words = count === null ? 'Counting' : send ? (nobody ? 'Clear them, and send nothing' : `Send to ${people(count)}`) : `Drop those of ${people(count)}`;
  return (
    <Dialog open onOpenChange={(open) => !open && !run.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{send ? 'Send what waited?' : 'Drop what waits?'}</DialogTitle>
          <DialogDescription>{ids ? `The ${pluralize(ids.length, 'message')} you chose.` : 'Every automatic message that waits, those of the other pages included.'}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {notice || run.error ? (
            <div ref={said} tabIndex={-1} role="alert" className="rounded-md border border-destructive/50 bg-destructive/8 px-3 py-2.5">
              {notice ?? <ActProblem error={run.error} />}
            </div>
          ) : null}
          {counted.error && !counted.isFetching ? <Failed error={counted.error} retry={counted.refetch} /> : null}
          <p className={cn('numeric text-[22px] font-semibold leading-none tracking-tight', counted.isFetching && 'text-muted-foreground')}>{count === null ? (counted.error ? '' : 'Counting') : people(count)}</p>
          {send ? (
            <p>{nobody ? 'Nobody would receive one: they have left since, are suppressed, or answered already.' : 'Each receives theirs as soon as it can leave, or in the morning if you let people sleep. Whoever has left since, or is suppressed, receives nothing.'}</p>
          ) : (
            <p>They are never sent, nor made again: a welcome is once for each person and list. The people stay on their lists.</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={run.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant={send ? 'default' : 'destructive'} disabled={count === null || counted.isFetching || run.isPending || resting} onClick={() => run.mutate()}>
            {run.isPending ? 'One moment' : words}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// --- The switch --------------------------------------------------------------------------------

/** EM-150: off, it says what it holds; on, what it does not let go. Both as they are at that moment. */
export function KeySwitch() {
  const { database, isAdmin } = usePeople();
  const queryClient = useQueryClient();
  const refresh = useRefresh();
  const [asking, setAsking] = useState<boolean | null>(null);
  const control = useRef<HTMLButtonElement>(null);
  const now = useQuery({ queryKey: ['email-key-switch', database.id, asking], queryFn: () => deliveryApi.held(database.id, { limit: 1, wouldHold: true }), enabled: asking !== null, gcTime: 0, staleTime: 0 });
  const close = () => (setAsking(null), focusNext(control));
  const change = useAct({
    mutationFn: (keySending: boolean) => api.updateEmailDatabase(database.id, { keySending }),
    onSuccess: async (saved) => {
      queryClient.setQueryData(['email-database', database.id], saved);
      toast.success(saved.keySending ? 'Keys can send to many people.' : 'Keys can no longer send to many people.');
      close();
      void queryClient.invalidateQueries({ queryKey: ['email-databases', database.projectId] });
      await refresh();
    },
    // It may be done all the same: the switch behind shows how it is.
    onError: (error) => void (isLost(error) && queryClient.invalidateQueries({ queryKey: ['email-database', database.id] })),
  });
  const { data } = now;
  const would = data?.wouldHold;
  const holds = would ? [...(would.sendings.length > 0 ? [pluralize(would.sendings.length, 'sending')] : []), ...(would.messages > 0 ? [pluralize(would.messages, 'message')] : [])].join(' and ') : '';
  const unread: ReactNode = now.error ? <Failed error={now.error} retry={now.refetch} /> : <p>Looking at what a key has under way.</p>;
  return (
    <>
      <div className="flex items-center gap-3">
        <Switch ref={control} id="key-sending" checked={database.keySending} disabled={!isAdmin || change.isPending} onCheckedChange={(checked) => (change.reset(), setAsking(checked))} />
        <Label htmlFor="key-sending">Let keys and agents send to many people</Label>
      </div>
      <ConfirmDialog
        open={asking === true}
        onOpenChange={(open) => !open && !change.isPending && close()}
        title="Let keys send to many people?"
        confirmLabel="Let keys send"
        pendingLabel="One moment"
        pending={change.isPending}
        harmless
        onConfirm={() => change.mutate(true)}
        description={
          <>
            <p>Every secret key of the project, and every agent that uses one, may then send issues and campaigns to everybody it can reach, once it repeats their exact number. Nobody is asked before each one.</p>
            {!data ? (
              unread
            ) : data.people + data.sendings.length > 0 ? (
              <p className="text-foreground">
                What waits still waits for a person: {[...(data.sendings.length > 0 ? [sendingsText(data.sendings.length)] : []), ...(data.people > 0 ? [`automatic messages to ${people(data.people)}`] : [])].join(', and ')}. This sends none of it.
              </p>
            ) : null}
          </>
        }
      >
        <ActProblem error={change.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === false}
        onOpenChange={(open) => !open && !change.isPending && close()}
        title="Turn key sending off?"
        confirmLabel={holds ? `Turn it off, and hold ${holds}` : 'Turn it off'}
        pendingLabel="One moment"
        pending={change.isPending}
        // What it would hold is read before it is held, unless that cannot be read: turning it off protects.
        blocked={!data && !now.error}
        harmless
        onConfirm={() => change.mutate(false)}
        description={
          !would ? (
            unread
          ) : (
            <>
              {would.sendings.length > 0 ? (
                <div className="space-y-1.5">
                  <p className="text-foreground">A key sent or scheduled this, and what has not left is held until a person lets it go on:</p>
                  <SendingNames sendings={would.sendings} />
                </div>
              ) : null}
              {would.messages > 0 ? <p className="text-foreground">{pluralize(would.messages, 'welcome message')} that keys caused and that {would.messages === 1 ? 'has' : 'have'} not left {would.messages === 1 ? 'waits' : 'wait'} for a person too.</p> : null}
              {holds ? null : <p>Nothing that a key sends is under way, so nothing is held.</p>}
              <p>What a person sends goes on. A key still writes to one person at a time.</p>
            </>
          )
        }
      >
        <ActProblem error={change.error} />
      </ConfirmDialog>
      {database.keySending ? <State tone="warn" className="text-[13px]">It is on: keys and agents send without asking anybody.</State> : null}
    </>
  );
}
