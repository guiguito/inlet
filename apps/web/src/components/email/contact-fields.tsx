import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PencilIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { attributeType, KEY_PATTERN, tagKey, type AttributeType } from '@inlet/shared/email';
import { emailApi, type AttributeValue, type ContactChange, type ContactDetail } from '@/lib/email';
import { formatDateTime, languageName, toLocalInput } from '@/lib/format';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ConflictWith } from './contact-conflict';
import { errorText, Field, focusNext, peopleKey, tagsDraft, TagsField, tagsOf, useAct, useLists, usePeople, useRefresh } from './parts';

/** The fields of a contact, read, then edited together (EM-010, EM-012, EM-014, EM-015), and its address apart (EM-023). */

export function FieldsCard({ contact }: { contact: ContactDetail }) {
  const { canEdit } = usePeople();
  const [editing, setEditing] = useState(false);
  const [moving, setMoving] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const edited = useRef(false);
  // The button leaves when the form comes, and comes back when it goes: the keyboard follows.
  useEffect(() => {
    if (!editing && edited.current) edit.current?.focus();
    edited.current = editing;
  }, [editing]);
  const attributes = Object.entries(contact.attributes).sort(([a], [b]) => (a < b ? -1 : 1));
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>Who they are</CardTitle>
        {canEdit && !editing ? (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setMoving(true)}>
              Change the address
            </Button>
            <Button ref={edit} variant="outline" size="sm" onClick={() => setEditing(true)}>
              <PencilIcon />
              Edit
            </Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        {editing ? (
          <FieldsForm contact={contact} onClose={() => setEditing(false)} />
        ) : (
          <dl className="grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
            <Pair label="First name" value={contact.firstName} />
            <Pair label="Last name" value={contact.lastName} />
            <Pair label="Company" value={contact.company} />
            <Pair label="User ID" value={contact.userId} mono />
            <Pair label="Language" value={contact.language && `${languageName(contact.language) ?? contact.language} (${contact.language})`} />
            <Pair label="Timezone" value={contact.timezone} />
            <Pair label="Last message" value={contact.lastMessageAt && formatDateTime(contact.lastMessageAt)} />
            <div className="min-w-0 space-y-0.5">
              <dt className="text-[13px] text-muted-foreground">Tags</dt>
              <dd className="flex flex-wrap gap-1.5">
                {contact.tags.length === 0
                  ? '—'
                  : contact.tags.map((tag) => (
                      <Badge key={tag} variant="muted" className="max-w-full break-all">
                        {tag}
                      </Badge>
                    ))}
              </dd>
            </div>
            {attributes.map(([key, value]) => (
              <Pair key={key} label={key} monoLabel value={shown(value)} />
            ))}
          </dl>
        )}
      </CardContent>
      {moving ? <AddressDialog contact={contact} onClose={() => setMoving(false)} /> : null}
    </Card>
  );
}

const shown = (value: AttributeValue) => (attributeType(value) === 'instant' ? formatDateTime(String(value)) : value === '' ? '(an empty text)' : String(value));

function Pair({ label, value, mono = false, monoLabel = false }: { label: string; value: string | null; mono?: boolean; monoLabel?: boolean }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className={monoLabel ? 'break-all font-mono text-xs text-muted-foreground' : 'text-[13px] text-muted-foreground'}>{label}</dt>
      <dd className={mono && value ? 'break-all font-mono text-xs leading-5' : 'break-words'}>{value || '—'}</dd>
    </div>
  );
}

// --- Editing ----------------------------------------------------------------

const TYPE_WORDS: Record<AttributeType, string> = { string: 'Text', number: 'Number', boolean: 'Yes or no', instant: 'Date and time' };
type AttributeRow = { id: number; key: string; type: AttributeType; text: string; /** As it is stored, until the row is changed: an instant keeps its milliseconds. */ kept?: AttributeValue };

const asText = (value: AttributeValue) => (attributeType(value) === 'instant' ? toLocalInput(value) : String(value));

/** The value of a row, or undefined while it is not one of its type. */
function valueOf(row: AttributeRow): AttributeValue | undefined {
  if (row.kept !== undefined) return row.kept;
  if (row.type === 'boolean') return row.text === 'true';
  if (row.type === 'string') return row.text;
  if (row.text.trim() === '') return undefined;
  if (row.type === 'number') return Number.isFinite(Number(row.text)) ? Number(row.text) : undefined;
  const date = new Date(row.text);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().replace('.000Z', 'Z');
}

const NAMES = [
  ['firstName', 'First name'],
  ['lastName', 'Last name'],
  ['company', 'Company'],
] as const;

