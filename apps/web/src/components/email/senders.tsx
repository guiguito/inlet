import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { deliveryApi, type Sender, type SenderInput } from '@/lib/email-delivery';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { ActProblem, DeliveryLink, Note, streamList, useDomains, useSenders, useWritten } from './delivery-parts';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';

/** Who messages come from (EM-245). */
export function SendersCard() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const senders = useSenders();
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Senders</CardTitle>
          <CardDescription>The name and address your readers see, where their replies go, and the postal address that marketing messages must show.</CardDescription>
        </div>
        {canEdit ? (
          <Button variant="outline" size="sm" asChild>
            <Link to={to({ open: 'new-sender' })}>
              <PlusIcon />
              New sender
            </Link>
          </Button>
        ) : null}
      </CardHeader>
      {senders.error ? (
        <CardContent>
          <Failed error={senders.error} retry={senders.refetch} />
        </CardContent>
      ) : !senders.data ? (
        <CardContent>
          <Skeleton className="h-16" />
        </CardContent>
      ) : (
        <ul className="divide-y border-t text-sm">
          {senders.data.map((sender) => (
            <li key={sender.id} data-testid="sender-row" className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_minmax(0,16rem)]">
              <Link className="min-w-0 break-words font-medium underline-offset-4 hover:underline" to={to({ open: sender.id })}>
                {sender.label}
              </Link>
              <div className="min-w-0 break-words">
                {sender.fromName} &lt;{sender.fromAddress}&gt;
                <p className="text-[13px] text-muted-foreground">
                  {sender.sample ? 'For the test connection only' : sender.postalAddress ? null : 'No postal address, so it cannot send marketing'}
                  {sender.replyTo ? `${sender.sample || !sender.postalAddress ? '. ' : ''}Replies go to ${sender.replyTo}` : ''}
                </p>
              </div>
              <p className="text-muted-foreground">{sender.defaultOf.length > 0 ? `Default for ${streamList(sender.defaultOf)}` : null}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function SenderPage({ senderId }: { senderId: string | null }) {
  const senders = useSenders();
  const domains = useDomains();
  const sender = senders.data?.find(({ id }) => id === senderId);
  const { canEdit } = usePeople();
  const names = [...new Set((domains.data ?? []).map(({ name }) => name))];
  return (
    <div className="space-y-5">
      <ViewHeader back="Domains and senders" title={senderId === null ? 'New sender' : (sender?.label ?? 'Sender')} meta={sender && sender.defaultOf.length > 0 ? <span>Default for {streamList(sender.defaultOf)} messages</span> : undefined} />
      {senderId === null && !canEdit ? (
        <EmptyState title="A Creator or an Admin creates senders" description="Ask one of them, and send them this page." />
      ) : (!senders.data && senders.error) || (!domains.data && domains.error) ? (
        <Failed error={senders.error ?? domains.error} retry={() => Promise.all([senders.refetch(), domains.refetch()])} />
      ) : !senders.data || !domains.data ? (
        <Skeleton className="h-64" />
      ) : senderId !== null && !sender ? (
        <EmptyState title="That sender does not exist" description="It may have been deleted." />
      ) : senderId === null && names.length === 0 ? (
        <EmptyState
          title="Add a domain first"
          description="The address of a sender is on one of your sending domains."
          action={
            <Button asChild>
              <DeliveryLink panel="domains" open="new-domain" className="">
                Add a domain
              </DeliveryLink>
            </Button>
          }
        />
      ) : (
        <>
          <SenderForm key={senderId ?? 'new'} sender={sender ?? null} domains={names} />
          {sender && canEdit && !sender.sample ? <DeleteSender sender={sender} /> : null}
        </>
      )}
    </div>
  );
}

const formOf = (sender: Sender | null) => ({ label: sender?.label ?? '', fromName: sender?.fromName ?? '', fromAddress: sender?.fromAddress ?? '', replyTo: sender?.replyTo ?? '', postalAddress: sender?.postalAddress ?? '', brandId: sender?.brandId ?? '' });
const written = (form: ReturnType<typeof formOf>): SenderInput => ({ label: form.label.trim() || form.fromName.trim(), fromName: form.fromName.trim(), fromAddress: form.fromAddress.trim(), replyTo: form.replyTo.trim() || null, postalAddress: form.postalAddress.trim() || null, brandId: form.brandId || null });

function SenderForm({ sender, domains }: { sender: Sender | null; domains: string[] }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const saved = useWritten();
  const [before, setBefore] = useState(() => formOf(sender));
  const [form, setForm] = useState(before);
  const brands = useQuery({ queryKey: peopleKey(database.id, 'brands'), queryFn: () => deliveryApi.brands(database.id) });
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });
  const [was, is] = [written(before), written(form)];
  // Only what this person changed, so that what a colleague changed meanwhile stays.
  const change = Object.fromEntries(Object.entries(is).filter(([field, value]) => value !== was[field as keyof SenderInput])) as SenderInput;
  const changed = Object.keys(change).length > 0;
  const save = useAct({
    mutationFn: () => (sender ? deliveryApi.changeSender(database.id, sender.id, change) : deliveryApi.createSender(database.id, is)),
    onSuccess: async (answer) => {
      setBefore(formOf(answer));
      setForm(formOf(answer));
      await saved('senders');
      toast.success(sender ? 'Sender saved.' : 'Sender created.');
      if (!sender) go({ open: null }, { replace: true, settled: true });
    },
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <AskBeforeLeaving when={changed && canEdit} lost="What you wrote about this sender is not saved." />
      <fieldset disabled={!canEdit} className="settings space-y-4">
        {sender?.sample ? <Note tone="plain">The sample sender serves the test connection only, and its address is fixed. Create a sender of your own to write to real people.</Note> : null}
        <Card>
          <CardHeader>
            <CardTitle>What readers see</CardTitle>
            <CardDescription>A name they recognise. Any character works.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Field label="From name">{(id) => <Input id={id} dir="auto" required maxLength={200} placeholder="Harbour Notes" value={form.fromName} onChange={(event) => set({ fromName: event.target.value })} />}</Field>
            <Field label="From address" hint={domains.length > 0 ? `On ${new Intl.ListFormat('en', { type: 'disjunction' }).format(domains.slice(0, 5))}.` : undefined}>
              {(id, hint) => <Input id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={254} disabled={sender?.sample} placeholder={`hello@${domains[0] ?? 'mail.example.com'}`} aria-describedby={hint} value={form.fromAddress} onChange={(event) => set({ fromAddress: event.target.value })} />}
            </Field>
            <Field label="Reply to (optional)" hint="Where answers go when it is not the From address. It may be on any domain.">
              {(id, hint) => <Input id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={254} aria-describedby={hint} value={form.replyTo} onChange={(event) => set({ replyTo: event.target.value })} />}
            </Field>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>At the foot of messages</CardTitle>
            <CardDescription>Laws in many countries ask marketing messages to say where the sender can be found. Every message shows it when there is one.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Field label="Postal address" hint="Without it, this sender cannot send marketing.">
              {(id, hint) => <Textarea id={id} rows={3} dir="auto" className="min-h-0" maxLength={500} placeholder={'Harbour SAS\n1 quai du Port\n13002 Marseille, France'} aria-describedby={hint} value={form.postalAddress} onChange={(event) => set({ postalAddress: event.target.value })} />}
            </Field>
            <Field label="Brand" hint="The logo and colours of its messages.">
              {(id, hint) => (
                <select id={id} className="select-native w-full" aria-describedby={hint} value={form.brandId} onChange={(event) => set({ brandId: event.target.value })}>
                  <option value="">The default look</option>
                  {(brands.data ?? []).map((brand) => (
                    <option key={brand.id} value={brand.id}>
                      {brand.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {brands.error ? <Failed error={brands.error} retry={brands.refetch} /> : null}
            <Field label="Label (optional)" hint="How your team tells it from others. Readers never see it.">
              {(id, hint) => <Input id={id} maxLength={120} aria-describedby={hint} placeholder={form.fromName} value={form.label} onChange={(event) => set({ label: event.target.value })} />}
            </Field>
          </CardContent>
        </Card>
        {canEdit ? (
          <div className="space-y-3">
            <ActProblem error={save.error} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={save.isPending || !changed || is.fromName === '' || is.fromAddress === ''}>
                {sender ? 'Save' : 'Create the sender'}
              </Button>
              {sender ? <p className="text-[13px] text-muted-foreground">Published templates and messages that wait keep the sender as it was.</p> : null}
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">Only a Creator or an Admin can change senders.</p>
        )}
      </fieldset>
    </form>
  );
}

function DeleteSender({ sender }: { sender: Sender }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const saved = useWritten();
  const [open, setOpen] = useState(false);
  const used = sender.defaultOf.length > 0;
  const remove = useAct({
    mutationFn: () => deliveryApi.deleteSender(database.id, sender.id),
    onSuccess: async () => {
      go({ open: null }, { settled: true });
      toast.success('Sender deleted.');
      await saved('senders');
    },
  });
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this sender</CardTitle>
        <CardDescription>{used ? `It is the default of the ${streamList(sender.defaultOf)} messages. Choose another one there first, under Connections.` : 'What it sent stays in the log as it was.'}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" disabled={used} onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog open={open} onOpenChange={(next) => (remove.reset(), setOpen(next))} title={`Delete ${sender.label}?`} pending={remove.isPending} onConfirm={() => remove.mutate()} description={<p>Nobody can choose it any more. Messages already sent keep its name and address.</p>}>
          <ActProblem error={remove.error} />
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}
