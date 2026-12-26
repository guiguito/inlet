import { useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SENDING_STATES } from '@inlet/shared/email';
import { sendingsApi, type SendingListed } from '@/lib/email-sendings';
import { formatDateTime } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CalendarLink } from './calendar';
import { ActProblem, percentText } from './delivery-parts';
import { useTemplates } from './message-words';
import { Choice, Failed, Field, Pager, peopleKey, useAct, useKept, useLists, usePages, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { useSettled } from './preview';
import { cityOf, HELD_WORDS, people, SendingState, STATES } from './sending-parts';

/** The campaigns of an email database, to find one and compare them (EM-672), and how one begins (EM-600). */

const PAGE = 50;

/** When it left, leaves or was written. */
function when({ state, startedAt, schedule, createdAt }: SendingListed): string {
  if (startedAt) return formatDateTime(startedAt);
  if (state === 'scheduled' && schedule) return `${formatDateTime(schedule.at)}, which is ${schedule.local.slice(11, 16)} in ${cityOf(schedule.timezone)}`;
  return `Written ${formatDateTime(createdAt)}`;
}
const meant = ({ audience, confirmedCount }: SendingListed) => (audience ? audience.size - audience.heldOut : confirmedCount);

export function CampaignsPanel() {
  const { database, canEdit } = usePeople();
  const { params, go, to } = usePlace();
  const lists = useLists();
  const [typed, setTyped] = useKept('campaign-search', '');
  const search = useSettled(typed.trim(), 300);
  const archived = params.get('archived') === 'true';
  const filter = { state: params.get('state') ?? '', listId: params.get('list') ?? '', from: params.get('from') ?? '', to: params.get('until') ?? '', search, ...(archived ? { archived: 'true' } : {}) };
  const key = JSON.stringify(filter);
  const pages = usePages('campaigns', key);
  const campaigns = useQuery({
    queryKey: peopleKey(database.id, 'campaigns', key, pages.cursor),
    // A period has two ends: one alone goes to the same day.
    queryFn: () => sendingsApi.campaigns(database.id, { ...filter, from: filter.from || filter.to, to: filter.to || filter.from, limit: PAGE, cursor: pages.cursor }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.campaigns.some(({ state }) => state === 'sending') ? 5_000 : 60_000),
  });
  /** On a phone only: elsewhere they stand in a row. One that is in use is in sight. */
  const [folded, setFolded] = useState(!(filter.state || filter.listId || filter.from || filter.to || archived));
  const filtered = search !== '' || Boolean(filter.state || filter.listId || filter.from || filter.to);
  const set = (name: string) => (event: { target: { value: string } }) => go({ [name]: event.target.value || null }, { replace: true });
  const create = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-campaign' })}>
        <PlusIcon />
        New campaign
      </Link>
    </Button>
  ) : undefined;
  const rows = campaigns.data?.campaigns ?? [];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-[15px] font-semibold">Campaigns</h2>
          <p className="max-w-[72ch] text-sm text-muted-foreground">One message to many people, once: a few at first, and the rest when nothing is wrong.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <CalendarLink />
          {rows.length > 0 || filtered || archived ? create : null}
        </div>
      </div>
      {campaigns.isLoading ? (
        <Skeleton className="h-64" />
      ) : !campaigns.data ? (
        <Failed error={campaigns.error} retry={campaigns.refetch} />
      ) : rows.length === 0 && !filtered && !archived && pages.index === 0 ? (
        <EmptyState title="No campaign yet" description={canEdit ? 'Write one for a list. Nothing is sent before you have seen how many people receive it, and pressed.' : 'A Creator or Admin writes campaigns.'} action={create} />
      ) : (
        <>
          <search className="flex flex-wrap items-end gap-2 max-sm:[&[data-folded=true]>:not([data-stays])]:hidden" data-folded={folded}>
            <div data-stays="" className="flex w-full items-end gap-2 sm:w-56">
              <Field label="Name" className="flex-1">{(id) => <Input id={id} type="search" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />}</Field>
              <Button type="button" variant="outline" className="sm:hidden" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
                Filters
              </Button>
            </div>
            <Field label="State" className="w-full min-[420px]:w-36">
              {(id) => (
                <select id={id} className="select-native w-full" value={filter.state} onChange={set('state')}>
                  <option value="">Every state</option>
                  {SENDING_STATES.map((state) => (
                    <option key={state} value={state}>
                      {STATES[state].words}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="List" className="w-full min-[420px]:w-44">
              {(id) => (
                <select id={id} className="select-native w-full" value={filter.listId} onChange={set('list')}>
                  <option value="">Every list</option>
                  {(lists.data ?? []).map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="From">{(id) => <Input id={id} type="date" className="w-auto" min="2000-01-01" max="2199-12-31" value={filter.from} onChange={(event) => (event.target.value === '' || event.target.value >= '2000') && go({ from: event.target.value || null, ...(filter.to && event.target.value > filter.to ? { until: event.target.value } : {}) }, { replace: true })} />}</Field>
            <Field label="To">{(id) => <Input id={id} type="date" className="w-auto" min={filter.from || '2000-01-01'} max="2199-12-31" value={filter.to} onChange={(event) => (event.target.value === '' || event.target.value >= '2000') && go({ until: event.target.value || null, ...(event.target.value && event.target.value < filter.from ? { from: event.target.value } : {}) }, { replace: true })} />}</Field>
            <Button type="button" variant="ghost" aria-pressed={archived} onClick={() => go({ archived: archived ? null : 'true' }, { replace: true })}>
              {archived ? 'Back to those not archived' : 'See the archived ones'}
            </Button>
            {filtered ? (
              <Button type="button" variant="ghost" onClick={() => (setTyped(''), go({ state: null, list: null, from: null, until: null }, { replace: true }))}>
                Clear
              </Button>
            ) : null}
          </search>
          {rows.length === 0 && pages.index === 0 ? (
            <EmptyState title={archived && !filtered ? 'Nothing is archived' : 'No campaign matches'} description={filtered ? 'Change what you look for, or clear it.' : 'A campaign that is over can be put aside here, with its report.'} />
          ) : (
            <Card aria-busy={campaigns.isPlaceholderData}>
              <SendingRows rows={rows} caption="Campaigns, the newest first" label="Name" />
              <Pager pages={pages} size={PAGE} shown={rows.length} next={campaigns.data.nextCursor} noun="campaigns" busy={campaigns.isPlaceholderData} />
            </Card>
          )}
        </>
      )}
    </div>
  );
}

/** EM-478, EM-672: each with its state, its people and what it did. */
export function SendingRows({ rows, caption, label }: { rows: SendingListed[]; caption: string; label: string }) {
  const { to } = usePlace();
  const goals = rows.some(({ figures }) => figures && figures.goalReached > 0);
  const share = (count: number, of: number) => (of > 0 ? <span className="block text-xs text-muted-foreground">{percentText(count / of)}</span> : null);
  const cell = 'numeric whitespace-nowrap text-right align-top';
  return (
    <Table>
      <caption className="sr-only">{caption}</caption>
      <TableHeader>
        <TableRow>
          <TableHead>{label}</TableHead>
          <TableHead>State</TableHead>
          <TableHead className="text-right">People</TableHead>
          <TableHead className="text-right">Delivered</TableHead>
          <TableHead className="text-right">Bounced for good</TableHead>
          <TableHead className="text-right">Spam</TableHead>
          <TableHead className="text-right">Clicks</TableHead>
          <TableHead className="text-right">Unsubscribed</TableHead>
          {goals ? <TableHead className="text-right">Did it after</TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const { figures, issue } = row;
          return (
            <TableRow key={row.id} data-testid="campaign-row">
              <TableCell className="min-w-52 max-w-md align-top">
                <Link className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline" to={to({ open: row.id })}>
                  {row.name}
                </Link>
                <span className="numeric block text-xs text-muted-foreground">{when(row)}</span>
              </TableCell>
              <TableCell className="min-w-36 align-top">
                <SendingState sending={row} />
                {row.held?.reason ? <span className="block pl-[1.4rem] text-xs text-muted-foreground">{HELD_WORDS[row.held.reason]}</span> : row.paused?.by === 'guard' ? <span className="block pl-[1.4rem] text-xs text-muted-foreground">By the guard</span> : null}
                {issue && !issue.removedAt && (issue.onWeb || !issue.public) ? <span className="block pl-[1.4rem] text-xs text-muted-foreground">{issue.public ? 'On the web' : 'Private'}</span> : null}
              </TableCell>
              <TableCell className={cell}>{meant(row)?.toLocaleString() ?? '—'}</TableCell>
              <TableCell className={cell}>{figures ? <>{figures.delivered.toLocaleString()}{share(figures.delivered, figures.accepted)}</> : '—'}</TableCell>
              <TableCell className={cell}>{figures ? <>{figures.bouncedHard.toLocaleString()}{share(figures.bouncedHard, figures.accepted)}</> : '—'}</TableCell>
              <TableCell className={cell}>{figures ? <>{figures.complained.toLocaleString()}{share(figures.complained, figures.delivered)}</> : '—'}</TableCell>
              <TableCell className={cell}>{figures ? (figures.clicks?.toLocaleString() ?? 'Not counted') : '—'}</TableCell>
              <TableCell className={cell}>{figures ? <>{figures.unsubscribed.toLocaleString()}{share(figures.unsubscribed, figures.delivered)}</> : '—'}</TableCell>
              {goals ? <TableCell className={cell}>{figures ? <>{figures.goalReached.toLocaleString()}{share(figures.goalReached, figures.delivered)}</> : '—'}</TableCell> : null}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** Nothing is made until it is asked for (EM-405), and nothing is sent by making it. */
export function NewCampaign() {
  const { database, canEdit, isAdmin } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const lists = useLists();
  const templates = useTemplates();
  const [name, setName] = useState('');
  const [stream, setStream] = useState<'marketing' | 'service'>('marketing');
  const [chosen, setChosen] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState('');
  const listId = chosen ?? (lists.data?.length === 1 ? lists.data[0]!.id : '');
  const create = useAct({
    mutationFn: () => sendingsApi.create(database.id, { name: name.trim(), stream, ...(stream === 'marketing' && listId ? { listId } : {}), ...(templateId ? { templateId } : {}) }),
    onSuccess: (made) => {
      go({ open: made.id }, { replace: true, settled: true });
      toast.success('A draft. Nothing is sent before you press Send.');
      void refresh();
    },
  });
  if (!canEdit) return <EmptyState title="A Creator or Admin writes campaigns" />;
  const usable = (templates.data?.templates ?? []).filter(({ purpose }) => purpose !== 'transactional');
  return (
    <div className="space-y-5">
      <ViewHeader back="Campaigns" title="New campaign" />
      <Card>
        <CardContent className="pt-5">
          <form
            className="max-w-3xl space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) create.mutate();
            }}
          >
            <Field label="Name" hint="For your team. The people you write to do not see it, but in the address of its links.">
              {(id, hint) => <Input id={id} required maxLength={200} autoComplete="off" aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
            </Field>
            <RadioGroup aria-label="What kind of message" value={stream} onValueChange={(next) => setStream(next as typeof stream)} className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
              <Choice value="marketing" label="Marketing" explains="For the subscribers of a list. They can leave it from the message." />
              <Choice value="service" label="Service" explains={`About how people use the product: an outage, a change of terms. It reaches people whatever their lists${isAdmin ? '' : ', and only an Admin sends it'}.`} />
            </RadioGroup>
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              {stream === 'marketing' ? (
                <Field label="List" hint="You can change it, and narrow it, on the next page.">
                  {(id, hint) => (
                    <select id={id} className="select-native w-full" aria-describedby={hint} value={listId} onChange={(event) => setChosen(event.target.value)}>
                      <option value="">Choose it later</option>
                      {(lists.data ?? []).map((list) => (
                        <option key={list.id} value={list.id}>
                          {list.name} ({people(list.counts.subscribed)})
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              ) : null}
              <Field label="Begin with">
                {(id) => (
                  <select id={id} className="select-native w-full" value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                    <option value="">A blank page</option>
                    {usable.map((one) => (
                      <option key={one.id} value={one.id}>
                        The words of {one.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            {lists.error ? <Failed error={lists.error} retry={lists.refetch} /> : null}
            <ActProblem error={create.error} lost="No answer came. Look at the list of campaigns before you try again: the draft may be there." />
            <Button type="submit" disabled={create.isPending || name.trim() === ''}>
              Create the campaign
            </Button>
            <AskBeforeLeaving when={name.trim() !== '' && !create.isPending && !create.isSuccess} lost="The campaign is not created yet." />
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
