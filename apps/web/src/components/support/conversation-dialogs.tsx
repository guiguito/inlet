import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { ApiError } from '@/lib/api';
import { inboxApi, type SupportConversation } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Field, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { formatDateTime, toLocalInput } from '@/lib/format';
import { moveBox, settle, type Place } from './drafts';
import { isSeen, personName, quoted, useRefreshInbox } from './parts';
import type { Snooze } from './snooze-menu';

/** What takes more than a press: each says what it does, to whom, and what cannot be undone (SU-017, SU-018, SU-063, SU-064). */
export type Asking = 'subject' | 'snooze' | 'merge' | 'spam' | 'block' | 'delete';

/** What a block of this person takes: the proven user ID, else the device. Null when neither is known. */
export const blockOf = ({ userId, userIdVerified, deviceId }: SupportConversation['requester']) =>
  userId !== null && userIdVerified ? { kind: 'user' as const, value: userId } : deviceId !== null ? { kind: 'device' as const, value: deviceId } : null;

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
            <DialogDescription>{personName(conversation.requester)} sees it in the app.</DialogDescription>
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

function MergeDialog({ databaseId, conversation, userId, onClose, onMerged }: Props & { userId: string; onMerged: (into: string) => void }) {
  const [typed, setTyped] = useState('');
  const refresh = useRefreshInbox(databaseId);
  const queryClient = useQueryClient();
  const number = /^#?\s*(\d{1,9})$/.exec(typed.trim())?.[1];
  const into = useQuery({ queryKey: ['support-merge-into', databaseId, number], queryFn: () => inboxApi.read(databaseId, number!), enabled: number !== undefined, placeholderData: undefined });
  const target = into.data;
  const itself = target?.id === conversation.id;
  const merge = useAct({
    mutationFn: async () => {
      const [here, there] = [conversation.id, target!.id].map((conversationId) => ({ userId, databaseId, conversationId })) as [Place, Place];
      await settle(here);
      await inboxApi.merge(databaseId, conversation.id, target!.id);
      // What was being written in either of them stays, in the one that stays.
      moveBox(here, there, target!.draft);
    },
    onSuccess: async () => {
      toast.success(`Conversation ${conversation.number} is now part of ${target!.number}.`);
      queryClient.removeQueries({ queryKey: ['support-conversation', databaseId, conversation.id] });
      onMerged(target!.id);
      await refresh();
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Merge conversation ${conversation.number} into another`}
      confirmLabel={target && !itself ? `Merge into ${target.number}` : 'Merge'}
      pendingLabel="Merging"
      pending={merge.isPending}
      blocked={!target || itself}
      onConfirm={() => merge.mutate()}
      description={
        <>
          <p>Its messages, replies, notes and tags move into the other conversation, by time. The other one keeps its subject, its assignee and its priority, and this number leads to it from then on.</p>
          <p className="font-medium text-foreground">A merge cannot be undone.</p>
          <p>Both must be of the same person, by the same verified user ID or the same device. Any other would show one person what another wrote, and is refused.</p>
        </>
      }
    >
      <Field label="Number of the conversation that stays">{(id) => <Input id={id} inputMode="numeric" autoComplete="off" className="max-w-40" value={typed} onChange={(event) => (setTyped(event.target.value), merge.reset())} />}</Field>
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
      <Problem>{merge.error ? errorText(merge.error) : null}</Problem>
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
          <p>The conversation leaves the inbox for Filtered. You can bring it back for 30 days. Then it is deleted, with its images, and that cannot be undone.</p>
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
  const name = personName(conversation.requester);
  const block = useAct({
    mutationFn: () => inboxApi.block(databaseId, { ...target, note: note.trim() || null }),
    onSuccess: async () => {
      toast.success(`${name} is blocked.`);
      onClose();
      await queryClient.invalidateQueries({ queryKey: ['support-blocks', databaseId] });
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Block ${name}?`}
      confirmLabel="Block"
      pendingLabel="Blocking"
      pending={block.isPending}
      onConfirm={() => block.mutate()}
      description={
        <>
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
          <p>This conversation stays where it is. You can lift the block here, or in Settings, Blocked.</p>
        </>
      }
    >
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
          <p>This deletes its messages, replies, notes and images for your team, and {personName(conversation.requester)} can no longer read it in the app.</p>
          <p className="font-medium text-foreground">It cannot be undone.</p>
        </>
      }
    >
      <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
    </ConfirmDialog>
  );
}
