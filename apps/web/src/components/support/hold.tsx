import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import type { SupportDatabase } from '@/lib/api';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { channelApi, type SupportHold } from '@/lib/support-channel';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ActProblem } from '@/components/email/delivery-parts';
import { Failed, focusNext, useAct } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { EmailLink, useChannel } from './channel-parts';
import { canEdit, subjectOf } from './parts';

const holdKey = (databaseId: string) => ['support-hold', databaseId];
/** Asked once a page, and again only while there is something to follow. */
export const useHold = (databaseId: string) =>
  useQuery({ queryKey: holdKey(databaseId), queryFn: () => channelApi.hold(databaseId), staleTime: 15_000, refetchInterval: (query) => (query.state.data && (query.state.data.held || query.state.data.emailDatabaseHeld || query.state.data.toDecide.replies > 0) ? 15_000 : false) });

const replies = (count: number) => pluralize(count, 'reply', 'replies');

/**
 * Section 11: restored from a backup, no reply leaves by email until an Admin has read this and released it; and afterwards, the replies of which nobody
 * knows whether they left, until a person has decided of each. Over every group.
 */
export function SupportHoldBanner({ database, role, className }: { database: SupportDatabase; role: Role | undefined; className?: string }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const hold = useHold(database.id);
  const now = hold.data;
  const held = now ? now.held : database.hold !== null;
  const undecided = (now?.toDecide.replies ?? 0) > 0;
  const email = useChannel(database.id, now?.emailDatabaseHeld === true).data?.linked ?? null;
  const label = now?.label ?? database.hold?.label ?? '';
  const release = useAct({
    mutationFn: () => channelApi.release(database.id, label),
    onSuccess: async (answer) => {
      queryClient.setQueryData(holdKey(database.id), answer);
      await done(answer);
    },
    // Without an answer it may have been done, by this press or by somebody else.
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey: holdKey(database.id) });
      const answer = queryClient.getQueryData<SupportHold>(holdKey(database.id));
      if (answer && !answer.held) await done(answer);
    },
  });
  const done = async (answer: SupportHold) => {
    setAsking(false);
    toast.success(answer.emailDatabaseHeld ? 'Released. Replies leave once the email database is released too.' : 'Released. What was written since the restore leaves now.');
    focusNext(answer.toDecide.replies > 0 ? title : place);
    await queryClient.invalidateQueries({ queryKey: ['support-database', database.id] });
  };
  // The dialog of a release stays for its answer, whoever released it meanwhile.
  if (!held && !undecided && !asking) return <div ref={place} tabIndex={-1} />;
  const other = email?.name ? <EmailLink to={email.emailDatabaseId} search="tab=messages">{email.name}</EmailLink> : 'The email database it is linked to';
  return (
    <div ref={place} tabIndex={-1} className={cn('mb-5 space-y-3 rounded-lg border border-warning/60 bg-warning/10 px-5 py-4 text-sm', className)}>
      {held ? (
        <section aria-labelledby="support-hold-title" data-testid="support-hold" className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0 max-w-[84ch] flex-1 basis-80 space-y-1.5">
              <h2 id="support-hold-title" className="text-[15px] font-semibold">
                Nothing leaves: this support database was restored from a backup
              </h2>
              <p>Your team can answer, and people who use your app read it there. Until an Admin releases it, no reply leaves by email, no webhook is sent, and nobody is told that a conversation is Late. Nothing that waits is lost for 30 days, so read what follows first.</p>
            </div>
            {role === 'admin' ? (
              <Button size="sm" disabled={!now} onClick={() => setAsking(true)}>
                Release it
              </Button>
            ) : (
              <p className="text-[13px]">Only an Admin can release it.</p>
            )}
          </div>
          {!now && hold.error ? <Failed error={hold.error} retry={hold.refetch} /> : null}
          {now ? <Facts hold={now} /> : null}
          {now?.emailDatabaseHeld ? <p>{other} is held too, and is released apart. A reply leaves when both are.</p> : null}
        </section>
      ) : null}
      {now && undecided ? <Undecided hold={now} mayDecide={canEdit(role)} title={title} apart={held} other={!held && now.emailDatabaseHeld ? <p>{other} is still held, so nothing leaves by email yet.</p> : null} /> : null}
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => release.isBusy() || (release.reset(), setAsking(open))}
        title="Release this support database?"
        confirmText={label}
        confirmLabel="Release it"
        pendingLabel="Releasing"
        pending={release.isPending}
        onConfirm={() => release.mutate()}
        description={
          <>
            {now?.waiting ? (
              <ul className="list-disc space-y-1 pl-5">
                <li>{now.waiting.fromBackup === 0 ? 'No reply waited in the backup.' : `${replies(now.waiting.fromBackup)} that waited in the backup ${now.waiting.fromBackup === 1 ? 'is' : 'are'} not sent by this. ${now.waiting.fromBackup === 1 ? 'It' : 'Each'} may have left since, and a person decides afterwards.`}</li>
                <li>{now.waiting.acceptedSince === 0 ? 'No reply was written since the restore.' : `${replies(now.waiting.acceptedSince)} written since the restore ${now.waiting.acceptedSince === 1 ? 'leaves' : 'leave'}${now.emailDatabaseHeld ? ', once the email database is released too' : ''}.`}</li>
                {now.waiting.webhooks > 0 ? <li>{`${pluralize(now.waiting.webhooks, 'delivery', 'deliveries')} of webhooks ${now.waiting.webhooks === 1 ? 'waits, and leaves' : 'wait, and leave'} after the release${now.emailDatabaseHeld ? ', once the email database is released too' : ''}.`}</li> : null}
              </ul>
            ) : null}
            <p>It cannot be held again without restarting the server. What to type is the label the server was started with.</p>
          </>
        }
      >
        <ActProblem error={release.error} lost="No answer came, so it may be released already. The page behind shows what is." />
      </ConfirmDialog>
    </div>
  );
}

