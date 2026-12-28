import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MailIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import { api, ApiError, type SupportDatabase } from '@/lib/api';
import { deliveryApi } from '@/lib/email-delivery';
import { formatDateTime, formatRelative } from '@/lib/format';
import { channelApi, type LinkedChannel, type SupportAddress } from '@/lib/support-channel';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ActProblem, CopyLine, Note, State } from '@/components/email/delivery-parts';
import { Failed, Field, focusNext, peopleKey, useAct, useEdits, usePlace, ViewHeader } from '@/components/email/parts';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { addressesKey, EmailLink, forTests, hasFailed, isRefusing, onceDrawn, onDomain, receives, useAddresses, useClock, wasSeen } from './channel-parts';
import { useHold } from './hold';
import { canEdit, type SupportPanelProps } from './parts';
import { sameTags, TagChoice } from './tag-choice';

/** The support addresses (SU-052, SU-053, SU-062): where people write, how a mailbox forwards to one, and the test that shows that mail arrives. */

const NAME_MAX = 100;
/** A test that takes longer than this has probably met something. It may still come. */
const LATE_MS = 2 * 60_000;

/** The answer to any act on one, in the list at once. */
function useKept(databaseId: string) {
  const queryClient = useQueryClient();
  const key = addressesKey(databaseId);
  return {
    keep: async (one: SupportAddress) => {
      await queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData<SupportAddress[]>(key, (all) => (all?.some(({ id }) => id === one.id) ? all.map((other) => (other.id === one.id ? one : other)) : [...(all ?? []), one].sort((a, b) => (a.address < b.address ? -1 : 1))));
    },
    /** Without an answer it may have been done, and one refused for an address that is gone is read as gone. */
    look: () => queryClient.invalidateQueries({ queryKey: key }),
  };
}
const useTags = (databaseId: string) => useQuery({ queryKey: ['support-tags', databaseId], queryFn: () => api.listSupportTags(databaseId) });

// --- The list ------------------------------------------------------------------------------------------

export function AddressesCard({ database, role, linked, addresses, isNext }: { database: SupportDatabase; role: Role | undefined; linked: LinkedChannel; addresses: ReturnType<typeof useAddresses>; /** Nothing has to be done before the first one. */ isNext: boolean }) {
  const { to } = usePlace();
  const [adding, setAdding] = useState(false);
  const isAdmin = role === 'admin';
  const some = addresses.data ?? [];
  return (
    <Card data-testid="support-addresses">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Support addresses</CardTitle>
          <CardDescription>What is sent to one opens a conversation here. Have the mailbox people know forward to it, or give it to them as it is.</CardDescription>
        </div>
        {isAdmin ? (
          <Button size="sm" variant={isNext && addresses.data?.length === 0 ? 'default' : 'outline'} onClick={() => setAdding(true)}>
            <PlusIcon />
            Add an address
          </Button>
        ) : null}
      </CardHeader>
      {!addresses.data ? (
        <CardContent>{addresses.error ? <Failed error={addresses.error} retry={addresses.refetch} /> : <Skeleton className="h-16" />}</CardContent>
      ) : some.length === 0 ? (
        <CardContent>
          <p className="text-sm text-muted-foreground">No address yet, so nobody can begin a conversation by email.{isAdmin ? '' : ' An Admin adds one.'}</p>
        </CardContent>
      ) : (
        <ul className="divide-y border-t text-sm">
          {some.map((one) => (
            <li key={one.id} data-testid="address-row" className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,17rem)_minmax(0,13rem)]">
              <div className="min-w-0">
                <Link className="break-all font-medium underline-offset-4 hover:underline" to={to({ open: one.id })}>
                  {one.address}
                </Link>
                <p className="break-words text-[13px] text-muted-foreground">{one.name}</p>
              </div>
              <Standing one={one} linked={linked} />
              <p className="text-muted-foreground">{one.lastMailAt ? <span title={formatDateTime(one.lastMailAt)}>Last message {formatRelative(one.lastMailAt)}</span> : one.lastTestBackAt ? 'Nobody has written yet' : 'No message yet'}</p>
            </li>
          ))}
        </ul>
      )}
      {adding ? <AddDialog database={database} linked={linked} onClose={() => setAdding(false)} /> : null}
    </Card>
  );
}

