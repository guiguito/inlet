import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import type { EmailDatabase } from '@/lib/api';
import { deliveryApi, STREAMS, type Hold } from '@/lib/email-delivery';
import { isIssue } from '@/lib/email-sendings';
import { formatDateTime, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { ActProblem, State, STREAM_WORDS } from './delivery-parts';
import { Failed, peopleKey, useAct } from './parts';
import { BothTimes, people, sendingsText } from './sending-parts';

/** Hub section 11: restored from a backup, it sends nothing until an Admin has read this and released it. Over every group. */
export default function HoldBanner({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const hold = useQuery({
    queryKey: peopleKey(database.id, 'hold'),
    queryFn: () => deliveryApi.hold(database.id),
    refetchInterval: (query) => (query.state.data?.suppressionLists.some(({ state }) => state === 'reading') ? 3_000 : 60_000),
  });
  const release = useAct({
    mutationFn: () => deliveryApi.release(database.id, database.hold!.label),
    onSuccess: async () => {
      setAsking(false);
      toast.success('Released. What was accepted since the restore leaves now.');
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['email-database', database.id] }), queryClient.invalidateQueries({ queryKey: peopleKey(database.id) })]);
    },
  });
  const now = hold.data;
  const reading = now?.suppressionLists.some(({ state }) => state === 'reading') ?? false;
  return (
    <section aria-labelledby="hold-title" className="mb-5 space-y-3 rounded-lg border border-warning/60 bg-warning/10 px-5 py-4 text-sm" data-testid="hold">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-[84ch] flex-1 basis-80 space-y-1.5">
          <h2 id="hold-title" className="text-[15px] font-semibold">
            Nothing is sent: this email database was restored from a backup
          </h2>
          <p>Messages and webhooks are accepted, and wait until an Admin releases them. Waiting loses nothing, so read what follows first.</p>
        </div>
        {role === 'admin' ? (
          <div className="space-y-1">
            <Button size="sm" disabled={!now?.canRelease} aria-describedby={reading ? 'hold-reading' : undefined} onClick={() => setAsking(true)}>
              Release it
            </Button>
            {reading ? (
              <p id="hold-reading" className="text-[13px]">
                Once the lists below are read
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-[13px]">Only an Admin can release it.</p>
        )}
      </div>
      {!now && hold.error ? <Failed error={hold.error} retry={hold.refetch} /> : null}
      {now ? <Facts hold={now} databaseId={database.id} canEdit={role === 'admin' || role === 'creator'} /> : null}
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => (release.reset(), setAsking(open))}
        title="Release this email database?"
        confirmText={database.hold!.label}
        confirmLabel="Release it"
        pendingLabel="Releasing"
        pending={release.isPending}
        onConfirm={() => release.mutate()}
        description={
          <>
            {now?.waiting && now.waiting.sendings > 0 ? (
              <p className="text-foreground">{sendingsText(now.waiting.sendings)} {now.waiting.sendings === 1 ? 'is' : 'are'} not sent by this. Afterwards, somebody says on the page of each whether it had left.</p>
            ) : null}
            {now?.waiting ? (
              <ul className="list-disc space-y-1 pl-5">
                <li>{staged(now) === 0 ? 'No message waited in the backup.' : `${pluralize(staged(now), 'message')} that waited in the backup will be marked as unknown. None leaves by itself. A person can send a transactional one again.`}</li>
                <li>
                  {pluralize(now.waiting.acceptedSince, 'message')} accepted since the restore will leave{now.waiting.webhooks > 0 ? `, and ${pluralize(now.waiting.webhooks, 'webhook delivery', 'webhook deliveries')} that ${now.waiting.webhooks === 1 ? 'waits' : 'wait'}` : ''}.
                </li>
              </ul>
            ) : null}
            {now?.optOutsLostSince ? (
              <p className="text-foreground">
                Whoever unsubscribed or complained after {formatDateTime(now.optOutsLostSince)} is not known here as having left, and can be written to again. Contacts erased since then are back.
              </p>
            ) : null}
            <p>It cannot be held again without restarting the server. The name to type is the label the server was started with.</p>
          </>
        }
      >
        <ActProblem error={release.error} />
      </ConfirmDialog>
    </section>
  );
}

/** With those whose answer was awaited: the release makes them all unknown, and the activity counts them. */
const staged = ({ waiting }: Hold) => (waiting ? STREAMS.reduce((sum, stream) => sum + waiting.stagedBefore[stream], waiting.inDoubt) : 0);

