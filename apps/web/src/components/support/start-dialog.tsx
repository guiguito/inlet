import { useId } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { Field } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { dropOpening, sendOpening, stopOpening, toOf, useOpening, writeOpening, type Opening } from './openings';
import { channelApi } from '@/lib/support-channel';
import { HELD, ON_TEST, useLinkedEmail } from './participants';

/** SU-073: the team writes first, to one person it knows by their user ID or their address. Closed, it keeps what was written and what is being sent. */
export function StartDialog({ databaseId, userId, onClose }: { databaseId: string; userId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const whose = { userId, databaseId };
  const { all, sending, silent, problem } = useOpening(whose);
  const draft = all[0]!;
  const set = (name: keyof Opening) => (event: { target: { value: string } }) => writeOpening(whose, { [name]: event.target.value });
  const linked = useLinkedEmail(databaseId);
  const stops = linked.data?.problems.find(({ code }) => code === 'connection_not_ready' || code === 'domain_not_verified');
  const hold = useQuery({ queryKey: ['support-hold', databaseId], queryFn: () => channelApi.hold(databaseId), refetchInterval: 20_000 });
  const ids = useId();
  const byEmail = draft.to === 'email';
  const empty = [draft.userId, draft.email, draft.subject, draft.markdown].every((value) => value.trim() === '');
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
            <DialogDescription>{byEmail ? 'One message to one person, by email. They answer by email, and the answer comes here.' : 'One message to one person, who finds it in your app the next time they open it signed in.'} To write to many, use an email database.</DialogDescription>
          </DialogHeader>
          <fieldset className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm" disabled={sending}>
            <legend className="sr-only">How they receive it</legend>
            {(
              [
                ['user', 'In your app'],
                ['email', 'By email'],
              ] as const
            ).map(([value, words]) => (
              <label key={value} htmlFor={`${ids}-${value}`} className="flex items-center gap-2 has-disabled:text-muted-foreground">
                <input id={`${ids}-${value}`} type="radio" name={ids} className="accent-foreground" checked={draft.to === value} disabled={value === 'email' && linked.data === null && !byEmail} onChange={() => writeOpening(whose, { to: value })} />
                {words}
              </label>
            ))}
            {linked.data === null ? <p className="basis-full text-[13px] text-muted-foreground">By email, once an email database is linked in Channels.</p> : null}
            {byEmail && stops ? <p className="basis-full text-[13px] font-medium">No email can be sent now. {stops.message}</p> : null}
            {byEmail && linked.data && (hold.data?.held || hold.data?.emailDatabaseHeld) ? <p className="basis-full text-[13px] font-medium">{HELD}</p> : null}
            {byEmail && linked.data?.testConnection ? <p className="basis-full text-[13px]">{ON_TEST}</p> : null}
          </fieldset>
          {byEmail ? (
          <Field label="Address" hint="Make sure that it is theirs: whoever reads that mailbox reads this.">
            {(id, hint) => <Input id={id} type="text" inputMode="email" value={draft.email} required readOnly={sending} maxLength={320} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={hint} onChange={set('email')} />}
          </Field>
          ) : (
          <Field label="User ID" hint="The one your backend gives Inlet when they sign in. Inlet cannot tell whether it exists.">
            {(id, hint) => <Input id={id} value={draft.userId} required readOnly={sending} maxLength={200} autoComplete="off" spellCheck={false} className="font-mono text-[13px]" aria-describedby={hint} onChange={set('userId')} />}
          </Field>
          )}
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
            <Button type="submit" disabled={sending || (byEmail && stops !== undefined) || [toOf(draft), draft.subject, draft.markdown].some((value) => value.trim() === '')}>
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