const isUnreadable = ({ receivingDomain: { problems } }: SupportAddress) => problems.includes('mail_unreadable');

/** What is known of whether mail arrives: a test proves the moment it came back, and what fails since goes before it. */
function Standing({ one, linked }: { one: SupportAddress; linked: LinkedChannel }) {
  const { receivingDomain: domain, test } = one;
  if (domain.testConnection && !linked.testConnection) return <State tone="waiting">For tests: it receives nothing from people</State>;
  if (domain.state === 'lost') return <State tone="bad">Its mail no longer arrives</State>;
  if (domain.state === 'pending') return <State tone="waiting">Waiting for the MX record of {domain.name}</State>;
  if (domain.providerTakes === false) return <State tone="bad">The mail provider does not take its mail</State>;
  if (test?.receivedAt) {
    return <State tone={receives(domain, true) !== 'yes' || isUnreadable(one) ? 'waiting' : 'good'}>The last test came back {formatRelative(test.receivedAt)}</State>;
  }
  if (linked.testConnection) return <State tone="waiting">Cannot be tested through the test connection</State>;
  if (hasFailed(one)) return <State tone="bad">The last test did not arrive</State>;
  if (test) return <State tone={Date.now() - Date.parse(test.sentAt) > LATE_MS ? 'warn' : 'waiting'}>A test is not back yet</State>;
  return <State tone="waiting">Not tested yet</State>;
}

