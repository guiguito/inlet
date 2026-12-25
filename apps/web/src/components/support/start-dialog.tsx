import { useState } from 'react';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { inboxApi } from '@/lib/support-inbox';
import { Field, errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

export type Opening = { userId: string; subject: string; markdown: string };

/** SU-073: the team writes first, to one person it knows by their user ID. */
export function StartDialog({ databaseId, begun, onClose, onStarted }: { databaseId: string; begun: Opening; onClose: () => void; onStarted: (conversationId: string) => void }) {
  const [draft, setDraft] = useState(begun);
  const set = (name: keyof Opening) => (event: { target: { value: string } }) => setDraft({ ...draft, [name]: event.target.value });
  const start = useAct({ mutationFn: () => inboxApi.start(databaseId, { userId: draft.userId.trim(), subject: draft.subject.trim(), markdown: draft.markdown }), onSuccess: ({ conversationId }) => onStarted(conversationId) });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            start.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Write to somebody</DialogTitle>
            <DialogDescription>One message to one person, who finds it in your app the next time they open it signed in. To write to many, use an email database.</DialogDescription>
          </DialogHeader>
          <Field label="User ID" hint="The one your backend gives Inlet when they sign in. Inlet cannot tell whether it exists.">
            {(id, hint) => <Input id={id} value={draft.userId} required maxLength={200} autoComplete="off" spellCheck={false} className="font-mono text-[13px]" aria-describedby={hint} onChange={set('userId')} />}
          </Field>
          <Field label="Subject">{(id) => <Input id={id} dir="auto" value={draft.subject} required maxLength={SUPPORT_LIMITS.subjectMax} onChange={set('subject')} />}</Field>
          <Field label="Message">{(id) => <Textarea id={id} dir="auto" rows={6} value={draft.markdown} required maxLength={SUPPORT_LIMITS.replyMax} onChange={set('markdown')} />}</Field>
          <Problem>{start.error ? errorText(start.error) : null}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={start.isPending || Object.values(draft).some((value) => value.trim() === '')}>
              Send
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
