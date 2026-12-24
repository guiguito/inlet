import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';
import { emailApi, type BulkAction, type BulkAnswer, type BulkTarget } from '@/lib/email';
import { pluralize } from '@/lib/format';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConsentField, ContactLink, errorText, Failed, Field, peopleKey, tagsDraft, TagsField, tagsOf, useLists, usePeople, useRefresh } from './parts';

export type BulkKind = BulkAction['do'];

type Words = { label: string; /** Which of the two ways off a list this is, in the menu. */ hint?: string; explains: string; does: (contacts: string) => string; doing: string; changed: string; unchanged: string };
export const BULK_ACTIONS: Record<BulkKind, Words> = {
  add_tags: { label: 'Add tags', explains: 'Each keeps the tags they have.', does: (n) => `Add to ${n}`, doing: 'Adding tags', changed: 'tagged', unchanged: 'had them already' },
  remove_tags: { label: 'Remove tags', explains: 'The other tags stay.', does: (n) => `Remove from ${n}`, doing: 'Removing tags', changed: 'changed', unchanged: 'did not have them' },
  subscribe: {
    label: 'Subscribe to a list',
    explains: 'They are subscribed at once and nobody is asked to confirm, so say where they agreed. Whoever left the list, or is suppressed, stays as they are.',
    does: (n) => `Subscribe ${n}`,
    doing: 'Subscribing',
    changed: 'subscribed',
    unchanged: 'were on it already',
  },
  take_off: { label: 'Take off a list', hint: 'A correction of yours. You can put them back.', explains: 'A correction of yours, for people who should not have been on it. You can put them back.', does: (n) => `Take ${n} off`, doing: 'Taking off the list', changed: 'taken off', unchanged: 'were not on it' },
  unsubscribe: {
    label: 'Record that they left a list',
    hint: 'They asked you to stop. Only they can come back.',
    explains: 'For people who asked you to stop. Only they can come back: nobody in your team, no import and no key can subscribe them again.',
    does: (n) => `Unsubscribe ${n}`,
    doing: 'Recording that they left',
    changed: 'unsubscribed',
    unchanged: 'had left already',
  },
  delete: {
    label: 'Delete',
    explains:
      'Their fields, lists, tags and consent records go, and so does the content of their messages. Messages not sent yet are skipped. The messages already sent still count in reports, without an address. What each one left, and every suppression, is remembered. There is no way back.',
    does: (n) => `Delete ${n}`,
    doing: 'Deleting',
    changed: 'deleted',
    unchanged: 'were gone already',
  },
};

const done = (answer: BulkAnswer) => answer.changed + answer.unchanged + answer.refused;

/**
 * EM-022: what to do, the exact number on the button, then the batches one after the other. A batch that fails
 * leaves its cursor, so that going on neither skips nor repeats anybody; the run stops with this dialog.
 */