function AddDialog({ database, linked, onClose }: { database: SupportDatabase; linked: LinkedChannel; onClose: () => void }) {
  const { go } = usePlace();
  const { keep, look } = useKept(database.id);
  const tags = useTags(database.id);
  // Whoever cannot open the email database has the domain it is linked by.
  const domains = useQuery({ queryKey: peopleKey(linked.emailDatabaseId, 'receiving-domains'), queryFn: () => deliveryApi.receivingDomains(linked.emailDatabaseId), enabled: linked.name !== null });
  const on = [linked.receivingDomain.name, ...(domains.data ?? []).map(({ name }) => name).filter((name) => name !== linked.receivingDomain.name)];
  const [draft, setDraft] = useState({ local: '', domain: on[0]!, name: '', tagIds: [] as string[] });
  const edit = (patch: Partial<typeof draft>) => setDraft((before) => ({ ...before, ...patch }));
  // Pasted whole, it says its domain too.
  const [local = '', pasted] = draft.local.trim().split('@');
  const domain = pasted !== undefined && on.includes(pasted.toLowerCase()) ? pasted.toLowerCase() : draft.domain;
  const address = pasted !== undefined && domain !== pasted.toLowerCase() ? draft.local.trim() : `${local}@${domain}`;
  const add = useAct({
    mutationFn: () => channelApi.addAddress(database.id, { address, name: draft.name.trim(), tagIds: draft.tagIds }),
    onSuccess: async (one) => {
      await keep(one);
      onClose();
      go({ open: one.id });
    },
    onError: (error) => (error instanceof ApiError ? undefined : look()),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !add.isBusy() && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a support address</DialogTitle>
            <DialogDescription>The next page shows how to have a mailbox forward to it, and tests it.</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Address" hint={local ? address : 'What stands before the @.'}>
              {(id, hint) => <Input id={id} value={draft.local} autoFocus required maxLength={320} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="support" aria-describedby={hint} onChange={(event) => edit({ local: event.target.value })} />}
            </Field>
            <Field label="On">
              {(id) => (
                <select id={id} className="select-native w-full" value={domain} onChange={(event) => edit({ domain: event.target.value, local })}>
                  {on.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <Field label="Name" hint="For your team, such as Help desk or Invoices.">
            {(id, hint) => <Input id={id} value={draft.name} required maxLength={NAME_MAX} aria-describedby={hint} onChange={(event) => edit({ name: event.target.value })} />}
          </Field>
          <TagChoice legend="Tags on what it receives" tags={tags.data ?? []} chosen={draft.tagIds} onChange={(tagIds) => edit({ tagIds })} />
          <ActProblem error={add.error} lost="No answer came, so it may be there already. Look at the list behind before you try again." />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={add.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={add.isPending || local === '' || draft.name.trim() === ''}>
              {add.isPending ? 'Adding' : 'Add the address'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- One of them ------------------------------------------------------------------------------------------

type PageProps = SupportPanelProps & { linked: LinkedChannel; addressId: string };

export function AddressPage({ database, role, linked, addressId }: PageProps) {
  const addresses = useAddresses(database.id);
  const one = addresses.data?.find(({ id }) => id === addressId);
  if (!addresses.data) return addresses.error ? <Failed error={addresses.error} retry={addresses.refetch} /> : <Skeleton className="h-64" />;
  if (!one)
    return (
      <div className="space-y-4">
        <ViewHeader back="Email" title="Support address" takesFocus />
        <EmptyState icon={<MailIcon />} title="This address is not here any more" description="It was deleted, or the email database was unlinked. Its conversations stay." />
      </div>
    );
  const isAdmin = role === 'admin';
  return (
    <div className="space-y-5" data-testid="address-page">
      <ViewHeader back="Email" title={<span className="break-all">{one.address}</span>} meta={<span className="break-words">{one.name}</span>} />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <Forwarding database={database} one={one} linked={linked} isAdmin={isAdmin} />
        <div className="min-w-0 space-y-5">
          <Test database={database} one={one} linked={linked} mayTest={canEdit(role)} />
          <Details database={database} one={one} isAdmin={isAdmin} />
          {isAdmin ? <DeleteAddress database={database} one={one} /> : null}
        </div>
      </div>
    </div>
  );
}

/** SU-053. A test proves that mail to the address arrives, and nothing of the mailbox that forwards to it. */
function Test({ database, one, linked, mayTest }: { database: SupportDatabase; one: SupportAddress; linked: LinkedChannel; mayTest: boolean }) {
  const now = useClock();
  const { keep, look } = useKept(database.id);
  const { test, address, receivingDomain: domain } = one;
  const send = useAct({
    mutationFn: () => channelApi.testAddress(database.id, one.id),
    // What the page showed at the press: once it shows another test, a press that got no answer is answered.
    onMutate: () => test?.sentAt ?? null,
    onSuccess: keep,
    onError: (error) => (error instanceof ApiError && error.status !== 404 ? undefined : look()),
  });
  const failed = hasFailed(one);
  const waits = test !== null && test.receivedAt === null && !failed;
  const late = waits && now - Date.parse(test.sentAt) > LATE_MS;
  const arrives = receives(domain, true) !== 'no';
  // Refused while a restore is held, here or in the email database.
  const hold = useHold(database.id).data;
  const seconds = test?.receivedAt ? Math.max(1, Math.round((Date.parse(test.receivedAt) - Date.parse(test.sentAt)) / 1_000)) : 0;
  return (
    <Card data-testid="address-test">
      <CardHeader>
        <CardTitle>Does mail to it arrive?</CardTitle>
        <CardDescription>A test leaves as a reply would, from {linked.sender.fromAddress}, and comes back through your mail provider. It opens no conversation.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {/* Without its ages, which change with the clock. */}
        <div role="status">{test === null ? <State tone="waiting">Not tested yet</State> : failed ? <State tone="bad">The test did not arrive.</State> : waits ? <State tone={late ? 'warn' : 'waiting'}>{late ? 'Sent, and still not back.' : 'Sent, and not back yet.'}</State> : <State tone={receives(domain, true) === 'yes' && !isUnreadable(one) ? 'good' : 'waiting'}>The test came back.</State>}</div>
        {test ? (
          <p className="text-[13px] text-muted-foreground">
            {failed ? `Asked for on ${formatDateTime(test.sentAt)}${test.bouncedAt ? `, and refused on ${formatDateTime(test.bouncedAt)}` : ''}.` : waits ? `Sent ${formatRelative(test.sentAt)}. This page looks for it by itself.` : `Sent on ${formatDateTime(test.sentAt)}, and back ${seconds < 120 ? `${seconds} ${seconds === 1 ? 'second' : 'seconds'}` : `${Math.round(seconds / 60)} minutes`} later. It says how it was then, and not how it is now.`}
          </p>
        ) : null}
        {test && failed ? (
          <div className="space-y-1.5">
            {test.reason ? <p className="break-words">Why: <bdi>{test.reason}</bdi></p> : null}
            {test.bouncedAt ? <p>
              What people write to {address} may be refused in the same way. Look at whether {domain.name} receives{linked.name ? <>, on <EmailLink to={linked.emailDatabaseId} search={onDomain(domain.id)}>its page</EmailLink></> : ', on its page in the email database'}. Put right what it says, then send another test.
            </p> : <p>{linked.name ? <>Look for it in <EmailLink to={linked.emailDatabaseId} search="tab=messages">the log of {linked.name}</EmailLink></> : 'Ask somebody who can open the email database to look in its log'}, then send another test.</p>}
          </div>
        ) : null}
        {(waits || failed) && one.lastTestBackAt ? <p className="text-[13px] text-muted-foreground">The one before came back on {formatDateTime(one.lastTestBackAt)}.</p> : null}
        {late ? (
          <div className="space-y-1.5">
            <p>It may still come. Meanwhile, look at these:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>Did it leave? {linked.name ? <>Look for it in <EmailLink to={linked.emailDatabaseId} search="tab=messages">the log of {linked.name}</EmailLink>.</> : 'Ask somebody who can open the email database to look in its log.'}</li>
              <li>Does {domain.name} receive? {linked.name ? <>See <EmailLink to={linked.emailDatabaseId} search={onDomain(domain.id)}>its page</EmailLink>, and what the provider says there.</> : 'Its page in the email database says so.'}</li>
            </ul>
          </div>
        ) : null}
        {!mayTest ? (
          <p className="text-[13px] text-muted-foreground">A Creator or an Admin sends a test.</p>
        ) : linked.testConnection ? (
          <p>Replies leave through the test connection, which delivers nothing, so a test cannot come back.</p>
        ) : hold?.held || hold?.emailDatabaseHeld ? (
          <p>
            {hold.held && hold.emailDatabaseHeld ? 'This support database and its email database were' : hold.held ? 'This support database was' : 'The email database it is linked to was'} restored from a backup, and nothing leaves by email until an Admin releases {hold.held && hold.emailDatabaseHeld ? 'both' : 'it'}. Test the address after that.
          </p>
        ) : !arrives ? (
          <p>{domain.testConnection ? forTests(domain.name) : domain.state === 'found' ? `The mail provider does not take the mail of ${domain.name}, so a test would not come back.` : domain.state === 'lost' ? `The MX record of ${domain.name} is not found any more, so a test would not come back.` : `The MX record of ${domain.name} is not found yet. Test the address once it is.`}</p>
        ) : (
          <Button variant={test?.receivedAt ? 'outline' : 'default'} size="sm" disabled={send.isPending} onClick={() => send.mutate()}>
            {send.isPending ? 'Sending' : test ? 'Send another test' : 'Send a test'}
          </Button>
        )}
        <ActProblem error={send.context === (test?.sentAt ?? null) ? send.error : null} lost="No answer came. If it was sent, this page shows it in a moment." />
        <p className="border-t pt-3 text-[13px] text-muted-foreground">{one.lastMailAt ? `Last message: ${formatDateTime(one.lastMailAt)}.` : one.lastTestBackAt ? `Nobody has written to ${address} yet: only a test came.` : 'No message came to it yet.'}</p>
      </CardContent>
    </Card>
  );
}

/** What is missing for mail to the address to arrive, or what is not known. */
function whyWaits(one: SupportAddress, linked: LinkedChannel): string {
  const { name, state, providerTakes, testConnection, problems } = one.receivingDomain;
  if (testConnection) return `${forTests(name)} Then add an address there.`;
  if (state === 'lost') return `The MX record of ${name} is not as it was any more.`;
  if (state === 'pending') return `The MX record of ${name} is not found yet.${providerTakes === false ? ' The mail provider does not take its mail either, and that comes first.' : ''}`;
  if (providerTakes === false) return `The mail provider does not take the mail of ${name}.`;
  if (isRefusing(one) && !isUnreadable(one)) return 'The last test was refused, and what a mailbox forwards would be too. The test on this page says why.';
  if (receives(one.receivingDomain, wasSeen(one)) === 'yes') return 'What people write by email cannot be read at the mail provider.';
  return `${problems.includes('receiving_domain') ? `A problem is open for ${name}, and its page says which.` : `The MX record of ${name} is found, and Inlet does not know whether the mail provider takes its mail.`}${linked.testConnection ? '' : ' A test of the address tells.'}`;
}

/** SU-052, SU-062: a mailbox provider asks for a confirmation, which is an automatic message, and is let through for a day once an Admin says that it is awaited. */
function Forwarding({ database, one, linked, isAdmin }: { database: SupportDatabase; one: SupportAddress; linked: LinkedChannel; isAdmin: boolean }) {
  const now = useClock();
  const { keep, look } = useKept(database.id);
  const { receivingDomain: domain } = one;
  const unreadable = isUnreadable(one);
  const stands = receives(domain, wasSeen(one));
  // What is forwarded to an address that does not receive is lost: until it does, nothing here says how.
  const waits = unreadable || stands !== 'yes' || isRefusing(one);
  const isOpen = Date.parse(one.automaticMailUntil) > now;
  const open = useAct({
    mutationFn: () => channelApi.changeAddress(database.id, one.id, { forwarding: true }),
    onSuccess: async (saved) => {
      await keep(saved);
      // The button goes, and the way to what it lets through stands above it.
      focusNext(onceDrawn('[data-testid="confirmation-window"] a'));
    },
    onError: (error) => (error instanceof ApiError && error.status !== 404 ? undefined : look()),
  });
  return (
    <Card data-testid="address-forwarding">
      <CardHeader>
        <CardTitle>Forward your mailbox to it</CardTitle>
        <CardDescription>People then go on writing to the address they know, such as support@example.com, and nothing changes for them.{waits ? '' : ' Without a mailbox, give them this address instead.'}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {/* Always there, so that its end is read aloud too. */}
        <div role="status" data-testid="forwarding-waits" className={waits ? undefined : 'sr-only'}>
          {waits ? (
            <Note
              {...(linked.name === null
                ? {}
                : {
                    action: (
                      <Button variant="outline" size="sm" className="max-w-full" asChild>
                        <EmailLink to={linked.emailDatabaseId} search={domain.testConnection ? onDomain('new-receiving-domain') : unreadable ? 'tab=delivery&panel=health' : onDomain(domain.id)} className="">
                          <span className="truncate">{domain.testConnection ? 'Add a receiving domain' : unreadable ? 'See what the provider says' : `Open ${domain.name}`}</span>
                        </EmailLink>
                      </Button>
                    ),
                  })}
            >
              <p className="font-medium">{stands === 'unknown' ? 'Wait: it is not known yet whether mail to it arrives.' : `Wait: mail to it does not arrive ${stands === 'yes' || domain.state === 'lost' ? 'now' : 'yet'}.`}</p>
              <p>
                {whyWaits(one, linked)}
                {linked.name === null ? ' You cannot open the email database, where it is seen to. Ask an Admin of the project.' : ''}
              </p>
              <p>How to forward your mailbox shows here once mail to this address arrives. What is forwarded before that may be lost.</p>
            </Note>
          ) : null}
        </div>
        {waits ? null : (
          <ol className="list-decimal space-y-3 pl-5 marker:text-muted-foreground">
            <li>
              <div className="space-y-1.5">
                <p>In the settings of your mailbox, look for Forwarding, and give it this address:</p>
                <CopyLine value={one.address} label="the support address" />
              </div>
            </li>
            <li>
              <div className="space-y-2">
                <p>Many mailbox providers send a confirmation to it first, with a code or a link.</p>
                <div data-testid="confirmation-window" role="status">
                  {isOpen ? (
                    <State tone="good">
                      It opens a conversation in the Inbox. <Link className="font-medium underline underline-offset-4" to="?tab=inbox">Open the Inbox</Link>
                    </State>
                  ) : (
                    <State tone="warn">
                      It is an automatic message, and goes to Filtered now. <Link className="font-medium underline underline-offset-4" to="?tab=inbox&view=filtered">Open Filtered</Link>
                    </State>
                  )}
                </div>
                {isOpen ? <p className="text-[13px] text-muted-foreground">Until {formatDateTime(one.automaticMailUntil)}. Automatic messages go to Filtered after that.</p> : null}
                {!isOpen && isAdmin ? (
                  <div className="space-y-1.5">
                    <Button size="sm" variant="outline" disabled={open.isPending} onClick={() => open.mutate()}>
                      {open.isPending ? 'One moment' : 'Set up forwarding'}
                    </Button>
                    <p className="text-[13px] text-muted-foreground">For 24 hours, automatic messages to this address then open conversations, so that you see the confirmation.</p>
                  </div>
                ) : null}
                <ActProblem error={isOpen ? null : open.error} lost="No answer came. If it was done, this page shows it in a moment. Otherwise, press again." />
              </div>
            </li>
            <li>Write to your mailbox from another address of yours, and see that a conversation opens. The test on this page proves the address, and not the forwarding.</li>
          </ol>
        )}
        <p className="border-t pt-3 text-[13px] text-muted-foreground">Your replies come from {linked.sender.fromAddress}, and not from the mailbox that forwards.</p>
      </CardContent>
    </Card>
  );
}

function Details({ database, one, isAdmin }: { database: SupportDatabase; one: SupportAddress; isAdmin: boolean }) {
  const { keep, look } = useKept(database.id);
  const tags = useTags(database.id);
  const { draft, edit, sending, reset } = useEdits({ name: one.name, tagIds: one.tagIds });
  const name = draft.name.trim();
  const change = { ...(name === one.name ? {} : { name }), ...(sameTags(draft.tagIds, one.tagIds) ? {} : { tagIds: draft.tagIds }) };
  const dirty = Object.keys(change).length > 0;
  const save = useAct({
    mutationFn: () => channelApi.changeAddress(database.id, one.id, change),
    onMutate: sending,
    onSuccess: async (saved) => {
      await keep(saved);
      reset();
      toast.success('The address is saved.');
    },
    onError: (error) => (error instanceof ApiError && error.status !== 404 ? undefined : look()),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Name and tags</CardTitle>
        <CardDescription>For your team. The tags are put on each conversation that begins at this address.</CardDescription>
      </CardHeader>
      <CardContent>
        <AskBeforeLeaving when={dirty && isAdmin} lost="What you changed of this address is not saved." />
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Name">{(id) => <Input id={id} value={draft.name} required maxLength={NAME_MAX} disabled={!isAdmin} onChange={(event) => edit({ name: event.target.value })} />}</Field>
          {tags.data?.length === 0 ? <p className="text-[13px] text-muted-foreground">There are no tags yet. They are made in Settings, Replies.</p> : <TagChoice legend="Tags" tags={tags.data ?? []} chosen={draft.tagIds} disabled={!isAdmin} onChange={(tagIds) => edit({ tagIds })} />}
          <ActProblem error={save.error} />
          {isAdmin ? (
            <Button type="submit" size="sm" disabled={save.isPending || !dirty || name === ''}>
              Save
            </Button>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

function DeleteAddress({ database, one }: { database: SupportDatabase; one: SupportAddress }) {
  const { go } = usePlace();
  const queryClient = useQueryClient();
  const { look } = useKept(database.id);
  const [open, setOpen] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const remove = useAct({
    mutationFn: () => channelApi.deleteAddress(database.id, one.id),
    onSuccess: async () => {
      toast.success(`${one.address} is deleted.`);
      if (here.current) {
        go({ open: null }, { replace: true, settled: true });
        focusNext(onceDrawn('[data-testid="support-addresses"] button'));
      }
      await queryClient.cancelQueries({ queryKey: addressesKey(database.id) });
      queryClient.setQueryData<SupportAddress[]>(addressesKey(database.id), (all) => all?.filter(({ id }) => id !== one.id));
    },
    onError: (error) => (error instanceof ApiError && error.status !== 404 ? undefined : look()),
  });
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this address</CardTitle>
        <CardDescription>What is sent to it afterwards is deleted unread, and counted. Its conversations stay.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => remove.isBusy() || (remove.reset(), setOpen(next))}
          title={`Delete ${one.address}?`}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={<p>Nobody receives what people write to it any more. A mailbox that forwards to it goes on forwarding: end it there first.</p>}
        >
          <ActProblem error={remove.error} lost="No answer came, so it may be deleted already. The page behind shows what is." />
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}