function Facts({ hold, databaseId, canEdit }: { hold: Hold; databaseId: string; canEdit: boolean }) {
  const { waiting, lastActivityAt, optOutsLostSince, suppressionLists, sendings } = hold;
  const kinds = waiting ? STREAMS.filter((stream) => waiting.stagedBefore[stream] > 0).map((stream) => `${waiting.stagedBefore[stream].toLocaleString()} ${STREAM_WORDS[stream].name.toLowerCase()}`).concat(waiting.inDoubt > 0 ? `${waiting.inDoubt.toLocaleString()} without an answer` : []) : [];
  const fact = (name: string, value: string, what: ReactNode) => (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-[13px] text-muted-foreground">{name}</dt>
      <dd className="space-y-0.5">
        <span className="numeric block break-words font-medium">{value}</span>
        {what ? <span className="block text-[13px]">{what}</span> : null}
      </dd>
    </div>
  );
  const link = (label: string, search: string) => (
    <Link className="break-words font-medium underline underline-offset-4" to={`/email-databases/${databaseId}?${search}`}>
      {label}
    </Link>
  );
  const read = suppressionLists.filter(({ state }) => state === 'read');
  return (
    <>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-t border-warning/40 pt-3 sm:grid-cols-2 xl:grid-cols-4">
        {fact('The last activity in the backup', lastActivityAt ? formatDateTime(lastActivityAt) : 'Not known', 'What happened after it is not here.')}
        {fact(
          'Not known here as having left',
          optOutsLostSince ? 'Whoever left since' : 'Not known',
          <>
            No provider keeps unsubscribes. If you have a list of them elsewhere, {link('import it as suppressions', 'tab=people&panel=suppressions')} before you release. Contacts erased since are back: erase them again.
          </>,
        )}
        {fact('Waited in the backup', kinds.length > 0 ? new Intl.ListFormat('en').format(kinds) : 'No message', kinds.length > 0 ? 'They may have left since, so none is sent: each is marked as unknown.' : null)}
        {fact(
          'Leaves at the release',
          waiting ? `${pluralize(waiting.acceptedSince, 'message')}, ${pluralize(waiting.webhooks, 'webhook delivery', 'webhook deliveries')}` : 'Nothing',
          waiting && waiting.webhooks > 0 ? 'The messages accepted since the restore. A webhook delivery that had left before is repeated under the same ID.' : 'The messages accepted since the restore.',
        )}
      </dl>
      {sendings.length > 0 ? (
        <section aria-labelledby="hold-sendings" className="space-y-2 border-t border-warning/40 pt-3" data-testid="hold-sendings">
          <h3 id="hold-sendings" className="font-medium">
            Had they left? {sendingsText(waiting?.sendings ?? sendings.length)} that the backup brought back
          </h3>
          <p className="max-w-[84ch]">They may have left after the backup was taken, and nothing here can tell. The release sends none of them. Once it is done, a person says on the page of each whether it had left: look at an inbox, or at what your mail provider sent, before you answer.</p>
          <ul className="grid grid-cols-1 gap-x-6 gap-y-2 lg:grid-cols-2">
            {sendings.map(({ id, name, scheduledAt, timezone, startedAt, people: count, hadLeft }) => (
              <li key={id} className="min-w-0">
                {link(name, `tab=messages&panel=${isIssue(id) ? 'newsletters' : 'campaigns'}&open=${id}`)}
                <span className="numeric block text-[13px]">
                  {startedAt ? `It had begun on ${formatDateTime(startedAt)}` : scheduledAt ? <>It was to leave on <BothTimes at={scheduledAt} timezone={timezone ?? 'UTC'} /></> : 'It waited'}
                  {count === null ? '' : `, for ${people(count)}`}.{hadLeft === null ? '' : ` Somebody said that it had ${hadLeft ? '' : 'not '}left, and that work was cut short.`}
                </span>
              </li>
            ))}
          </ul>
          {waiting && waiting.sendings > sendings.length ? <p>And {(waiting.sendings - sendings.length).toLocaleString()} more, among your issues and campaigns.</p> : null}
        </section>
      ) : null}
      {suppressionLists.length > 0 ? (
        <ul role="status" className="space-y-1">
          {read.length > 0 ? (
            <li>
              <State tone="good">{read.length === 1 ? `The suppression list of ${read[0]!.name} was read again.` : `The suppression lists of ${read.length} connections were read again.`}</State>
            </li>
          ) : null}
          {suppressionLists
            .filter(({ state }) => state !== 'read')
            .map((list) => (
              <li key={list.connectionId}>
                <State tone={list.state === 'failed' ? 'bad' : 'waiting'}>
                  {list.state === 'reading' ? (
                    `The suppression list of ${list.name} is being read again.`
                  ) : (
                    <>
                      The suppression list of {list.name} could not be read: {list.problem ?? 'the provider did not say why.'} Whoever it holds could be written to again. {canEdit ? link('Open the connection', `tab=delivery&panel=connections&open=${list.connectionId}`) : null}
                    </>
                  )}
                </State>
              </li>
            ))}
        </ul>
      ) : null}
    </>
  );
}