function FieldsForm({ contact: now, onClose }: { contact: ContactDetail; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  // As it was when the form opened. What a colleague or the backend wrote since is no change of this person's:
  // compared with the contact of now, an attribute added meanwhile would be read as removed here, and deleted.
  const [contact] = useState(now);
  const [fields, setFields] = useState(() => ({ firstName: contact.firstName ?? '', lastName: contact.lastName ?? '', company: contact.company ?? '', userId: contact.userId ?? '', language: contact.language ?? '', timezone: contact.timezone ?? '' }));
  const [draft, setDraft] = useState(() => tagsDraft(contact.tags));
  const tags = tagsOf(draft);
  const [rows, setRows] = useState<AttributeRow[]>(() => Object.entries(contact.attributes).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value], id) => ({ id, key, type: attributeType(value), text: asText(value), kept: value })));
  const known = useQuery({ queryKey: peopleKey(database.id, 'attributes'), queryFn: () => emailApi.attributes(database.id) });
  const zones = useMemo(() => Intl.supportedValuesOf('timeZone'), []);
  const suggestions = useId();
  const addAttribute = useRef<HTMLButtonElement>(null);

  const change = (): ContactChange => {
    // A user ID is compared as it is, the spaces at its ends included.
    const changed = Object.fromEntries(Object.entries(fields).flatMap(([name, value]) => (value === (contact[name as keyof typeof fields] ?? '') ? [] : [[name, value.trim() === '' ? null : name === 'userId' ? value : value.trim()]])));
    const attributes: Record<string, AttributeValue | null> = {};
    for (const row of rows) {
      const value = valueOf(row);
      if (value !== undefined && contact.attributes[row.key] !== value) attributes[row.key] = value;
    }
    for (const key of Object.keys(contact.attributes)) if (!rows.some((row) => row.key === key)) attributes[key] = null;
    const without = (all: string[], those: string[]) => all.filter((tag) => !those.some((one) => tagKey(one) === tagKey(tag)));
    const [add, remove] = [without(tags, contact.tags), without(contact.tags, tags)];
    return { ...changed, ...(Object.keys(attributes).length > 0 ? { attributes } : {}), ...(add.length + remove.length > 0 ? { tags: { add, remove } } : {}) };
  };
  const rowProblem = (row: AttributeRow): string | null => {
    if (!KEY_PATTERN.test(row.key)) return row.key === '' ? 'Name this attribute.' : 'A name begins with a letter and holds letters, digits and _, 64 characters at most.';
    if (rows.some((other) => other.id !== row.id && other.key === row.key)) return `There are two attributes named ${row.key}.`;
    return valueOf(row) === undefined ? `${row.key} needs ${row.type === 'number' ? 'a number' : 'a date and a time'}.` : null;
  };
  const body = change();
  const broken = rows.some((row) => rowProblem(row) !== null);
  const unsaved = Object.keys(body).length > 0 || rows.some((row) => rowProblem(row) !== null && (row.key !== '' || row.text !== ''));

  const save = useAct({
    mutationFn: (moveUserId: boolean) => emailApi.changeContact(database.id, contact.id, { ...body, ...(moveUserId ? { moveUserId } : {}) }),
    onSuccess: async () => {
      await refresh();
      toast.success('Contact saved.');
      onClose();
    },
  });
  const set = (id: number, patch: Partial<AttributeRow>) => setRows(rows.map((row) => (row.id === id ? { id: row.id, key: row.key, type: row.type, text: row.text, ...patch } : row)));

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!broken) save.mutate(false);
      }}
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {NAMES.map(([name, label]) => (
          <Field key={name} label={label}>
            {(id) => <Input id={id} autoFocus={name === 'firstName'} maxLength={200} value={fields[name]} onChange={(event) => setFields({ ...fields, [name]: event.target.value })} />}
          </Field>
        ))}
        <Field label="User ID" hint="The one your app gives the SDK. One contact at most holds it.">
          {(id, hint) => <Input id={id} className="font-mono" maxLength={128} spellCheck={false} aria-describedby={hint} value={fields.userId} onChange={(event) => setFields({ ...fields, userId: event.target.value })} />}
        </Field>
        <Field label="Language" hint={fields.language.trim() ? (languageName(fields.language) ?? 'This code names no language. Use one such as fr or pt-BR.') : 'A code, such as fr or pt-BR. Empty: the default of the database.'}>
          {(id, hint) => <Input id={id} maxLength={35} spellCheck={false} aria-describedby={hint} value={fields.language} onChange={(event) => setFields({ ...fields, language: event.target.value })} />}
        </Field>
        <Field label="Timezone">
          {(id) => (
            <select id={id} className="select-native w-full" value={fields.timezone} onChange={(event) => setFields({ ...fields, timezone: event.target.value })}>
              <option value="">Not known</option>
              {[...new Set([...(fields.timezone ? [fields.timezone] : []), 'UTC', ...zones])].map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <TagsField label="Tags" draft={draft} onChange={setDraft} />

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Attributes</legend>
        <p className="text-[13px] text-muted-foreground">Your own facts about them, for personalising a message and for segments. A number and a text that looks like one are two different values.</p>
        <datalist id={suggestions}>
          {(known.data ?? []).map(({ key }) => (
            <option key={key} value={key} />
          ))}
        </datalist>
        {rows.map((row) => {
          const name = row.key || 'new attribute';
          return (
            <div key={row.id} className="space-y-1" data-testid="attribute">
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_minmax(0,1.4fr)_2rem]">
                <Input
                  className="font-mono text-[13px]"
                  aria-label="Attribute name"
                  autoFocus={row.key === ''}
                  placeholder="plan"
                  list={suggestions}
                  spellCheck={false}
                  value={row.key}
                  disabled={row.id < Object.keys(contact.attributes).length}
                  onChange={(event) => {
                    const types = known.data?.find(({ key }) => key === event.target.value)?.types;
                    // What the other contacts have there is what a segment will compare with.
                    set(row.id, { key: event.target.value, ...(types?.length === 1 && row.text === '' ? { type: types[0] as AttributeType } : {}) });
                  }}
                />
                <select className="select-native w-full" aria-label={`Type of ${name}`} value={row.type} onChange={(event) => set(row.id, { type: event.target.value as AttributeType, text: event.target.value === 'boolean' ? 'true' : '' })}>
                  {(Object.keys(TYPE_WORDS) as AttributeType[]).map((type) => (
                    <option key={type} value={type}>
                      {TYPE_WORDS[type]}
                    </option>
                  ))}
                </select>
                <div className="max-sm:order-last max-sm:col-span-2">
                  {row.type === 'boolean' ? (
                    <select className="select-native w-full" aria-label={`Value of ${name}`} value={row.text} onChange={(event) => set(row.id, { text: event.target.value })}>
                      <option value="true">Yes (true)</option>
                      <option value="false">No (false)</option>
                    </select>
                  ) : (
                    <Input
                      aria-label={`Value of ${name}`}
                      type={row.type === 'number' ? 'number' : row.type === 'instant' ? 'datetime-local' : 'text'}
                      step="any"
                      maxLength={500}
                      value={row.text}
                      onChange={(event) => set(row.id, { text: event.target.value })}
                    />
                  )}
                </div>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${name}`} onClick={() => (setRows(rows.filter((one) => one.id !== row.id)), focusNext(addAttribute))}>
                  <TrashIcon />
                </Button>
              </div>
              {row.key !== '' || save.isError ? <Problem>{rowProblem(row)}</Problem> : null}
            </div>
          );
        })}
        <Button ref={addAttribute} type="button" variant="outline" size="sm" onClick={() => setRows([...rows, { id: Math.max(-1, Object.keys(contact.attributes).length - 1, ...rows.map((row) => row.id)) + 1, key: '', type: 'string', text: '' }])}>
          <PlusIcon />
          Add an attribute
        </Button>
      </fieldset>

      {save.error ? (
        <div className="space-y-2">
          <Problem>{errorText(save.error)}</Problem>
          <ConflictWith error={save.error} own={contact.id} pending={save.isPending} onMove={() => save.mutate(true)} />
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending || broken || Object.keys(body).length === 0}>
          Save
        </Button>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
      </div>
      <AskBeforeLeaving when={unsaved} lost={`What you changed about ${contact.address} is lost.`} />
    </form>
  );
}

// --- The address ------------------------------------------------------------

/** EM-023: another address for the same person, and what follows them there. */
function AddressDialog({ contact, onClose }: { contact: ContactDetail; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const lists = useLists();
  const [address, setAddress] = useState('');
  const asksAgain = contact.subscriptions.filter((one) => one.state !== 'unsubscribed' && lists.data?.find((list) => list.id === one.listId)?.doubleOptIn);
  const save = useAct({
    mutationFn: () => emailApi.changeContact(database.id, contact.id, { address: address.trim() }),
    onSuccess: async () => {
      await refresh();
      toast.success('Address changed.');
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change the address</DialogTitle>
          <DialogDescription>For the same person at another address. If {contact.address} is somebody else, add a contact instead.</DialogDescription>
        </DialogHeader>
        <form
          id="change-address"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Field label="New address">{(id) => <Input id={id} type="text" inputMode="email" autoComplete="off" spellCheck={false} maxLength={254} required value={address} onChange={(event) => setAddress(event.target.value)} />}</Field>
          <ul className="list-disc space-y-1.5 pl-5 text-[13px] text-muted-foreground">
            <li>What they left, a complaint and a stop by your team follow them. A hard bounce stays with the old address.</li>
            {asksAgain.length > 0 ? <li>They must confirm the new address before they receive {asksAgain.map((one) => one.listName).join(', ')} again.</li> : null}
            <li>Messages that have not left go to the new address, except transactional ones, which keep the one they were given.</li>
          </ul>
          {save.error ? (
            <div className="space-y-2">
              <Problem>{errorText(save.error)}</Problem>
              <ConflictWith error={save.error} own={contact.id} />
            </div>
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="change-address" disabled={save.isPending || address.trim() === ''}>
            Change the address
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
