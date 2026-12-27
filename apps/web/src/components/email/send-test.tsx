import { useState } from 'react';
import { Link } from 'react-router';
import type { Content, MessageKind } from '@inlet/shared/email';
import { messagesApi, type TestAsk, type ValueGiven } from '@/lib/email-messages';
import { pluralize } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { calledLanguage } from './message-words';
import { ActProblem } from './delivery-parts';
import type { Reader } from './preview';
import { Field, useAct, usePeople, usePlace, useRefresh } from './parts';

const MOST = 5;

/** EM-442: what is on screen, to one's own mailbox first. Nothing has to be published, nor even saved. */
type Ask = Pick<TestAsk, 'to' | 'language' | 'contactId'>;
/** `via`: another way to the same answer, for a message whose sender and links are its own. */
export function SendTestDialog({ content, kind, language, reader, values, via, onClose }: { content: Content; kind: MessageKind; language: string; reader: Reader; values: Record<string, ValueGiven>; via?: (ask: Ask) => ReturnType<typeof messagesApi.test>; onClose: () => void }) {
  const { database, members, userId } = usePeople();
  const { to } = usePlace();
  const refresh = useRefresh();
  const [typed, setTyped] = useState(() => members.find((member) => member.userId === userId)?.email ?? '');
  const addresses = [...new Set(typed.split(/[\s,;]+/).filter(Boolean))];
  const send = useAct({
    mutationFn: () => {
      const ask: Ask = { to: addresses, language, ...(reader.kind === 'contact' ? { contactId: reader.id } : {}) };
      return via ? via(ask) : messagesApi.test(database.id, { ...ask, content, kind, values });
    },
    onSuccess: () => void refresh(),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send a test</DialogTitle>
          <DialogDescription>
            The {calledLanguage(language)} message as it is on this page, with [Test] before its subject, filled in for {reader.kind === 'sample' ? 'a sample contact' : reader.address}. Its links work and change nothing, and no report counts it.
          </DialogDescription>
        </DialogHeader>
        {send.data ? (
          <div className="space-y-3 text-sm" role="status">
            {send.data.messages.map((message) => (
              <p key={message.id} className="break-words">
                {message.state === 'skipped' ? `Not sent to ${message.to}: the address is suppressed. ` : `On its way to ${message.to}. `}
                <Link className="font-medium underline underline-offset-4" to={to({ tab: 'messages', panel: 'log', open: message.id, on: null })}>
                  Follow it in the log
                </Link>
              </p>
            ))}
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              send.mutate();
            }}
          >
            <Field label="To" hint={addresses.length > MOST ? `A test goes to ${MOST} addresses at most.` : `Up to ${MOST} addresses, separated by commas. 50 tests a day.`}>
              {(id, hint) => <Input id={id} autoComplete="off" aria-describedby={hint} aria-invalid={addresses.length > MOST} value={typed} onChange={(event) => setTyped(event.target.value)} />}
            </Field>
            <ActProblem error={send.error} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={send.isPending || addresses.length === 0 || addresses.length > MOST}>
                {addresses.length > 1 ? `Send ${pluralize(Math.min(addresses.length, MOST), 'test')}` : 'Send the test'}
              </Button>
            </DialogFooter>
          </form>
        )}
        {send.data ? (
          <DialogFooter>
            <Button variant="outline" onClick={() => send.reset()}>
              Send another
            </Button>
            <Button onClick={onClose}>Close</Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
