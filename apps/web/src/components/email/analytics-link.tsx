import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { deliveryApi, type AnalyticsLink } from '@/lib/email-delivery';
import { isLost } from '@/lib/email-sendings';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, Note, State } from './delivery-parts';
import { SendingNames } from './held';
import { Failed, Field, focusNext, peopleKey, useAct, useDirty, usePeople, useRefresh, type Unsaved } from './parts';

/** EM-106, EM-107: what happens to messages, told to an analytics database of the project as well, so that a funnel goes from a click to a purchase. */

/** Events copied within a minute wait for nothing: a click rests a few seconds, and a pass takes its turn. */
const LATE_MS = 60_000;
/** What analytics refuses, said to a person. */
const REFUSED: Record<string, string> = {
  event_too_old: 'they were older than it accepts, once an outage ended',
  event_name_limit: 'it has no room for another event name',
  event_blocked: 'somebody blocked an event name there',
};

export function AnalyticsLinkCard({ unsaved }: { unsaved: Unsaved }) {
  const { database, isAdmin } = usePeople();
  const queryClient = useQueryClient();
  const refresh = useRefresh();
  const key = peopleKey(database.id, 'analytics-link');
  const link = useQuery({ queryKey: key, queryFn: () => deliveryApi.analyticsLink(database.id), refetchInterval: 60_000 });
  // Somebody invited to the email database alone cannot see what else the project holds.
  const databases = useQuery({ queryKey: ['analytics-databases', database.projectId], queryFn: () => api.listAnalyticsDatabases(database.projectId), enabled: isAdmin });
  const linked = link.data ?? null;
  const [chosen, setChosen] = useState('');
  // The one that the question is about, whatever a colleague links meanwhile.
  const [asking, setAsking] = useState<'away' | { id: string; name: string } | null>(null);
  const card = useRef<HTMLHeadingElement>(null);
  const wanted = databases.data?.find(({ id }) => id === chosen && id !== linked?.analyticsDatabaseId);
  useDirty(unsaved, 'analytics', wanted !== undefined);
  const close = () => (setAsking(null), focusNext(card));
  const target = asking !== null && asking !== 'away' ? asking : null;
  // A colleague did it first, and the page has read so: there is nothing left to ask.
  const done = asking === 'away' ? link.data === null : target !== null && linked?.analyticsDatabaseId === target.id;
  const change = useAct({
    mutationFn: async (id: string | null) => {
      try {
        return await deliveryApi.linkAnalytics(database.id, id);
      } catch (error) {
        // It may be done all the same: what the server holds says so.
        if (!isLost(error)) throw error;
        const now = await deliveryApi.analyticsLink(database.id);
        if ((now?.analyticsDatabaseId ?? null) === id) return now;
        throw error;
      }
    },
    onSuccess: (now) => {
      queryClient.setQueryData(key, now);
      setChosen('');
      close();
      toast.success(now ? 'Linked. What happens from now on is copied.' : 'The link is gone. Nothing more is copied.');
      void queryClient.invalidateQueries({ queryKey: ['email-database', database.id] });
      void refresh();
    },
    onError: () => void link.refetch(),
  });
  useEffect(() => {
    if (!done || change.isPending) return;
    toast.info(target ? `${target.name} is linked already.` : 'The link is gone already.');
    setChosen('');
    close();
  }, [done, change.isPending]);
  const nameOf = (one: AnalyticsLink) => one.name ?? 'an analytics database you cannot open';
  return (
    <Card data-testid="analytics-link">
      <CardHeader>
        <CardTitle ref={card} tabIndex={-1} className="scroll-mt-20">
          Linked analytics database
        </CardTitle>
        <CardDescription>What happens to messages becomes events of the same person in your product, so that a funnel can go from a click to a purchase, and a campaign can have a goal on what people do there.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {link.data === undefined ? (
          link.error ? <Failed error={link.error} retry={link.refetch} /> : <Skeleton className="h-10" />
        ) : linked ? (
          <Linked link={linked} name={nameOf(linked)} />
        ) : (
          <State tone="waiting">Not linked. Nothing is copied.</State>
        )}
        {!isAdmin ? (
          <p className="text-[13px] text-muted-foreground">An Admin of both databases chooses it. An API key cannot.</p>
        ) : databases.data?.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            This project has no analytics database.{' '}
            <Link className="font-medium text-foreground underline underline-offset-4" to={`/projects/${database.projectId}`}>
              Create one in the project
            </Link>
            , then link it here.
          </p>
        ) : databases.data ? (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Analytics database" className="w-full sm:w-72">
              {(id) => (
                <select id={id} className="select-native w-full" value={wanted ? chosen : (linked?.analyticsDatabaseId ?? '')} onChange={(event) => setChosen(event.target.value)}>
                  {linked && databases.data.some(({ id: one }) => one === linked.analyticsDatabaseId) ? null : <option value={linked?.analyticsDatabaseId ?? ''}>{linked ? nameOf(linked) : 'Choose one'}</option>}
                  {databases.data.map((one) => (
                    <option key={one.id} value={one.id}>
                      {one.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Button variant={linked ? 'outline' : 'default'} disabled={!wanted || link.data === undefined} onClick={() => (change.reset(), setAsking({ id: wanted!.id, name: wanted!.name }), void link.refetch())}>
              {linked ? 'Change the link' : 'Link it'}
            </Button>
            {linked ? (
              <Button variant="destructive-outline" onClick={() => (change.reset(), setAsking('away'), void link.refetch())}>
                Take the link away
              </Button>
            ) : null}
            <p className="basis-full text-[13px] text-muted-foreground">You need to be an Admin of the analytics database too.</p>
          </div>
        ) : databases.error ? (
          databases.error instanceof ApiError && databases.error.status < 500 ? (
            <p className="text-[13px] text-muted-foreground">You are not a member of the project, so you cannot see its analytics databases. An Admin of both chooses.</p>
          ) : (
            <Failed error={databases.error} retry={databases.refetch} />
          )
        ) : null}
      </CardContent>
      <ConfirmDialog
        open={asking !== null && !done}
        onOpenChange={(open) => !open && !change.isPending && close()}
        title={asking === 'away' ? 'Take the link away?' : linked ? `Link ${target?.name ?? ''} instead?` : `Link ${target?.name ?? ''}?`}
        confirmLabel={asking === 'away' ? 'Take it away' : `Link ${target?.name ?? ''}${linked ? ' instead' : ''}`}
        pendingLabel="One moment"
        pending={change.isPending}
        harmless={linked === null}
        onConfirm={() => change.mutate(target?.id ?? null)}
        description={
          <>
            {linked ? (
              <>
                <p className="text-foreground">The clicks that were copied to {nameOf(linked)} are deleted there. The other events stay, and nothing more is copied to it.</p>
                {linked.openGoals.length > 0 ? (
                  <div className="space-y-1.5 text-foreground">
                    <p>
                      {linked.openGoals.length === 1 ? 'This goal is' : 'These goals are'} still being counted there, and {linked.openGoals.length === 1 ? 'ends' : 'end'} now. {linked.openGoals.length === 1 ? 'Its' : 'Their'} figures stay as they are:
                    </p>
                    <SendingNames sendings={linked.openGoals} />
                    <p>A test that this goal decides, and that has no winner yet, waits for a person to choose.</p>
                  </div>
                ) : null}
                <p>What is a draft or scheduled, with an event of {nameOf(linked)} as its goal, {asking === 'away' ? 'cannot be sent until its goal is changed' : 'looks for that event in the new one'}.</p>
              </>
            ) : null}
            {target ? (
              <>
                <p>From now on, and nothing from before, these become events there: sent, delivered, bounced, reported as spam and unsubscribed, for each contact with a user ID. Clicks too, for people who agreed to be tracked individually. Openings are never copied.</p>
                <p>Each carries the user ID and the campaign, never an address. They take six event names, which nothing else may then use there.</p>
              </>
            ) : null}
          </>
        }
      >
        <ActProblem error={change.error} />
      </ConfirmDialog>
    </Card>
  );
}

function Linked({ link: { since, waiting, refused }, name }: { link: AnalyticsLink; name: string }) {
  const late = waiting.since !== null && Date.now() - Date.parse(waiting.since) > LATE_MS;
  return (
    <div className="space-y-2">
      <State tone="good">
        <span className="font-medium">Linked to {name}</span>, since {formatDateTime(since)}. What was before is not there.
      </State>
      {late ? (
        <Note>
          <p>
            {pluralize(waiting.events, 'event')} {waiting.events === 1 ? 'waits' : 'wait'} to be copied, the oldest {formatRelative(waiting.since!)}. Analytics does not answer, or is catching up. Sending goes on, and nothing is lost meanwhile.
          </p>
        </Note>
      ) : null}
      {refused.length > 0 ? (
        <div className="space-y-1">
          <p>Not copied, for good:</p>
          <ul className="numeric list-disc space-y-0.5 pl-5">
            {refused.map(({ code, events, lastAt }) => (
              <li key={code}>
                {pluralize(events, 'event')}: {REFUSED[code] ?? 'it did not accept them'}. <span className="text-muted-foreground">Last {formatRelative(lastAt)}.</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
