import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { ApiError, type SupportBlock } from '@/lib/api';
import { inboxApi, type SupportConversation } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Field, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { formatDateTime, toLocalInput } from '@/lib/format';
import { moveBox, settle, type Place } from './drafts';
import { UNANSWERED, useLinkedEmail, useSettle } from './participants';
import { isSeen, personName, quoted, useRefreshInbox } from './parts';
import type { Snooze } from './snooze-menu';

/** What takes more than a press: each says what it does, to whom, and what cannot be undone (SU-017, SU-018, SU-063, SU-064). */
export type Asking = 'subject' | 'snooze' | 'merge' | 'spam' | 'block' | 'attach' | 'delete';

/** What a block of this person takes: the proven user ID, else the device, else the address they write from. Null when none is known. */
export const blockOf = ({ userId, userIdVerified, deviceId, email }: SupportConversation['requester']) =>
  userId !== null && userIdVerified ? { kind: 'user' as const, value: userId } : deviceId !== null ? { kind: 'device' as const, value: deviceId } : email !== null ? { kind: 'address' as const, value: email.toLowerCase() } : null;
const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1);
/** The block they are under: of an address, that of its domain too (SU-064). */
export const blockIn = (blocks: SupportBlock[] | undefined, requester: SupportConversation['requester']): SupportBlock | undefined => {
  const target = blockOf(requester);
  const of = (kind: SupportBlock['kind'], wanted: string) => blocks?.find((one) => one.kind === kind && one.value === wanted);
  return target ? (of(target.kind, target.value) ?? (target.kind === 'address' ? of('domain', domainOf(target.value)) : undefined)) : undefined;
};
/** The application shows them the conversation, and not a mailbox alone. */
const hasApp = ({ userIdVerified, deviceId }: SupportConversation['requester']) => userIdVerified || deviceId !== null;
/** SU-017, SU-032: what is refused until whoever asks has read it, in Inlet's words and without those for a program. */
const warningIn = (error: unknown): string | null => (error instanceof ApiError && error.code === 'confirmation_mismatch' ? error.message.replace(/ If that is right, repeat the request.*$/, '') : null);
const Warning = ({ children }: { children: string }) => (
  <p role="note" className="break-words rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
    {children}
  </p>
);

type Props = { databaseId: string; conversation: SupportConversation; onClose: () => void };

export function ConversationDialog({ asking, userId, onGone, onMerged, onSnooze, ...props }: Props & { asking: Asking; userId: string; onGone: () => void; onMerged: (into: string) => void; onSnooze: (snooze: Snooze) => void }) {
  switch (asking) {
    case 'subject':
      return <SubjectDialog {...props} />;
    case 'snooze':
      return <SnoozeDialog onSnooze={onSnooze} onClose={props.onClose} />;
    case 'merge':
      return <MergeDialog {...props} userId={userId} onMerged={onMerged} />;
    case 'spam':
      return <SpamDialog {...props} />;
    case 'block':
      return <BlockDialog {...props} />;
    case 'attach':
      return <AttachDialog {...props} />;
    case 'delete':
      return <DeleteDialog {...props} onGone={onGone} />;
  }
}