/** `onDone`: some of them are changed, so what was selected has been dealt with, even if this is left half-way. */
export function BulkDialog({ kind, target: chosen, onDone, onClose }: { kind: BulkKind; target: BulkTarget; onDone: () => void; onClose: (changed: boolean) => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const lists = useLists();
  const words = BULK_ACTIONS[kind];
  // Whom it was opened for: a filter that moves behind this dialog, by the back button, does not change that.
  const [target] = useState(chosen);
  const [draft, setDraft] = useState(tagsDraft);
  const tags = tagsOf(draft);
  const [list, setList] = useState('');
  const [consent, setConsent] = useState('');
  const [answer, setAnswer] = useState<BulkAnswer | null>(null);
  const [refusals, setRefusals] = useState<BulkAnswer['refusals']>([]);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false);
  const stopping = useRef(false);
  // Without its page nobody would see it go on, nor could stop it.
  useEffect(() => {
    stopping.current = false;
    return () => {
      stopping.current = true;
    };
  }, []);

  const action: BulkAction | null =
    kind === 'add_tags' || kind === 'remove_tags'
      ? tags.length > 0 ? { do: kind, tags } : null
      : kind === 'delete'
        ? { do: kind }
        : list === '' ? null : kind === 'subscribe' ? { do: kind, list, consent: consent.trim() || '…' } : { do: kind, list };
  const ready = action !== null && (kind !== 'subscribe' || consent.trim() !== '');
  // Asked once the action can be read, and again when the number is refused. The number does not depend on the tags or the words.
  const count = useQuery({
    queryKey: peopleKey(database.id, 'bulk-count', target, kind, list),
    queryFn: () => emailApi.bulk(database.id, { ...target, action: action! }),
    enabled: action !== null && answer === null,
    staleTime: 0,
  });
  const contacts = count.data?.contacts;
  /** Nobody in the team can take it back. */
  const final = kind === 'delete' || kind === 'unsubscribe';

  const run = async (from: BulkAnswer | null) => {
    if (busy.current) return;
    busy.current = true;
    setRunning(true);
    setProblem(null);
    stopping.current = false;
    let last = from;
    try {
      do {
        last = await emailApi.bulk(database.id, { ...target, action: action!, confirmContactCount: last?.contacts ?? contacts!, ...(last?.nextCursor ? { cursor: last.nextCursor } : {}) });
        setAnswer(last);
        onDone();
        const { refusals: more } = last;
        setRefusals((known) => [...known, ...more].slice(0, 100));
      } while (last.nextCursor && !stopping.current);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'recipient_count_mismatch') {
        setProblem('The number has changed since you read it, and nothing was changed. Check the new one, then confirm.');
        void count.refetch();
      } else if (last && error instanceof ApiError && error.code === 'validation_failed') {
        // A cursor holds for one meaning of the request: going on could reach other people.
        setProblem('The segment or the list has changed, so this stopped. What was done stays. Close, look at the list again, and start over for the rest.');
        setAnswer({ ...last, nextCursor: null });
      } else if (!last && !(error instanceof ApiError)) {
        // Asked again with no cursor to go on from: the first batch may have been done, and its answer lost.
        setProblem('No answer came, so some of them may be done already. Check your connection and the number, then press again: nobody is changed twice.');
        void count.refetch();
      } else setProblem(errorText(error));
    } finally {
      busy.current = false;
      setRunning(false);
      if (last) void refresh();
    }
  };
  const close = () => !running && onClose(answer !== null);
  const partial = answer !== null && !running && done(answer) < answer.contacts;

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent onInteractOutside={(event) => running && event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{words.label}</DialogTitle>
          <DialogDescription>{words.explains}</DialogDescription>
        </DialogHeader>

        {answer === null ? (
          <form
            id="bulk-form"
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (ready && contacts) void run(null);
            }}
          >
            <fieldset disabled={running} className="min-w-0 space-y-4">
              {kind === 'add_tags' || kind === 'remove_tags' ? <TagsField label="Tags" draft={draft} onChange={setDraft} /> : null}
              {kind === 'subscribe' || kind === 'take_off' || kind === 'unsubscribe' ? (
                <Field label="List">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={list} onChange={(event) => setList(event.target.value)}>
                      <option value="">Choose a list</option>
                      {(lists.data ?? []).map((one) => (
                        <option key={one.id} value={one.id}>
                          {one.name}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              ) : null}
              {kind === 'subscribe' ? <ConsentField value={consent} onChange={setConsent} /> : null}
            </fieldset>
            {count.error ? <Failed error={count.error} retry={count.refetch} /> : null}
          </form>
        ) : (
          <div className="space-y-3">
            <Progress value={done(answer)} max={answer.contacts} label={words.doing} />
            <div role="status" className="space-y-1 text-sm">
              <p className="font-medium">
                {running
                  ? `${words.doing}: ${done(answer).toLocaleString()} of ${answer.contacts.toLocaleString()}.`
                  : partial
                    ? `Stopped after ${done(answer).toLocaleString()} of ${answer.contacts.toLocaleString()}. The rest is untouched.`
                    : 'Finished.'}
              </p>
              <p className="numeric text-muted-foreground">
                {[
                  `${answer.changed.toLocaleString()} ${words.changed}`,
                  answer.unchanged > 0 ? `${answer.unchanged.toLocaleString()} ${words.unchanged}` : null,
                  answer.refused > 0 ? `${answer.refused.toLocaleString()} left as they were` : null,
                ]
                  .filter(Boolean)
                  .join(', ')}
                .
              </p>
              {running ? <p className="text-[13px] text-muted-foreground">Keep this page open. If it closes, this stops where it is.</p> : null}
            </div>
            {!running && refusals.length > 0 ? <Refusals refusals={refusals} total={answer.refused} /> : null}
          </div>
        )}
        <Problem>{problem}</Problem>

        <DialogFooter>
          {answer === null ? (
            <>
              <Button variant="outline" disabled={running} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" form="bulk-form" variant={final ? 'destructive' : 'default'} disabled={!ready || !contacts || count.isFetching || running}>
                {running ? words.doing : contacts === undefined ? words.label : words.does(pluralize(contacts, 'contact'))}
              </Button>
            </>
          ) : running ? (
            <Button variant="outline" onClick={() => (stopping.current = true)}>
              Stop
            </Button>
          ) : (
            <>
              <Button variant={partial && answer.nextCursor ? 'outline' : 'default'} onClick={close}>
                Close
              </Button>
              {partial && answer.nextCursor ? (
                <Button variant={final ? 'destructive' : 'default'} onClick={() => void run(answer)}>
                  Go on with the other {(answer.contacts - done(answer)).toLocaleString()}
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
        <AskBeforeLeaving when={running} title="Stop here?" lost="This stops when you leave. What was done stays done, and the rest is untouched." leave="Stop and leave" stay="Stay here" onLeave={() => (stopping.current = true)} />
      </DialogContent>
    </Dialog>
  );
}

function Refusals({ refusals, total }: { refusals: BulkAnswer['refusals']; total: number }) {
  return (
    <details className="rounded-md border px-3 py-2 text-sm">
      <summary className="font-medium">Who was left as they were{total > refusals.length ? `, the first ${refusals.length} of ${total.toLocaleString()}` : ''}</summary>
      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-[13px]">
        {refusals.map(({ contactId, code, message }) => (
          <li key={contactId} className="break-words">
            <ContactLink id={contactId} className="font-mono text-xs underline underline-offset-4">
              {contactId}
            </ContactLink>{' '}
            {errorText(new ApiError(409, code, message))}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function Progress({ value, max, label }: { value: number; max: number; label: string }) {
  const share = max === 0 ? 100 : Math.min(100, (value / max) * 100);
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="h-2 overflow-hidden rounded-full bg-secondary">
      <div className="h-full bg-primary transition-[width]" style={{ width: `${share}%` }} />
    </div>
  );
}
