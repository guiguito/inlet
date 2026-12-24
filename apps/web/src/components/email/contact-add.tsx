import { useState } from 'react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { emailApi, type ContactChange } from '@/lib/email';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ConflictWith } from './contact-conflict';
import { JoinFields, joinRequest, type Join } from './contact-subscriptions';
import { ContactLink, errorText, Field, tagsDraft, TagsField, tagsOf, useAct, useLists, usePeople, usePlace, useRefresh } from './parts';

/** Add one contact. An address that is one already is shown, not written over: the route would update it in silence. */
export function AddContactDialog({ onClose }: { onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const lists = useLists();
  const [address, setAddress] = useState('');
  const [names, setNames] = useState({ firstName: '', lastName: '', company: '', userId: '' });
  const [tags, setTags] = useState(tagsDraft);
  const [listId, setListId] = useState('');
  const [join, setJoin] = useState<Join>({ confirmed: false, consent: '' });
  const [known, setKnown] = useState<{ id: string; address: string } | null>(null);
  const list = lists.data?.find((one) => one.id === listId);
  const subscription = list ? joinRequest(list, join) : null;

  const add = useAct({
    mutationFn: async (moveUserId: boolean) => {
      setKnown(null);
      const there = await emailApi.findContact(database.id, address).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'not_found') return null;
        throw error;
      });
      if (there) {
        setKnown(there);
        return null;
      }
      const body: ContactChange = {
        address: address.trim(),
        ...Object.fromEntries(Object.entries(names).filter(([, value]) => value.trim() !== '')),
        ...(moveUserId ? { moveUserId } : {}),
        ...(tagsOf(tags).length > 0 ? { tags: { set: tagsOf(tags) } } : {}),
        ...(subscription ? { subscriptions: [{ list: listId, ...subscription }] } : {}),
      };
      return emailApi.createContact(database.id, body);
    },
    onSuccess: async (written) => {
      if (!written) return;
      toast.success('Contact added.');
      await refresh();
      onClose();
      go({ open: written.contact.id });
    },
  });
  const text = (name: keyof typeof names, label: string, more: { hint?: string; className?: string; mono?: boolean } = {}) => (
    <Field label={label} {...(more.hint ? { hint: more.hint } : {})} {...(more.className ? { className: more.className } : {})}>
      {(id, hint) => <Input id={id} aria-describedby={hint} autoComplete="off" className={more.mono ? 'font-mono' : undefined} maxLength={name === 'userId' ? 128 : 200} value={names[name]} onChange={(event) => setNames({ ...names, [name]: event.target.value })} />}
    </Field>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a contact</DialogTitle>
          <DialogDescription>Only the address is needed. The rest can wait.</DialogDescription>
        </DialogHeader>
        <form
          id="add-contact"
          className="grid grid-cols-1 gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate(false);
          }}
        >
          <Field label="Address" className="sm:col-span-2">
            {(id) => <Input id={id} type="text" inputMode="email" autoComplete="off" spellCheck={false} required maxLength={254} placeholder="ada@example.com" value={address} onChange={(event) => setAddress(event.target.value)} />}
          </Field>
          {text('firstName', 'First name')}
          {text('lastName', 'Last name')}
          {text('company', 'Company')}
          {text('userId', 'User ID', { hint: 'The one your app gives the SDK.', mono: true })}
          <div className="sm:col-span-2">
            <TagsField label="Tags" draft={tags} onChange={setTags} />
          </div>
          <Field label="Subscribe to" className="sm:col-span-2">
            {(id) => (
              <select id={id} className="select-native w-full" value={listId} onChange={(event) => setListId(event.target.value)}>
                <option value="">No list for now</option>
                {(lists.data ?? []).map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {list ? (
            <div className="sm:col-span-2">
              <JoinFields list={list} join={join} onChange={setJoin} />
            </div>
          ) : null}
          {known ? (
            <p role="alert" className="text-[13px] sm:col-span-2">
              This is a contact already: <ContactLink id={known.id} className="font-medium underline underline-offset-4">{known.address}</ContactLink>. Nothing was changed.
            </p>
          ) : null}
          {add.error ? (
            <div className="space-y-2 sm:col-span-2">
              <Problem>{errorText(add.error)}</Problem>
              <ConflictWith error={add.error} own={null} onMove={() => add.mutate(true)} pending={add.isPending} />
            </div>
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="add-contact" disabled={add.isPending || address.trim() === '' || (listId !== '' && !subscription)}>
            {add.isPending ? 'Adding' : 'Add the contact'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