function SubjectDialog({ databaseId, conversation, onClose }: Props) {
  const [subject, setSubject] = useState(conversation.subject);
  const refresh = useRefreshInbox(databaseId);
  const save = useAct({ mutationFn: () => inboxApi.change(databaseId, conversation.id, { subject: subject.trim() }), onSuccess: () => (onClose(), refresh()) });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Change the subject</DialogTitle>
            <DialogDescription>{hasApp(conversation.requester) ? `${personName(conversation.requester)} sees it in the app.` : 'It may be the subject of the next emails of this conversation.'}</DialogDescription>
          </DialogHeader>
          <Field label="Subject">{(id) => <Input id={id} dir="auto" value={subject} required maxLength={SUPPORT_LIMITS.subjectMax} onChange={(event) => setSubject(event.target.value)} />}</Field>
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || subject.trim() === '' || subject.trim() === conversation.subject}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SnoozeDialog({ onSnooze, onClose }: { onSnooze: (snooze: Snooze) => void; onClose: () => void }) {
  const [until, setUntil] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            const time = new Date(until);
            if (!(time.getTime() > Date.now())) return setProblem('Choose a time to come.');
            onSnooze({ until: time.toISOString() });
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>Snooze until</DialogTitle>
            <DialogDescription>It leaves the views of the team until then. If the person writes, it comes back at once.</DialogDescription>
          </DialogHeader>
          <Field label="Date and time" hint="In your own time zone.">
            {(id, hint) => <Input id={id} type="datetime-local" required min={toLocalInput(new Date(Date.now() + 60_000)).slice(0, 16)} aria-describedby={hint} value={until} onChange={(event) => (setUntil(event.target.value), setProblem(null))} />}
          </Field>
          <Problem>{problem}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={until === ''}>
              Snooze
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MergeDialog({ databaseId, conversation, userId, into: offered, onClose, onMerged }: Props & { userId: string; /** The number of one to merge into, which may be changed. */ into?: number; onMerged: (into: string) => void }) {
  const [typed, setTyped] = useState(offered === undefined ? '' : String(offered));
  const refresh = useRefreshInbox(databaseId);
  const queryClient = useQueryClient();
  const number = /^#?\s*(\d{1,9})$/.exec(typed.trim())?.[1];
  const into = useQuery({ queryKey: ['support-merge-into', databaseId, number], queryFn: () => inboxApi.read(databaseId, number!), enabled: number !== undefined, placeholderData: undefined });
  const target = into.data;
  const itself = target?.id === conversation.id;
  const [warning, setWarning] = useState<string | null>(null);
  const merge = useAct({
    mutationFn: async () => {
      const [here, there] = [conversation.id, target!.id].map((conversationId) => ({ userId, databaseId, conversationId })) as [Place, Place];
      await settle(here);
      await inboxApi.merge(databaseId, conversation.id, target!.id, warning !== null);
      // What was being written in either of them stays, in the one that stays.
      moveBox(here, there, target!.draft);
    },
    onSuccess: async () => {
      toast.success(`Conversation ${conversation.number} is now part of ${target!.number}.`);
      queryClient.removeQueries({ queryKey: ['support-conversation', databaseId, conversation.id] });
      onMerged(target!.id);
      await refresh();
    },
    onError: (error) => setWarning(warningIn(error) ?? warning),
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !merge.isBusy() && onClose()}
      title={`Merge conversation ${conversation.number} into another`}
      confirmLabel={warning ? 'Merge, they may read all of it' : target && !itself ? `Merge into ${target.number}` : 'Merge'}
      pendingLabel="Merging"
      pending={merge.isPending}
      blocked={!target || itself}
      onConfirm={() => merge.mutate()}
      description={
        <>
          <p>Its messages, replies, notes and tags move into the other conversation, by time. The other one keeps its subject, its assignee and its priority, and this number leads to it from then on.</p>
          <p className="font-medium text-foreground">A merge cannot be undone.</p>
          <p>Both must be of the same person, by the same verified user ID, the same device, or an address that is verified on both. Any other would show one person what another wrote, and is refused.</p>
        </>
      }
    >
      <Field label="Number of the conversation that stays">{(id) => <Input id={id} inputMode="numeric" autoComplete="off" className="max-w-40" value={typed} onChange={(event) => (setTyped(event.target.value), setWarning(null), merge.reset())} />}</Field>
      <div role="status" className="min-h-10 text-[13px]">
        {itself ? (
          'That is this conversation.'
        ) : target ? (
          <p className="break-words rounded-md border bg-card px-3 py-2">
            <span className="font-medium" dir="auto">
              {isSeen(target.subject) ? quoted(target.subject) : 'No subject'}
            </span>
            <span className="block text-muted-foreground">
              {personName(target.requester)}, {formatDateTime(target.createdAt)}
            </span>
          </p>
        ) : into.error ? (
          into.error instanceof ApiError && into.error.code === 'conversation_not_found' ? (
            `There is no conversation ${number}.`
          ) : (
            errorText(into.error, 'Inlet did not answer. Change the number, or try again.')
          )
        ) : null}
      </div>
      {warning ? <Warning>{warning}</Warning> : null}
      <Problem>{merge.error && !warningIn(merge.error) ? errorText(merge.error) : null}</Problem>
    </ConfirmDialog>
  );
}

function SpamDialog({ databaseId, conversation, onClose }: Props) {
  const refresh = useRefreshInbox(databaseId);
  const mark = useAct({
    mutationFn: () => inboxApi.spam(databaseId, conversation.id),
    onSuccess: () => (onClose(), refresh()),
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Mark as spam?"
      confirmLabel="Mark as spam"
      pendingLabel="Marking"
      pending={mark.isPending}
      onConfirm={() => mark.mutate()}
      description={
        <>
          <p>The conversation leaves the inbox for Filtered. You can bring it back for 30 days. Then it is deleted, with its images and files, and that cannot be undone.</p>
          <p>{personName(conversation.requester)} is not told, and can still write. To stop that, block them.</p>
        </>
      }
    >
      <Problem>{mark.error ? errorText(mark.error) : null}</Problem>
    </ConfirmDialog>
  );
}

function BlockDialog({ databaseId, conversation, onClose }: Props) {
  const [note, setNote] = useState('');
  const queryClient = useQueryClient();
  const target = blockOf(conversation.requester)!;
  const [wide, setWide] = useState(false);
  const ids = useId();
  const domain = target.kind === 'address' ? domainOf(target.value) : null;
  const name = personName(conversation.requester);
  const { email, emailCertainty } = conversation.requester;
  const isLinked = useLinkedEmail(databaseId).data != null;
  const block = useAct({
    mutationFn: () => inboxApi.block(databaseId, { ...(wide && domain ? { kind: 'domain' as const, value: domain } : target), note: note.trim() || null }),
    onSuccess: async () => {
      toast.success(wide && domain ? `Mail from ${domain} is blocked.` : `${name} is blocked.`);
      onClose();
      await queryClient.invalidateQueries({ queryKey: ['support-blocks', databaseId] });
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !block.isBusy() && onClose()}
      title={`Block ${name}?`}
      confirmLabel="Block"
      pendingLabel="Blocking"
      pending={block.isPending}
      onConfirm={() => block.mutate()}
      description={
        <>
          {domain && emailCertainty === 'claimed' ? (
            <p className="font-medium text-foreground">Nothing proves that whoever wrote this has that address. A block would silence the person who does have it, who may be somebody else. If this message is unwanted, Mark as spam is enough.</p>
          ) : null}
          {domain ? (
            <p>What they send by email goes to Filtered, and is folded where it answers a conversation that is there. They are not told.</p>
          ) : (
          <p>
            {target.kind === 'user' ? (
              <>
                Whoever signs in as <span className="break-all font-mono text-foreground">{target.value}</span> can no longer write to you from your app, on any device.
              </>
            ) : (
              'Nothing more can be written to you from this device. The person is not signed in, so from another device, or once the app is installed again, they can write.'
            )}{' '}
            They are told so when they try, and still read what they have.
          </p>
          )}
          {!domain && email !== null && isLinked ? (
            <p>
              Only that is blocked, and not their mailbox: <bdi className="break-all text-foreground">{email}</bdi> can still begin conversations by email. Block the address as well in{' '}
              <Link className="font-medium text-foreground underline underline-offset-4" to="?tab=settings&panel=blocked" onClick={() => !block.isBusy() && onClose()}>
                Settings, Blocked
              </Link>
              .
            </p>
          ) : null}
          <p>This conversation stays where it is. You can lift the block here, or in Settings, Blocked.</p>
        </>
      }
    >
      {domain ? (
        <fieldset className="space-y-2 text-sm">
          <legend className="sr-only">Whom to block</legend>
          {([
            [false, target.value, 'This address alone'],
            [true, `Everybody at ${domain}`, 'Also those who write from it for the first time'],
          ] as const).map(([value, words, hint]) => (
            <label key={words} htmlFor={`${ids}-${value}`} className="flex items-start gap-2">
              <input id={`${ids}-${value}`} type="radio" name={ids} className="mt-1 accent-foreground" checked={wide === value} onChange={() => (setWide(value), block.reset())} aria-describedby={`${ids}-${value}-hint`} />
              <span className="min-w-0">
                <bdi className="break-all">{words}</bdi>
                <span id={`${ids}-${value}-hint`} aria-hidden="true" className="block text-xs text-muted-foreground">
                  {hint}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <Field label="Why, for your team">{(id) => <Input id={id} value={note} maxLength={500} placeholder="Optional" onChange={(event) => setNote(event.target.value)} />}</Field>
      <Problem>{block.error ? errorText(block.error) : null}</Problem>
    </ConfirmDialog>
  );
}

function DeleteDialog({ databaseId, conversation, onClose, onGone }: Props & { onGone: () => void }) {
  const refresh = useRefreshInbox(databaseId);
  const remove = useAct({
    mutationFn: () => inboxApi.remove(databaseId, conversation.id, String(conversation.number)),
    onSuccess: () => {
      toast.success(`Conversation ${conversation.number} is deleted.`);
      onGone();
      return refresh();
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Delete conversation ${conversation.number}?`}
      confirmText={String(conversation.number)}
      pending={remove.isPending}
      onConfirm={() => remove.mutate()}
      description={
        <>
          <p>This deletes its messages, replies, notes and files for your team{hasApp(conversation.requester) ? <>, and {personName(conversation.requester)} can no longer read it in the app</> : null}. {conversation.entries.some(({ deliveries, email }) => email !== null || deliveries.length > 0) ? 'What was sent by email stays in the mailboxes it went to.' : null}</p>
          <p className="font-medium text-foreground">It cannot be undone.</p>
        </>
      }
    >
      <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
    </ConfirmDialog>
  );
}

/** SU-032: said before the ID is given, and again in Inlet's words once it is known what they will see. */
function AttachDialog({ databaseId, conversation, onClose }: Props) {
  const [typed, setTyped] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  const settled = useSettle(databaseId);
  const attach = useAct({
    mutationFn: () => inboxApi.attach(databaseId, conversation.id, typed.trim(), warning !== null),
    onSuccess: () => settled(onClose),
    onError: (error) => {
      setWarning(warningIn(error) ?? warning);
      void settled();
    },
  });
  return (
    <ConfirmDialog
      open
      harmless
      onOpenChange={(open) => !open && !attach.isBusy() && onClose()}
      title="Attach the conversation to a user ID"
      confirmLabel={warning ? 'Attach it, they may read all of it' : 'Go on'}
      pendingLabel={warning ? 'Attaching' : 'Looking it up'}
      pending={attach.isPending}
      blocked={typed.trim() === ''}
      onConfirm={() => attach.mutate()}
      description={
        <>
          <p>Whoever signs in as this user will read this conversation in your app, all of it, and answer there. Make sure that it is theirs: an address in an account may never have been proven.</p>
          <p className="font-medium text-foreground">It cannot be undone.</p>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          // The warning is agreed to by its button, and not by a key that was pressed twice.
          if (typed.trim() !== '' && warning === null) attach.mutate();
        }}
      >
        <Field label="User ID" hint="One that your backend has given Inlet, by a user token or in a request.">
          {(id, hint) => <Input id={id} className="font-mono text-[13px]" value={typed} maxLength={200} autoComplete="off" spellCheck={false} aria-describedby={hint} readOnly={attach.isPending} onChange={(event) => (setTyped(event.target.value), setWarning(null), attach.reset())} />}
        </Field>
      </form>
      {warning ? <Warning>{warning}</Warning> : null}
      <Problem>{attach.error && !warningIn(attach.error) ? errorText(attach.error, UNANSWERED) : null}</Problem>
    </ConfirmDialog>
  );
}
