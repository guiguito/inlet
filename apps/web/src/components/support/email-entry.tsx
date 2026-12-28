import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRightIcon, CodeXmlIcon, DownloadIcon, ImageIcon, SendIcon, TriangleAlertIcon, UserRoundPlusIcon } from 'lucide-react';
import { inboxApi, type MailEntry, type SupportConversation, type SupportDelivery, type SupportEntry, type SupportParticipant } from '@/lib/support-inbox';
import { linksOf, loadsRemote } from '@/lib/email-frame';
import { whyWords } from '@/components/email/message-words';
import { errorText, Failed, useAct } from '@/components/email/parts';
import { MessageFrame } from '@/components/email/preview';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api';
import { formatDateTime, pluralize } from '@/lib/format';
import { HELD, ON_TEST, suppressionWords, takesPart, UNANSWERED, useLinkedEmail, useReach, useSettle } from './participants';
import { brief, withoutDirection } from './parts';

/**
 * What a message that came by email says beside its text (Customer Support SU-055 to SU-063), and what became of a reply that left by email (SU-068, SU-069).
 * Strangers write here: names, subjects and addresses are text of any length, and the HTML is shown in a sealed frame alone. Ordinary mail has none of the marks.
 */

const list = new Intl.ListFormat('en');
const QUIET = 'text-xs text-muted-foreground';

const FOLDED: Record<string, string> = { spam: 'the mail provider judged it to be spam', blocked: 'its sender is blocked' };
const LEFT_OUT: Record<string, string> = {
  program: 'which is a program',
  infected: 'since a virus was found in this message',
  spam: 'since the message was judged to be spam',
  blocked: 'since its sender is blocked',
  too_many_files: 'past the 20 files that are kept of a message',
  too_large: 'past the 25 MB that are kept of a message',
  not_scanned: 'since the malware scanner did not get through it',
  too_much_mail: 'since too much mail arrived at once',
  too_long: 'past the length that is kept of a text',
  erased: 'since a person it names was erased',
};

