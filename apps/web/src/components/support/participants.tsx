import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlertIcon, UserRoundPlusIcon } from 'lucide-react';
import type { SupportDatabase } from '@/lib/api';
import { inboxApi, isSessionError, type SupportConversation, type SupportEntry, type SupportParticipant, type SupportReach } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { whyWords } from '@/components/email/message-words';
import { errorText, Field, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { pluralize } from '@/lib/format';
import { Section } from './context-panel';
import { brief, CLAIMED, isClaimed, personName, useRefreshInbox, withoutDirection } from './parts';

/**
 * Who receives a reply and how (Customer Support SU-065, SU-068), and who takes part by a member's word (SU-058): what the reply box says before a word is
 * written, the part of the panel, and its dialogs.
 */

// --- What is known ------------------------------------------------------------------------------------

/** An address may be suppressed, and a domain fail, without a word in the conversation. */
const AGAIN_MS = 20_000;
export function useReach(databaseId: string, conversationId: string) {
  return useQuery({ queryKey: ['support-reach', databaseId, conversationId], queryFn: ({ signal }) => inboxApi.reach(databaseId, conversationId, signal), refetchInterval: AGAIN_MS, refetchOnWindowFocus: 'always' });
}
/** Asked again as soon as the conversation shows that it may be another: somebody wrote, was added, or signed in. For the one place that is always there while it is open. */
export function useFreshReach(database: SupportDatabase, conversation: SupportConversation) {
  const queryClient = useQueryClient();
  const reach = useReach(database.id, conversation.id);
  const { requester, participants, entries } = conversation;
  const about = JSON.stringify([conversation.id, requester, participants, entries.at(-1)?.id]);
  const [first] = useState(about);
  useEffect(() => {
    if (about !== first) void queryClient.invalidateQueries({ queryKey: ['support-reach', database.id, conversation.id] });
  }, [about]);
  return reach;
}
/** The linked email database. Null: none. */
export const useLinkedEmail = (databaseId: string) => useQuery({ queryKey: ['support-channel', databaseId], queryFn: () => inboxApi.channel(databaseId), select: ({ linked }) => linked, refetchInterval: 60_000 });
/** Who takes part now, by their address. */
export const takesPart = (participants: SupportParticipant[], address: string | null): SupportParticipant | undefined =>
  address === null ? undefined : participants.find((one) => one.removedAt === null && one.email?.toLowerCase() === address.toLowerCase());

const SUPPRESSED: Record<string, string> = { hard_bounce: 'a message to it bounced for good', complaint: 'its holder reported a message as spam', manual: 'your team suppressed it', unsubscribed_all: 'its holder asked for no more' };
export const suppressionWords = (reason: string) => SUPPRESSED[reason] ?? whyWords(reason);

/** Beside a message that is about to be sent on its own. */
export const HELD = 'No email leaves now: a backup was restored. It waits until an Admin releases it.';
export const ON_TEST = 'Email goes through the test connection, which delivers nothing: nobody receives it.';

/** No answer came to an act that does nothing more when it is asked again. */
export const UNANSWERED = 'Inlet did not answer, so it may have been done. Press again: it is not done twice.';

/**
 * After an act: the page is read again, then the dialog goes. What was pressed may be gone with it, and the keyboard then goes on from `to`. A page that cannot be
 * read again keeps nobody in the dialog.
 */
export function useSettle(databaseId: string) {
  const refresh = useRefreshInbox(databaseId);
  return async (close?: () => void, to?: () => HTMLElement | null) => {
    await Promise.race([refresh(), new Promise((resolve) => window.setTimeout(resolve, 3_000))]);
    close?.();
    // The dialog gives the focus back first, a moment after it is gone.
    if (to) window.setTimeout(() => (document.activeElement === document.body || document.activeElement === null) && to()?.focus({ preventScroll: true }), 60);
  };
}

/** The changes after which a reply reaches somebody else (SU-082): those that `requireSeen` of the server counts. */
const WHOM = ['participant_added', 'participant_removed', 'address_changed', 'attached'];
const changesWhom = ({ activity }: SupportEntry) => activity !== null && WHOM.includes(activity.kind);
/** Where the last of them stands. What was asked before it is not shown as what is. */
export const whomChanged = (entries: SupportEntry[]): number => entries.findLast(changesWhom)?.position ?? 0;
/** What the server would answer where no email database is linked and the application shows the person a reply: known without asking, so that nobody waits to send it. */
export const inAppAlone = ({ requester, participants, entries }: SupportConversation): SupportReach | undefined => {
  const person = participants.find(({ isRequester }) => isRequester);
  return person && (requester.userIdVerified || requester.deviceId !== null) ? { position: entries.at(-1)?.position ?? 0, problem: null, held: false, participants: [{ participantId: person.id, app: true, email: null }] } : undefined;
};
/** Up to where a member has read: nobody scrolls to an activity, and what these changes come to stands in the box. */
export function seenThrough(entries: SupportEntry[], lastSeen: number): number {
  if (entries[0] === undefined || entries[0].position > lastSeen + 1) return lastSeen;
  const next = entries.find(({ position, kind }) => position > lastSeen && kind !== 'activity');
  return next ? Math.max(lastSeen, next.position - 1) : Math.max(lastSeen, entries.at(-1)!.position);
}

// --- In the reply box --------------------------------------------------------------------------------------

const list = new Intl.ListFormat('en');
type Person = SupportReach['participants'][number];
const getsIt = ({ app, email }: Person) => app || (email !== null && email.suppressed === null);
/** Whether a reply would be taken. Null: not known yet. What keeps email from leaving refuses one that nobody would read in the application (SU-050). */
export const isReached = (reach: SupportReach | undefined): boolean | null => (reach ? reach.participants.some((one) => one.app || (getsIt(one) && reach.problem === null)) : null);
/** SU-081: images where the application is the only way to the person, else any file. */
export const takesFiles = (reach: SupportReach | undefined): boolean => {
  const person = reach?.participants[0];
  return person !== undefined && !(person.app && person.email?.suppressed !== null);
};

/** Who wrote since the last reply and is not proven to be who takes part: what to know before answering (SU-055, SU-057). */
function doubtsIn({ entries, participants }: SupportConversation) {
  const since = entries.slice(entries.findLastIndex(({ kind }) => kind === 'reply') + 1).flatMap(({ email }) => (email && !email.folded && !email.automatic && !email.fault ? [email] : []));
  const isHere = (address: string | null) => takesPart(participants, address) !== undefined;
  const strangers = [...new Map(since.filter((one) => !one.partOfConversation && !isHere(one.sender)).map((one) => [one.sender, one])).values()];
  const unproven = [...new Set(since.filter((one) => (one.partOfConversation || isHere(one.sender)) && !one.verified).map(({ sender }) => sender ?? 'an unknown sender'))];
  return { strangers, unproven };
}

const minutes = (count: number) => (count % 60 === 0 && count > 0 ? pluralize(count / 60, 'hour') : pluralize(count, 'minute'));
const LINKED = 'font-medium text-foreground underline underline-offset-4';

/** Read before anything is written. One line for the ordinary, and one more for each thing that is not. */
export function Recipients({ database, conversation, reach, failed, onAddress }: { database: SupportDatabase; conversation: SupportConversation; reach: SupportReach | undefined; /** The last time this was asked. */ failed: unknown; /** To give the person an address, or another one. */ onAddress: () => void }) {
  const { requester } = conversation;
  const name = personName(requester);
  const linked = useLinkedEmail(database.id);
  const claims = isClaimed(requester) && !isGiven(conversation) ? ` (${CLAIMED})` : '';
  const who = <strong className="font-semibold text-foreground" dir="auto" title={name}>{brief(name)}</strong>;
  if (!reach) {
    if (failed && !isSessionError(failed)) return <p>Who would receive a reply is not known: Inlet did not answer. If nobody would, it is not sent.</p>;
    return <p>Looking up who would receive a reply to {who}.</p>;
  }
  const [person, ...others] = reach.participants;
  const email = person?.email ?? null;
  const address = email && (withoutDirection(email.address) === name ? null : <bdi className="break-all text-foreground" title={email.address}>{brief(email.address)}</bdi>);
  const byEmail = email !== null && email.suppressed === null;
  const reached = others.filter(getsIt);
  const suppressed = reach.participants.flatMap((one) => (one.email?.suppressed ? [one.email] : []));
  const nobody = !reach.participants.some(getsIt);
  /** There is an address, and email alone would bring it, which cannot leave: the server refuses the reply. */
  const stuck = !nobody && isReached(reach) === false;
  const { strangers, unproven } = doubtsIn(conversation);
  const delay = database.emailDelayMinutes;
  const change = (words: string) => (linked.data ? <button type="button" className={LINKED} onClick={onAddress}>{words}</button> : null);
  return (
    <div className="space-y-1">
      <p>
        {nobody ? (
          <>
            <strong className="font-semibold text-foreground">Nobody would receive a reply.</strong> <bdi title={name}>{brief(name)}</bdi>{' '}
            {email ? 'cannot be written to.' : linked.data === null ? 'has neither a verified user ID nor a device that can read the answer, and no email database is linked in Channels.' : 'has neither a verified user ID nor a device that can read the answer, and no address.'} {email ? null : change('Give an address')}
          </>
        ) : stuck ? (
          <>
            <strong className="font-semibold text-foreground">No reply can be sent to</strong> {who} <strong className="font-semibold text-foreground">now.</strong> {reach.problem!.message} Channels says what to do.
          </>
        ) : byEmail && person!.app ? (
          email.when === 'now' ? (
            <>To {who}{claims}, by email{address ? <> to {address}</> : null}, and in the app.</>
          ) : delay === 0 ? (
            <>To {who}{claims}, in the app, and by email{address ? <> to {address}</> : null}.</>
          ) : (
            <>To {who}{claims}, in the app; by email{address ? <> to {address}</> : null} after {minutes(delay)}, if they have not read it.</>
          )
        ) : byEmail ? (
          <>To {who}{claims}, by email{address ? <> to {address}</> : null}.</>
        ) : person!.app ? (
          <>To {who}{claims}, in the app. They will see this when they next open the app.</>
        ) : (
          <>
            Not to {who}, who cannot receive it. {email ? null : change('Give an address')}
          </>
        )}
      </p>
      {reached.length > 0 && !stuck ? (
        <p>
          {nobody || !getsIt(person!) ? 'To' : 'Also to'} <span className="break-all text-foreground">{list.format(reached.map(({ email: one }) => brief(one!.address)))}</span>, {reached.length === 1 ? 'by an email of their own' : 'each by an email of their own'}. They do not see what the others answer.
        </p>
      ) : null}
      {suppressed.map(({ address: one, suppressed: why }) => (
        <p key={one}>
          <strong className="font-semibold text-foreground">
            <bdi className="break-all" title={one}>{brief(one)}</bdi> receives nothing by email
          </strong>
          : {suppressionWords(why!)}.{' '}
          An Admin of the email database can{' '}
          {linked.data?.name != null ? (
            <Link to={`/email-databases/${linked.data.emailDatabaseId}?tab=people&panel=suppressions`} className={LINKED}>
              lift the suppression
            </Link>
          ) : (
            'lift the suppression'
          )}
          .{' '}
          {one === email?.address ? change('Change the address') : null}
        </p>
      ))}
      {!stuck && (byEmail || reached.length > 0) ? (
        reach.held ? (
          <p>
            <strong className="font-semibold text-foreground">No email leaves now.</strong> {database.hold ? 'This support database' : 'The email database'} was restored from a backup: the email waits until an Admin releases it.
          </p>
        ) : reach.problem ? (
          <p>
            <strong className="font-semibold text-foreground">No email leaves now.</strong> {reach.problem.message} An email waits for a day, and is then given up.
          </p>
        ) : null
      ) : null}
      {linked.data?.testConnection && reach.participants.some((one) => one.email !== null) ? (
        <p>
          <strong className="font-semibold text-foreground">Email goes through the test connection,</strong> which delivers nothing: nobody receives it, whatever the timeline says.
        </p>
      ) : null}
      {strangers.length > 0 || unproven.length > 0 ? (
        <div role="note" className="flex gap-1.5 text-foreground">
          <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <div className="min-w-0 space-y-1">
            {strangers.map(({ sender, verified }) => (
              <p key={sender}>
                <bdi className="break-all font-medium" title={sender ?? undefined}>{brief(sender ?? 'An unknown sender')}</bdi>, who is not part of this conversation, wrote here and receives nothing.{verified ? '' : ' Sender not verified.'}
              </p>
            ))}
            {unproven.length > 0 ? (
              <p>
                <strong className="font-medium">Sender not verified:</strong> what came under <span className="break-all">{list.format(unproven.map(brief))}</span> may be from somebody else.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {failed && !isSessionError(failed) ? <p>This could not be looked up again just now, and may have changed.</p> : null}
    </div>
  );
}

/** A member gave the address of the person, who claims nothing by it. */
export const isAddressGiven = ({ participants }: Pick<SupportConversation, 'participants'>): boolean => participants.some(({ isRequester, givenByMember }) => isRequester && givenByMember);
/** It is also what stands for them: they typed no name. */
export const isGiven = (conversation: Pick<SupportConversation, 'participants' | 'requester'>): boolean => conversation.requester.name === null && isAddressGiven(conversation);

// --- In the panel --------------------------------------------------------------------------------------------

export type Taking = { what: 'add'; address?: string } | { what: 'address' } | { what: 'remove'; participant: SupportParticipant };
const added = ({ isRequester, removedAt, merged }: SupportParticipant) => !isRequester && removedAt === null && !merged;
/** What the panel has to show of it: somebody can be added, or was. */
export const hasPeople = (conversation: SupportConversation, linked: unknown): boolean => linked != null || conversation.participants.some(added);

export function People({ databaseId, conversation, editable, nameOf }: { databaseId: string; conversation: SupportConversation; editable: boolean; nameOf: (id: string) => string }) {
  const [taking, setTaking] = useState<Taking | null>(null);
  const linked = useLinkedEmail(databaseId).data != null;
  const reach = useReach(databaseId, conversation.id).data;
  const [person] = conversation.participants;
  const reached = reach?.participants[0];
  const others = conversation.participants.filter(added);
  const why = (id: string) => reach?.participants.find(({ participantId }) => participantId === id)?.email?.suppressed;
  const small = 'break-words text-xs text-muted-foreground';
  return (
    <Section title="Who receives the replies">
      <ul className="space-y-2.5 text-[13px]">
        <li className="space-y-0.5">
          <p className="break-all">
            <bdi>{reached?.email?.address ?? person?.email ?? personName(conversation.requester)}</bdi>
          </p>
          {reached ? (
            <p className={small}>
              {reached.email?.suppressed
                ? `${reached.app ? 'In the app alone' : 'Receives nothing'}: ${suppressionWords(reached.email.suppressed)}`
                : reached.email
                  ? reached.app
                    ? 'Their conversation. In the app and by email'
                    : 'Their conversation. By email'
                  : reached.app
                    ? 'Their conversation. In the app'
                    : 'Their conversation. Nothing can reach them'}
            </p>
          ) : null}
          {editable && linked ? (
            <Button variant="outline" size="sm" className="mt-1 h-7 px-2.5" onClick={() => setTaking({ what: 'address' })}>
              {reached?.email || person?.email ? 'Change their address' : 'Give an address'}
            </Button>
          ) : null}
        </li>
        {others.map((one) => (
          <li key={one.id} className="space-y-0.5">
            <p className="break-all">
              <bdi>{one.email ?? 'Somebody whose address was erased'}</bdi>
            </p>
            <p className={small}>{why(one.id) ? `Receives nothing: ${suppressionWords(why(one.id)!)}` : `Added by ${one.addedByUserId ? nameOf(one.addedByUserId) : 'somebody who left'}. By email`}</p>
            {editable ? (
              <Button variant="outline" size="sm" className="mt-1 h-7 px-2.5" aria-label={`Remove ${one.email ?? 'them'}`} onClick={() => setTaking({ what: 'remove', participant: one })}>
                Remove
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {editable && linked ? (
        <Button variant="ghost" size="sm" className="-ms-2 h-7 px-2" onClick={() => setTaking({ what: 'add' })}>
          <UserRoundPlusIcon />
          Add somebody
        </Button>
      ) : null}
      {taking ? <TakingDialog databaseId={databaseId} conversation={conversation} taking={taking} onClose={() => setTaking(null)} onDone={() => document.querySelector<HTMLElement>('[data-part="Who receives the replies"] h3')} /> : null}
    </Section>
  );
}

// --- Changing it ------------------------------------------------------------------------------------------------

/** Each of these does nothing more when it is asked twice, so a lost answer is only pressed again. `onDone`: where the keyboard goes on. */
export function TakingDialog({ databaseId, conversation, taking, onClose, onDone }: { databaseId: string; conversation: SupportConversation; taking: Taking; onClose: () => void; onDone: () => HTMLElement | null }) {
  const settle = useSettle(databaseId);
  const person = conversation.participants.find(({ isRequester }) => isRequester);
  const [address, setAddress] = useState(taking.what === 'add' ? (taking.address ?? '') : '');
  const act = useAct<unknown>({
    mutationFn: () =>
      taking.what === 'add'
        ? inboxApi.addParticipant(databaseId, conversation.id, address.trim())
        : taking.what === 'address'
          ? inboxApi.changeAddress(databaseId, conversation.id, person!.id, address.trim())
          : inboxApi.removeParticipant(databaseId, conversation.id, taking.participant.id),
    onSuccess: () => settle(onClose, onDone),
    onError: () => void settle(),
  });
  const words: Record<Taking['what'], { title: string; label: string; pending: string; says: ReactNode }> = {
    add: {
      title: 'Add somebody to the conversation',
      label: 'Add them',
      pending: 'Adding',
      says: (
        <>
          <p>They receive the replies sent from now on, each as an email of their own, and nothing that was written before.</p>
          <p>What they answer comes here, for your team alone. Nobody else in the conversation sees it, nor is told of them.</p>
        </>
      ),
    },
    address: {
      title: 'Where replies to the person go',
      label: 'Change the address',
      pending: 'Changing',
      says: (
        <>
          <p>Replies to {personName(conversation.requester)} go to this address from now on, with those that still wait, before any other address of theirs.</p>
          <p>Whoever reads that mailbox reads your replies. Nothing proves that it is theirs, so make sure of it first.</p>
        </>
      ),
    },
    remove: {
      title: 'Remove them from the conversation?',
      label: 'Remove them',
      pending: 'Removing',
      says: (
        <p>
          <bdi className="break-all font-medium text-foreground">{taking.what === 'remove' ? (taking.participant.email ?? 'This person') : null}</bdi> receives nothing more, the replies that wait included. What they still answer comes here, marked as from somebody who is not part of the conversation.
        </p>
      ),
    },
  };
  const { title, label, pending, says } = words[taking.what];
  return (
    <ConfirmDialog open onOpenChange={(open) => !open && !act.isBusy() && onClose()} title={title} confirmLabel={label} pendingLabel={pending} pending={act.isPending} harmless={taking.what !== 'remove'} blocked={taking.what !== 'remove' && address.trim() === ''} onConfirm={() => act.mutate()} description={says}>
      {taking.what === 'remove' ? null : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (address.trim() !== '') act.mutate();
          }}
        >
          <Field label="Address">{(id) => <Input id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={320} readOnly={act.isPending} value={address} onChange={(event) => (setAddress(event.target.value), act.reset())} />}</Field>
        </form>
      )}
      <Problem>{act.error ? errorText(act.error, UNANSWERED) : null}</Problem>
    </ConfirmDialog>
  );
}

/** Whether replies to the person went elsewhere when this one was sent: an address was changed after it, and it was not sent again since. */
export const isMovedSince = (entry: SupportEntry, entries: SupportEntry[]): boolean => {
  const moved = entries.findLast(({ activity, position }) => activity?.kind === 'address_changed' && position > entry.position)?.position ?? 0;
  return moved > 0 && !entries.some(({ activity, position }) => activity?.kind === 'sent_again' && activity.details.replyId === entry.id && position > moved);
};
