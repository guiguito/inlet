import { useQueryClient } from '@tanstack/react-query';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { Field } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { dropOpening, sendOpening, stopOpening, useOpening, writeOpening, type Opening } from './openings';

/** SU-073: the team writes first, to one person it knows by their user ID. Closed, it keeps what was written and what is being sent. */
export function StartDialog({ databaseId, userId, onClose }: { databaseId: string; userId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const whose = { userId, databaseId };
  const { all, sending, silent, problem } = useOpening(whose);
  const draft = all[0]!;
  const set = (name: keyof Opening) => (event: { target: { value: string } }) => writeOpening(whose, { [name]: event.target.value });
  const empty = [draft.userId, draft.subject, draft.markdown].every((value) => value.trim() === '');
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void sendOpening(queryClient, whose);
          }}
        >
          <DialogHeader>
            <DialogTitle>Write to somebody</DialogTitle>
            <DialogDescription>One message to one person, who finds it in your app the next time they open it signed in. To write to many, use an email database.</DialogDescription>
          </DialogHeader>
          <Field label="User ID" hint="The one your backend gives Inlet when they sign in. Inlet cannot tell whether it exists.">
            {(id, hint) => <Input id={id} value={draft.userId} required readOnly={sending} maxLength={200} autoComplete="off" spellCheck={false} className="font-mono text-[13px]" aria-describedby={hint} onChange={set('userId')} />}
          </Field>
          <Field label="Subject">{(id) => <Input id={id} dir="auto" value={draft.subject} required readOnly={sending} maxLength={SUPPORT_LIMITS.subjectMax} onChange={set('subject')} />}</Field>
          <Field label="Message">{(id) => <Textarea id={id} dir="auto" rows={6} value={draft.markdown} required readOnly={sending} maxLength={SUPPORT_LIMITS.replyMax} onChange={set('markdown')} />}</Field>
          <Problem>{problem}</Problem>
          {silent ? <Unanswered what="message" onStop={() => stopOpening(whose)} /> : null}
          <DialogFooter>
            {!empty && !sending ? (
              <Button type="button" variant="ghost" className="sm:me-auto" onClick={() => dropOpening(whose)}>
                Clear it
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
            <Button type="submit" disabled={sending || [draft.userId, draft.subject, draft.markdown].some((value) => value.trim() === '')}>
              {sending ? 'Sending' : 'Send'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** No answer came. It is never called "not sent": nobody knows, and the key it is asked with again keeps it to once. */
export function Unanswered({ what, onStop }: { what: string; onStop: () => void }) {
  return (
    <p role="alert" className="text-[13px]">
      <strong className="font-medium">Inlet did not answer, and your {what} may have left.</strong> It is asked again until it says, and the {what} leaves once at most.{' '}
      <button type="button" className="font-medium underline underline-offset-4" onClick={onStop}>
        Stop asking
      </button>
    </p>
  );
}
