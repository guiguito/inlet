import { useState } from 'react';
import { ChevronDownIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { emailApi, type ConsentRecord, type ContactDetail, type EmailList } from '@/lib/email';
import { formatDateTime, languageName, pluralize } from '@/lib/format';
import { Problem } from '@/components/page-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { BULK_ACTIONS } from './contacts-bulk';
import { ConsentField, errorText, Field, MenuWords, SOURCE_WORDS, STATE_WORDS, useAct, useLists, usePeople, useRefresh } from './parts';

/** One contact and the lists (EM-020, EM-030 to EM-034): each state with the proof behind it, and the acts that change it. */

// --- How somebody joins -----------------------------------------------------

export type Join = { confirmed: boolean; consent: string };

/** What a request says of a subscription, or null while the form cannot say it. */
export function joinRequest(list: Pick<EmailList, 'doubleOptIn'>, { confirmed, consent }: Join) {
  const stated = consent.trim();
  if (list.doubleOptIn && !confirmed) return { state: 'subscribed' as const };
  if (list.doubleOptIn && stated === '') return null;
  return { state: 'subscribed' as const, ...(stated ? { consent: stated } : {}) };
}

/** EM-033: a list with double opt-in asks the person, unless they agreed and confirmed elsewhere. */
export function JoinFields({ list, join, onChange }: { list: EmailList; join: Join; onChange: (join: Join) => void }) {
  if (!list.doubleOptIn) {
    return (
      <div className="space-y-3">
        <p className="text-[13px] text-muted-foreground">This list asks for no confirmation: they are subscribed at once.</p>
        <ConsentField label="Where did they agree? (optional)" value={join.consent} onChange={(consent) => onChange({ ...join, consent })} example="Asked at the counter, 12 March" />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <RadioGroup aria-label="How they agree" value={join.confirmed ? 'confirmed' : 'ask'} onValueChange={(value) => onChange({ ...join, confirmed: value === 'confirmed' })}>
        <Choice value="ask" label="Ask them to confirm" explains="They are written to, and subscribed once they press Confirm." />
        <Choice value="confirmed" label="They agreed already" explains="And confirmed that the address is theirs. Nobody writes to them." />
      </RadioGroup>
      {join.confirmed ? <ConsentField value={join.consent} onChange={(consent) => onChange({ ...join, consent })} example="Ticked at checkout, address confirmed by a link" /> : null}
    </div>
  );
}

export function Choice({ value, label, explains }: { value: string; label: string; explains: string }) {
  return (
    <div className="flex gap-2.5">
      <RadioGroupItem id={`choice-${value}`} value={value} className="mt-0.5" aria-describedby={`choice-${value}-hint`} />
      <div className="space-y-0.5">
        <Label htmlFor={`choice-${value}`}>{label}</Label>
        <p id={`choice-${value}-hint`} className="text-[13px] text-muted-foreground">
          {explains}
        </p>
      </div>
    </div>
  );
}

// --- The card ---------------------------------------------------------------

type Act = { do: 'subscribe' | 'take_off' | 'unsubscribe' | 'ask'; listId: string; listName: string };

const STATE_VARIANT = { subscribed: 'primary', pending: 'outline', unsubscribed: 'muted' } as const;

export function SubscriptionsCard({ contact }: { contact: ContactDetail }) {
  const { canEdit } = usePeople();
  const lists = useLists();
  const [act, setAct] = useState<Act | null>(null);
  const names = new Map((lists.data ?? []).map((list) => [list.id, list.name]));
  // A list they are no longer on still has its proof.
  const past = [...new Set(contact.consent.flatMap(({ listId }) => (listId && !contact.subscriptions.some((one) => one.listId === listId) ? [listId] : [])))];
  const open = (lists.data ?? []).filter((list) => !contact.subscriptions.some((one) => one.listId === list.id));

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Lists</CardTitle>
          <CardDescription>What they agreed to receive, with the proof of each change.</CardDescription>
        </div>
        {canEdit && open.length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => setAct({ do: 'subscribe', listId: '', listName: '' })}>
            <PlusIcon />
            Subscribe to a list
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {contact.subscriptions.length === 0 && past.length === 0 ? <p className="text-sm text-muted-foreground">On no list. No marketing message can reach them.</p> : null}
        <ul className="divide-y">
          {contact.subscriptions.map((one) => (
            <li key={one.listId} className="space-y-2 py-3 first:pt-0 last:pb-0" data-testid="subscription">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="min-w-0 break-words text-sm font-medium">{one.listName}</span>
                <Badge variant={STATE_VARIANT[one.state]}>{STATE_WORDS[one.state]}</Badge>
                <span className="numeric text-[13px] text-muted-foreground">since {formatDateTime(one.since)}</span>
                {canEdit ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className="ml-auto" aria-label={`Change ${one.listName}`}>
                        Change
                        <ChevronDownIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {one.state === 'unsubscribed' ? (
                        <DropdownMenuItem onSelect={() => setAct({ do: 'ask', listId: one.listId, listName: one.listName })}><MenuWords label="Ask them to come back" hint="One message with a Confirm button." /></DropdownMenuItem>
                      ) : (
                        <>
                          {one.state === 'pending' ? <DropdownMenuItem onSelect={() => setAct({ do: 'subscribe', listId: one.listId, listName: one.listName })}>They confirmed elsewhere</DropdownMenuItem> : null}
                          <DropdownMenuItem onSelect={() => setAct({ do: 'take_off', listId: one.listId, listName: one.listName })}><MenuWords label="Take them off" hint={BULK_ACTIONS.take_off.hint} /></DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setAct({ do: 'unsubscribe', listId: one.listId, listName: one.listName })}><MenuWords label="Record that they left" hint={BULK_ACTIONS.unsubscribe.hint} /></DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
              <Proof records={contact.consent.filter((record) => record.listId === one.listId)} names={names} />
            </li>
          ))}
          {past.map((listId) => (
            <li key={listId} className="space-y-2 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm font-medium">{names.get(listId) ?? 'A list since deleted'}</span>
                <Badge variant="outline">Not on it</Badge>
              </div>
              <Proof records={contact.consent.filter((record) => record.listId === listId)} names={names} />
            </li>
          ))}
        </ul>
      </CardContent>
      {act ? <SubscriptionDialog contact={contact} act={act} open={open} onClose={() => setAct(null)} /> : null}
    </Card>
  );
}

/** EM-034: what was asked, where, when, in which language, and by whom. */
export function Proof({ records, names }: { records: ConsentRecord[]; names: Map<string, string> }) {
  const { members } = usePeople();
  if (records.length === 0) return null;
  const by = (record: ConsentRecord) => {
    const member = members.find((one) => one.userId === record.actorUserId);
    if (record.actorUserId) return `${SOURCE_WORDS[record.source]}, ${member?.displayName ?? 'someone who has left the project'}`;
    return record.actorCredentialId ? `${SOURCE_WORDS[record.source]} ${record.actorCredentialId}` : SOURCE_WORDS[record.source];
  };
  return (
    <details className="text-[13px]">
      <summary className="w-fit text-muted-foreground hover:text-foreground">{pluralize(records.length, 'record')}</summary>
      <ol className="mt-2 space-y-3 border-l pl-4">
        {records.map((record) => (
          <li key={record.id} className="space-y-1">
            <p>
              <span className="font-medium">{STATE_WORDS[record.state]}</span>{' '}
              <span className="numeric text-muted-foreground">
                {formatDateTime(record.createdAt)} · {by(record)}
                {record.viaListId ? ` · added by ${names.get(record.viaListId) ?? 'another list'}` : ''}
              </span>
            </p>
            {(
              [
                ['Where they agreed', record.placement],
                ['They read', record.wording && `“${record.wording}”${record.wordingVersion ? ` (version ${record.wordingVersion})` : ''}`],
                ['In', record.language && (languageName(record.language) ?? record.language)],
                ['On the page', record.pageAddress],
                ['Asked on', record.requestedAt && formatDateTime(record.requestedAt)],
                ['Why they left', record.reason],
                ['Import', record.importId],
              ] as const
            ).map(([label, value]) =>
              value ? (
                <p key={label} className="break-words text-muted-foreground">
                  {label}: <span className="text-foreground">{value}</span>
                </p>
              ) : null,
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

const ACTS: Record<Act['do'], { title: (list: string) => string; explains: string; button: string; done: string }> = {
  subscribe: { title: (list) => (list ? `Subscribe to ${list}` : 'Subscribe to a list'), explains: 'A subscription needs the person’s agreement, and keeps how it was given.', button: 'Subscribe', done: 'Subscription saved.' },
  take_off: { title: (list) => `Take them off ${list}?`, explains: 'A correction of yours, not an unsubscribe: use it for somebody who should not have been on the list. You can put them back.', button: 'Take them off', done: 'Taken off the list.' },
  unsubscribe: {
    title: (list) => `Record that they left ${list}?`,
    explains: 'For a person who asked you to stop, by phone or by reply. Only they can come back: nobody in your team, no import and no key can subscribe them again. It is remembered even if you delete the contact.',
    button: 'Record that they left',
    done: 'Recorded. Only they can come back.',
  },
  ask: { title: (list) => `Ask them to come back to ${list}?`, explains: 'They left, so only they can return. They receive one message with a Confirm button, at most once in 30 days, and stay unsubscribed until they press it.', button: 'Ask them', done: 'They are asked to confirm.' },
};

function SubscriptionDialog({ contact, act, open, onClose }: { contact: ContactDetail; act: Act; open: EmailList[]; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const lists = useLists();
  const [listId, setListId] = useState(act.listId);
  const [join, setJoin] = useState<Join>({ confirmed: act.do === 'subscribe' && act.listId !== '', consent: '' });
  const words = ACTS[act.do];
  const list = lists.data?.find((one) => one.id === listId);
  const body = act.do === 'subscribe' ? list && joinRequest(list, join) : act.do === 'ask' ? { state: 'subscribed' as const, askAgain: true } : { state: act.do === 'take_off' ? ('removed' as const) : ('unsubscribed' as const) };
  const save = useAct({
    mutationFn: () => emailApi.setSubscription(database.id, listId, { contactId: contact.id, ...body! }),
    onSuccess: async (answer) => {
      await refresh();
      toast.success(act.do === 'subscribe' && answer.state === 'pending' ? 'Waiting for them to confirm.' : words.done);
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{words.title(act.listName)}</DialogTitle>
          <DialogDescription>{words.explains}</DialogDescription>
        </DialogHeader>
        {act.do === 'subscribe' ? (
          <div className="space-y-4">
            {act.listId === '' ? (
              <Field label="List">
                {(id) => (
                  <select id={id} className="select-native w-full" value={listId} onChange={(event) => setListId(event.target.value)}>
                    <option value="">Choose a list</option>
                    {open.map((one) => (
                      <option key={one.id} value={one.id}>
                        {one.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ) : null}
            {list ? <JoinFields list={list} join={join} onChange={setJoin} /> : null}
          </div>
        ) : null}
        <Problem>{save.error ? errorText(save.error) : null}</Problem>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={act.do === 'unsubscribe' ? 'destructive' : 'default'} disabled={!body || save.isPending} onClick={() => save.mutate()}>
            {words.button}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