function Mark({ children }: { children: ReactNode }) {
  return (
    <p role="note" className="flex gap-1.5 rounded-md border border-warning/60 bg-warning/10 px-2.5 py-1.5 text-[13px]">
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

export type MailActs = {
  /** Null for who may change nothing. */
  onAdd: ((address: string) => void) | null;
  isAdmin: boolean;
};

/** Around the text of the message, which is `children`. */
export function MailMessage({ databaseId, conversationId, entry, email, subject, participants, acts, children }: { databaseId: string; conversationId: string; entry: SupportEntry; email: MailEntry; /** Of the conversation. */ subject: string; participants: SupportParticipant[]; acts: MailActs; children: ReactNode }) {
  const { verified, sender, partOfConversation, automatic, fault, folded, foldedText, cc, leftOut } = email;
  const now = takesPart(participants, sender);
  const others = cc.filter((address) => !takesPart(participants, address));
  const add = (address: string) =>
    acts.onAdd ? (
      <Button key={address} type="button" variant="ghost" size="sm" className="h-7 max-w-full px-2" onClick={() => acts.onAdd!(address)}>
        <UserRoundPlusIcon className="shrink-0" />
        <span className="truncate">Add {address}</span>
      </Button>
    ) : null;
  const same = (text: string) => withoutDirection(text).replace(/^(\s*(re|fwd?|tr|aw|rv)\s*:)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const body = (
    <>
      {partOfConversation || fault === 'lost' ? null : (
        <Mark>
          Sent by <bdi className="font-medium break-all">{sender ?? 'an unknown sender'}</bdi>
          {now ? ', before they took part in this conversation.' : ', who is not part of this conversation.'}
        </Mark>
      )}
      {verified || fault === 'lost' ? null : (
        <Mark>
          <strong className="font-medium">Sender not verified.</strong> Anybody may have written this under that address.
        </Mark>
      )}
      {automatic ? <p className={QUIET}>An automatic message. It changed nothing here.</p> : null}
      {email.subject && same(email.subject) !== same(subject) ? (
        <p className="break-words text-[13px]">
          <span className="text-muted-foreground">Subject:</span> <bdi className="font-medium">{withoutDirection(email.subject)}</bdi>
        </p>
      ) : null}
      {fault ? <p className={QUIET}>In Inlet’s words:</p> : null}
      {children}
      {foldedText ? (
        <details className="group text-[13px]">
          <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">Quoted text and signature</summary>
          <p dir="auto" className="mt-1.5 whitespace-pre-wrap break-words border-s-2 ps-3 leading-relaxed text-muted-foreground">
            {foldedText}
          </p>
        </details>
      ) : null}
    </>
  );
  const foot = (
    <>
      {leftOut.length > 0 ? (
        <p className="break-words text-[13px]">
          Left out:{' '}
          {[...new Set(leftOut.map(({ reason }) => reason))].map((reason) => [reason, leftOut.filter((one) => one.reason === reason)] as const).map(([reason, some], index) => (
            <span key={reason}>
              {index > 0 ? '; ' : ''}
              {some.map(({ name }, at) => (
                <span key={at}>
                  {at > 0 ? ', ' : ''}
                  <bdi className="break-all">{withoutDirection(name)}</bdi>
                </span>
              ))}
              , {reason === 'program' && some.length > 1 ? 'which are programs' : (LEFT_OUT[reason] ?? 'for a reason this page does not know')}
            </span>
          ))}
          .
        </p>
      ) : null}
      {cc.length > 0 ? (
        <p className={`break-words ${QUIET}`}>
          Copy to <span className="break-all">{list.format(cc)}</span>
          {others.length === 0 ? '.' : others.length < cc.length ? `. Who was not added receives nothing from here.` : `, who ${others.length === 1 ? 'receives' : 'receive'} nothing from here.`}
        </p>
      ) : null}
      <div className="-ms-2 flex flex-wrap gap-x-1 empty:hidden">
        {email.hasHtml ? <AsSent databaseId={databaseId} conversationId={conversationId} entryId={entry.id} sender={sender} /> : null}
        {!partOfConversation && !now && sender && !folded ? add(sender) : null}
        {folded ? null : others.filter((address) => address !== sender).slice(0, ADDS_SHOWN).map(add)}
        {email.hasOriginal && acts.isAdmin ? <Original databaseId={databaseId} conversationId={conversationId} entryId={entry.id} /> : null}
      </div>
    </>
  );
  if (!folded)
    return (
      <>
        {body}
        {foot}
      </>
    );
  return (
    <details className="group space-y-1.5">
      <summary className="cursor-pointer list-none text-[13px] [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon aria-hidden="true" className="me-1 inline size-3.5 transition-transform group-open:rotate-90" />
        Folded: {FOLDED[folded] ?? 'it was filtered'}. It changed nothing here.{' '}
        <span className="font-medium underline underline-offset-4 group-open:hidden">Show it</span>
        <span className="hidden font-medium underline underline-offset-4 group-open:inline">Hide it</span>
      </summary>
      {body}
      {foot}
    </details>
  );
}
/** Of a copy to many: any address can be typed beside the others. */
const ADDS_SHOWN = 3;

// --- As it was sent (SU-059, EM-092) ---------------------------------------------------------------------------

const LINKS_SHOWN = 50;
function AsSent(props: { databaseId: string; conversationId: string; entryId: string; sender: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground" onClick={() => setOpen(true)}>
        <CodeXmlIcon />
        Show as it was sent
      </Button>
      {/* It begins anew each time: pictures were asked for once, and of this message alone. */}
      {open ? <SentDialog {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
function SentDialog({ databaseId, conversationId, entryId, sender, onClose }: Parameters<typeof AsSent>[0] & { onClose: () => void }) {
  const [remote, setRemote] = useState(false);
  const read = useQuery({ queryKey: ['support-html', databaseId, entryId], queryFn: ({ signal }) => inboxApi.html(databaseId, conversationId, entryId, signal), staleTime: Infinity, gcTime: 0, retry: false });
  const html = read.data?.html;
  const links = html === undefined ? [] : linksOf(html, sender);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>The message as it was sent</DialogTitle>
          <DialogDescription className="break-words">
            By <bdi className="break-all" title={sender ?? undefined}>{brief(sender ?? 'an unknown sender')}</bdi>. It runs nothing here, and its links do not open from the message.
          </DialogDescription>
        </DialogHeader>
        {read.error ? (
          <Failed error={read.error} retry={read.refetch} />
        ) : html === undefined ? (
          <Skeleton className="h-72" />
        ) : (
          <>
            {!remote && loadsRemote(html) ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-rail px-3 py-2 text-[13px]">
                <p className="min-w-0 flex-1 basis-64">Its pictures are on other servers, and are not loaded. Loading them tells its sender that somebody looked.</p>
                <Button type="button" size="sm" variant="outline" onClick={() => setRemote(true)}>
                  <ImageIcon />
                  Load the pictures
                </Button>
              </div>
            ) : null}
            <div style={{ '--frame-room': window.innerWidth < 640 ? '38dvh' : '50dvh' } as React.CSSProperties}>
              <MessageFrame html={html} width={window.innerWidth < 640 ? 'phone' : 'desktop'} dark={false} remote={remote} stranger title="The message as it was sent" />
            </div>
            {links.length > 0 ? (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">Where its links lead</h3>
                <ul aria-label="Where its links lead" className="space-y-2 text-[13px]">
                  {links.slice(0, LINKS_SHOWN).map(({ words, url, host, misleads }, index) => (
                    <li key={index} className="min-w-0 break-words">
                      <p className="line-clamp-2 text-muted-foreground">
                        <bdi>{withoutDirection(words) || 'A picture, or no words'}</bdi>
                      </p>
                      {url === null ? (
                        <p>Leads nowhere</p>
                      ) : (
                        <p>
                          {host ? <strong className="me-2 break-all font-semibold">{host}</strong> : null}
                          <a href={url} target="_blank" rel="noopener noreferrer" className="line-clamp-3 break-all font-mono text-xs underline underline-offset-2">
                            {url}
                          </a>
                        </p>
                      )}
                      {misleads ? <p className="font-medium">Its words name another place.</p> : null}
                    </li>
                  ))}
                </ul>
                {links.length > LINKS_SHOWN ? <p className={QUIET}>And {pluralize(links.length - LINKS_SHOWN, 'other link')}: rest on one in the message to see where it leads.</p> : null}
              </section>
            ) : null}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** SU-140: an Admin's, for 30 days. Asked for by the page, so that a refusal is said here and not in a file that is no message. */
function Original({ databaseId, conversationId, entryId }: { databaseId: string; conversationId: string; entryId: string }) {
  const save = useAct({
    mutationFn: () => inboxApi.original(databaseId, conversationId, entryId),
    onSuccess: (file) => {
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: `${entryId}.eml` });
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    },
  });
  return (
    <>
      <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground" aria-disabled={save.isPending} title="All of the message, with what was left out here. Its files may do harm." onClick={() => save.mutate()}>
        <DownloadIcon />
        {save.isPending ? 'Reading the original' : 'Download the original'}
      </Button>
      {save.error ? (
        <div className="basis-full ps-2">
          <Problem>{errorText(save.error)}</Problem>
        </div>
      ) : null}
    </>
  );
}

// --- What became of a reply (SU-068, SU-069) ---------------------------------------------------------------------

/** What Inlet knows, and no more: that a server took it is not that somebody read it. */
function deliveryWords({ state, reason, test }: SupportDelivery, inApp: boolean): string {
  if (test && (state === 'sent' || state === 'delivered')) return 'accepted by the test connection, nobody receives it';
  const why = reason === null ? '' : `: ${REASONS[reason] ?? whyWords(reason)}`;
  switch (state) {
    case 'waiting':
      return reason === 'restored_from_backup' ? 'held since a backup was restored. It may have left before' : inApp ? 'waits to leave, unless they read it in the app first' : 'waits to leave';
    case 'sent':
      return 'left. Whether it arrived is not known yet';
    case 'delivered':
      return 'delivered to their mail server';
    case 'bounced':
      return `not received${why}`;
    case 'failed':
      return `not received${why}`;
    case 'unknown':
      return 'not known: it may have arrived';
    case 'canceled':
      return reason === 'read_in_application' ? 'not needed: they read it in the app' : `did not leave${why}`;
  }
}
const REASONS: Record<string, string> = {
  hard_bounce: 'their mail server refused the address for good',
  soft_bounce: 'their mail server refused it for now',
  no_address: 'no address was known',
  expired: 'it could not leave for a day',
  channel_closed: 'email was unlinked before it left',
  participant_removed: 'they were removed before it left',
  rate_limit_exceeded: 'the key had reached its limit',
  complaint: 'they had reported a message as spam',
  manual: 'your team suppressed the address',
  message_forgotten: 'the email log no longer has it',
};

/** Each whom a reply is for, by the application and by email. */
export const Received = memo(function Received({ databaseId, conversation, entry, movedSince, editable }: { databaseId: string; conversation: Pick<SupportConversation, 'id' | 'requester' | 'participants' | 'filteredReason'>; entry: SupportEntry; /** Since it was sent, replies to the person go elsewhere. */ movedSince: boolean; editable: boolean }) {
  const { requester, participants } = conversation;
  const inApp = requester.userIdVerified || requester.deviceId !== null;
  const read = entry.status === 'read';
  const person = participants.find(({ isRequester }) => isRequester);
  if (entry.deliveries.length === 0) return null;
  /** The person first, as everywhere, then the others as they were added. */
  const rank = ({ participantId }: SupportDelivery) => participants.findIndex((one) => one.id === participantId && !one.isRequester);
  return (
    <ul aria-label="Who received it" className="space-y-1 border-t border-primary/15 pt-1.5 text-xs">
      {inApp ? (
        <li>
          <bdi>{withoutDirection(requester.name ?? 'The person')}</bdi>, in the app: {read ? 'read' : entry.status === 'leaving' ? 'on its way' : 'there, and not read yet'}
        </li>
      ) : null}
      {entry.deliveries.toSorted((a, b) => rank(a) - rank(b)).map((delivery) => {
        // Of the person, a merge may leave a row that is not named any more.
        const added = participants.find((one) => one.id === delivery.participantId && !one.isRequester);
        const who = delivery.address ?? (added ? (added.email ?? 'Somebody who was added') : movedSince ? 'The person' : (person?.email ?? 'The person'));
        // Brought twice by a merge, they go on by their other row (SU-017).
        const live = added && (added.removedAt === null ? added : added.merged ? participants.find((one) => !one.isRequester && one.removedAt === null && one.email?.toLowerCase() === added.email?.toLowerCase()) : undefined);
        const again = editable && !conversation.filteredReason && ['bounced', 'failed', 'unknown'].includes(delivery.state) && (added ? live !== undefined : !read);
        return <Delivery key={delivery.participantId} databaseId={databaseId} conversationId={conversation.id} entryId={entry.id} delivery={delivery} who={who} words={deliveryWords(delivery, inApp && !added)} personId={live?.id ?? added?.id ?? person?.id ?? delivery.participantId} again={again} />;
      })}
    </ul>
  );
});

function Delivery({ databaseId, conversationId, entryId, delivery, who, words, personId, again }: { databaseId: string; conversationId: string; entryId: string; delivery: SupportDelivery; who: string; words: string; /** Who is written to now. */ personId: string; again: boolean }) {
  const [asking, setAsking] = useState(false);
  const line = useRef<HTMLLIElement>(null);
  const bad = ['bounced', 'failed', 'unknown'].includes(delivery.state);
  return (
    <li ref={line} tabIndex={-1} title={formatDateTime(delivery.stateAt)} className="flex flex-wrap items-center gap-x-2 outline-hidden focus-visible:outline-2">
      <span className="min-w-0 break-words">
        {bad ? <TriangleAlertIcon aria-hidden="true" className="me-1 inline size-3.5 align-[-0.15em]" /> : null}
        <bdi className="break-all" title={who}>{brief(who)}</bdi>, by email: <span className={bad ? 'font-semibold' : undefined}>{words}</span>
      </span>
      {again ? (
        <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" aria-label={`Send again to ${who}`} onClick={() => setAsking(true)}>
          <SendIcon />
          Send again
        </Button>
      ) : null}
      {asking ? <SendAgain databaseId={databaseId} conversationId={conversationId} entryId={entryId} delivery={delivery} personId={personId} onClose={() => setAsking(false)} onDone={() => line.current} /> : null}
    </li>
  );
}

/** By what it was when it was asked: what becomes of it meanwhile, the server says. */
function SendAgain({ databaseId, conversationId, entryId, delivery, personId, onClose, onDone }: { databaseId: string; conversationId: string; entryId: string; delivery: SupportDelivery; personId: string; onClose: () => void; onDone: () => HTMLElement | null }) {
  const settle = useSettle(databaseId);
  const [doubt, setDoubt] = useState(delivery.state === 'unknown');
  // Settled by the provider's news while this is open: it is then a bounce, and no doubt.
  useEffect(() => {
    if (['bounced', 'failed', 'unknown'].includes(delivery.state)) setDoubt(delivery.state === 'unknown');
  }, [delivery.state]);
  const reach = useReach(databaseId, conversationId);
  const linked = useLinkedEmail(databaseId);
  const to = reach.data?.participants.find(({ participantId }) => participantId === personId)?.email;
  const act = useAct({
    mutationFn: () => inboxApi.sendAgain(databaseId, conversationId, entryId, { participantIds: [personId], mayReceiveTwice: doubt }),
    onSuccess: () => settle(onClose, onDone),
    onError: () => void settle(),
  });
  const refused = act.error instanceof ApiError && act.error.code === 'sending_state_conflict';
  return (
    <ConfirmDialog
      open
      harmless
      onOpenChange={(open) => !open && !act.isBusy() && onClose()}
      title={doubt ? 'Send it again, though it may have arrived?' : 'Send this reply again?'}
      confirmLabel={doubt ? 'Send it, they may receive it twice' : 'Send it again'}
      pendingLabel="Sending"
      pending={act.isPending}
      blocked={refused || (reach.data !== undefined && (!to || to.suppressed !== null || reach.data.problem !== null))}
      onConfirm={() => act.mutate()}
      description={
        <>
          {doubt ? <p className="font-medium text-foreground">Nobody knows whether the first one arrived. If it did, they receive it twice.</p> : null}
          {to ? (
            <p>
              It goes to <bdi className="break-all font-medium text-foreground">{to.address}</bdi>, the address they have now.
            </p>
          ) : reach.data ? (
            <p>No address is known now, or no email database is linked. It cannot be sent.</p>
          ) : null}
          {to?.suppressed ? <p>{`Nothing is sent to that address: ${suppressionWords(to.suppressed)}. Lift the suppression, or change the address, first.`}</p> : null}
          {reach.data?.problem ? <p className="font-medium text-foreground">It cannot be sent now. {reach.data.problem.message}</p> : null}
          {reach.data?.held ? <p className="font-medium text-foreground">{HELD}</p> : null}
          {linked.data?.testConnection ? <p className="font-medium text-foreground">{ON_TEST}</p> : null}
        </>
      }
    >
      <Problem>{act.error ? errorText(act.error, UNANSWERED) : null}</Problem>
    </ConfirmDialog>
  );
}