function Facts({ hold: { waiting, lastActivityAt, mailMissing } }: { hold: SupportHold }) {
  const fact = (name: string, value: string, what: ReactNode) => (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-[13px] text-muted-foreground">{name}</dt>
      <dd className="space-y-0.5">
        <span className="numeric block break-words font-medium">{value}</span>
        {what ? <span className="block text-[13px]">{what}</span> : null}
      </dd>
    </div>
  );
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-t border-warning/40 pt-3 sm:grid-cols-3">
      {fact('The last activity in the backup', lastActivityAt ? formatDateTime(lastActivityAt) : 'Not known', mailMissing ? `What people wrote by email from then until ${formatDateTime(mailMissing.until)} may be missing: the mail provider deletes what Inlet took.` : 'What happened after it is not here.')}
      {fact('Waited in the backup', waiting && waiting.fromBackup > 0 ? replies(waiting.fromBackup) : 'No reply', waiting && waiting.fromBackup > 0 ? 'It may have left since, so nothing of it is sent.' : null)}
      {fact('Written since', waiting && waiting.acceptedSince > 0 ? replies(waiting.acceptedSince) : 'No reply', waiting && waiting.acceptedSince > 0 ? 'It leaves after the release.' : null)}
      {waiting && waiting.webhooks > 0 ? fact('Webhooks', pluralize(waiting.webhooks, 'delivery', 'deliveries'), 'They leave after the release.') : null}
    </dl>
  );
}

function Undecided({ hold: { toDecide, mailMissing, held }, mayDecide, title, apart, other }: { hold: SupportHold; mayDecide: boolean; title: React.RefObject<HTMLHeadingElement | null>; apart: boolean; other: ReactNode }) {
  const { replies: count, conversations } = toDecide;
  const shown = conversations.reduce((sum, { entryIds }) => sum + entryIds.length, 0);
  return (
    <section aria-labelledby="support-undecided-title" data-testid="support-undecided" className={cn('space-y-2', apart && 'border-t border-warning/40 pt-3')}>
      <h2 id="support-undecided-title" ref={title} tabIndex={-1} className="scroll-mt-20 text-[15px] font-semibold">
        Had {count === 1 ? 'it' : 'they'} left? {replies(count)} that the backup brought back
      </h2>
      <p className="max-w-[84ch]">
        Nothing here can tell, and Inlet sends nothing of it by itself.{' '}
        {mayDecide
          ? `Open the conversation${held ? ' once this is released' : ''}, and press Send again if the person should have the reply, even twice. To say no, solve the conversation. If it is solved already, open it again first, then solve it.`
          : `A Creator or an Admin decides${held ? ' once this is released' : ''}: they send the reply again from its conversation, or solve the conversation.`}
      </p>
      <ul className="flex flex-wrap gap-x-5 gap-y-1.5">
        {conversations.map(({ id, number, subject, entryIds }) => (
          <li key={id} className="min-w-0 max-w-full truncate">
            <Link className="font-medium underline underline-offset-4" to={`?tab=inbox&conversation=${id}`}>
              Conversation {number}
            </Link>
            <span className="text-muted-foreground">
              , {subjectOf(subject)}
              {entryIds.length > 1 ? ` (${replies(entryIds.length)})` : ''}
            </span>
          </li>
        ))}
      </ul>
      {count > shown ? <p>And {replies(count - shown)} more, which show once these are decided.</p> : null}
      {!held && mailMissing ? (
        <p className="max-w-[84ch]">
          What people wrote by email between {formatDateTime(mailMissing.from)} and {formatDateTime(mailMissing.until)} may be missing, since the mail provider deletes what Inlet took. Ask whoever mentions a message you do not have to write again.
        </p>
      ) : null}
      {other}
    </section>
  );
}
