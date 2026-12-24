import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BanIcon, FileUpIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { emailApi, type EmailSource, type SuppressionReason } from '@/lib/email';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Problem } from '@/components/page-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { Choice, ContactLink, errorText, ExportMenu, Failed, Field, Pager, peopleKey, reasonOptions, REASONS, SOURCE_WORDS, useAct, useKept, usePages, usePeople, usePlace, useRefresh } from './parts';

const PAGE = 50;

/** EM-050 to EM-057: every address that must not be written to, with why, and the acts of a team on them. */
export function SuppressionsPanel() {
  const { database, canEdit, isAdmin } = usePeople();
  const { params, go, to } = usePlace();
  const [search, setSearch] = useKept('suppressions-search', '');
  const [typed, setTyped] = useState(search);
  const [adding, setAdding] = useState(false);
  const [lifting, setLifting] = useState(false);
  const wanted = params.get('reason');
  const reason = wanted !== null && wanted in REASONS ? (wanted as SuppressionReason) : undefined;

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(typed.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [typed]);

  const pages = usePages('suppressions', `${reason ?? ''}:${search}`);
  const found = useQuery({
    queryKey: peopleKey(database.id, 'suppressions', reason, search, pages.cursor),
    queryFn: () => emailApi.searchSuppressions(database.id, { ...(search ? { search } : {}), ...(reason ? { reason } : {}), cursor: pages.cursor }),
    placeholderData: keepPreviousData,
  });
  const rows = found.data?.suppressions ?? [];
  const filtered = search !== '' || reason !== undefined;
  // Counted with the first page only.
  const byHashOnly = found.data?.byHashOnly ?? 0;

  return (
    <div className="space-y-4">
      <p className="max-w-[84ch] text-sm text-muted-foreground">Addresses you must not write to, whatever the list. Bounces and complaints are added by themselves, and the strongest reason of an address decides what still reaches it.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Input className="w-full sm:w-72" type="search" maxLength={254} placeholder="Any part of an address" aria-label="Search suppressions" value={typed} onChange={(event) => setTyped(event.target.value)} />
        <select className="select-native h-9 max-sm:w-full" aria-label="Reason" value={reason ?? ''} onChange={(event) => go({ reason: event.target.value })}>
          <option value="">Any reason</option>
          {reasonOptions.map(([one, { label }]) => (
            <option key={one} value={one}>
              {label}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-2 sm:ml-auto">
          <Button variant="ghost" size="sm" className="max-sm:order-last" asChild>
            <Link to={to({ open: 'imports' })}>Past imports</Link>
          </Button>
          {canEdit ? (
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ open: 'import' })}>
                <FileUpIcon />
                Import a CSV
              </Link>
            </Button>
          ) : null}
          <ExportMenu what="suppressions" without={filtered && 'The file holds every suppression, and who left which list, whatever the search and the reason above.'} />
          {canEdit ? (
            <Button size="sm" className="max-sm:order-first" onClick={() => setAdding(true)}>
              <PlusIcon />
              Suppress an address
            </Button>
          ) : null}
        </div>
      </div>

      <div role="status" className="empty:absolute">
        {found.data?.total === 0 && !found.error ? (
          <EmptyState
            {...(filtered ? {} : { icon: <BanIcon /> })}
            title={filtered ? 'No suppression matches' : 'Nobody is suppressed'}
            description={filtered ? 'Nothing for that part of an address and that reason is in force.' : 'Coming from another tool? Import the addresses that bounced, complained or left there before you write to anyone.'}
          />
        ) : null}
      </div>
      {found.error ? (
        <Failed error={found.error} retry={found.refetch} />
      ) : !found.data ? (
        <Skeleton className="h-64" />
      ) : found.data.total === 0 ? null : (
        <Card className={cn(found.isPlaceholderData && 'opacity-60')} aria-busy={found.isPlaceholderData}>
          <Table>
            <caption className="sr-only">Suppressions, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Address</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Note</TableHead>
                <TableHead>Came from</TableHead>
                <TableHead>Since</TableHead>
                <TableHead>
                  <span className="sr-only">Lift</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((one) => (
                <TableRow key={`${one.address}-${one.reason}`} data-testid="suppression-row">
                  <TableCell className="min-w-52 max-w-sm truncate font-medium">{one.contactId ? <ContactLink id={one.contactId}>{one.address}</ContactLink> : one.address}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {REASONS[one.reason].label} {one.inForce ? null : <Badge variant="outline">a stronger one applies</Badge>}
                  </TableCell>
                  <TableCell className="min-w-40 max-w-xs whitespace-normal break-words text-[13px]">{one.note ?? '—'}</TableCell>
                  <TableCell className="whitespace-nowrap">{SOURCE_WORDS[one.source]}</TableCell>
                  <TableCell className="numeric whitespace-nowrap text-muted-foreground">{formatDateTime(one.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <LiftButton address={one.address} reason={one.reason} source={one.source} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={rows.length} total={found.data.total} next={found.data.nextCursor} noun="suppressions" busy={found.isPlaceholderData} />
        </Card>
      )}
      {byHashOnly > 0 ? (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          {pluralize(byHashOnly, 'more address', 'more addresses')} {byHashOnly === 1 ? 'receives' : 'receive'} nothing and cannot be listed: they were erased, or your provider refuses them and you never wrote to them. Only a fingerprint of each is kept.
          {isAdmin ? (
            <Button variant="outline" size="sm" onClick={() => setLifting(true)}>
              Lift one by its address
            </Button>
          ) : null}
        </p>
      ) : null}
      {lifting ? <LiftByAddress onClose={() => setLifting(false)} /> : null}
      {adding ? <AddSuppressionDialog onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

/** EM-055. `address`: of the contact on screen. */
export function AddSuppressionDialog({ address: given, onClose }: { address?: string; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const [address, setAddress] = useState(given ?? '');
  const [reason, setReason] = useState<'manual' | 'unsubscribed_all'>('manual');
  const [note, setNote] = useState('');
  const add = useAct({
    mutationFn: () => emailApi.addSuppression(database.id, { address: address.trim(), reason, ...(note.trim() ? { note: note.trim() } : {}) }),
    onSuccess: async ({ added }) => {
      await refresh();
      toast.success(added ? 'Address suppressed.' : 'It was suppressed for this reason already.');
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{given ? `Stop writing to ${given}` : 'Suppress an address'}</DialogTitle>
          <DialogDescription>It need not be a contact, and it stays suppressed if the contact is deleted.</DialogDescription>
        </DialogHeader>
        <form
          id="add-suppression"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate();
          }}
        >
          {given ? null : (
            <Field label="Address">{(id) => <Input id={id} type="text" inputMode="email" autoComplete="off" spellCheck={false} required maxLength={254} value={address} onChange={(event) => setAddress(event.target.value)} />}</Field>
          )}
          <RadioGroup aria-label="Why" value={reason} onValueChange={(value) => setReason(value as typeof reason)}>
            <Choice value="manual" label="Your team decided" explains="Everything stops but critical messages. No subscription changes, and an Admin can lift it." />
            <Choice value="unsubscribed_all" label="They asked to leave everything" explains="Every subscription ends. Receipts and the like still reach them, and only they can come back." />
          </RadioGroup>
          <Field label="Note (optional)" hint="Why, for your team.">
            {(id, hint) => <Textarea id={id} rows={2} className="min-h-0" maxLength={1000} aria-describedby={hint} value={note} onChange={(event) => setNote(event.target.value)} />}
          </Field>
          <Problem>{add.error ? errorText(add.error) : null}</Problem>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="add-suppression" variant="destructive" disabled={add.isPending || address.trim() === ''}>
            {given ? 'Stop writing to them' : 'Suppress the address'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const LIFTING: Record<Exclude<SuppressionReason, 'unsubscribed_all'>, string> = {
  hard_bounce: 'This address does not exist, or refused mail for good. Writing to it again harms the delivery of all your other mail, unless you know that its mailbox was repaired.',
  complaint: 'This person reported one of your messages as spam. Writing to them again harms the delivery of all your other mail, and probably annoys them, unless they asked you to.',
  manual: 'Your team stopped writing to this address. Messages can reach it again.',
};

/** EM-055: an Admin lifts one reason. Only the person takes back leaving everything (EM-043). */
export function LiftButton({ address, reason, source }: { address: string; reason: SuppressionReason; source: EmailSource }) {
  const { database, isAdmin } = usePeople();
  const refresh = useRefresh();
  const [open, setOpen] = useState(false);
  const grave = reason === 'hard_bounce' || reason === 'complaint';
  // What came from the provider's list comes back from it, unless it is removed there.
  const [atProvider, setAtProvider] = useState(source === 'provider');
  const lift = useAct({
    mutationFn: () => emailApi.liftSuppression(database.id, { address, reason, ...(grave ? { confirm: address, atProvider } : {}) }),
    onSuccess: async ({ inForce }) => {
      setOpen(false);
      await refresh();
      toast.success(inForce ? `Lifted. The address stays suppressed: ${REASONS[inForce].label.toLowerCase()}.` : 'Lifted. This address can be written to again.');
    },
  });
  if (reason === 'unsubscribed_all') return <span className="whitespace-nowrap text-[13px] text-muted-foreground">Only they can come back</span>;
  if (!isAdmin) return null;
  return (
    <>
      <Button variant="outline" size="sm" aria-label={`Lift ${REASONS[reason].label.toLowerCase()} for ${address}`} onClick={() => setOpen(true)}>
        Lift
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => (lift.reset(), setOpen(next))}
        title={`Lift “${REASONS[reason].label.toLowerCase()}”?`}
        confirmLabel="Lift the suppression"
        pendingLabel="Lifting"
        pending={lift.isPending}
        onConfirm={() => lift.mutate()}
        {...(grave ? { confirmText: address } : {})}
        description={
          <>
            <p className="break-words">
              For <span className="text-foreground">{address}</span>. {LIFTING[reason]}
            </p>
            <p>No subscription changes: whoever left a list has still left it. If the address has another reason, that one applies.</p>
          </>
        }
      >
        {grave ? <AtProvider checked={atProvider} onChange={setAtProvider} /> : null}
        <Problem>{lift.error ? errorText(lift.error) : null}</Problem>
      </ConfirmDialog>
    </>
  );
}

/** EM-055, EM-236: Inlet writes to the provider's own list on this request only. */
function AtProvider({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id="lift-at-provider" className="mt-0.5" checked={checked} aria-describedby="lift-at-provider-hint" onCheckedChange={(on) => onChange(on === true)} />
      <div className="space-y-0.5">
        <Label htmlFor="lift-at-provider">Also remove it from your mail provider’s own list</Label>
        <p id="lift-at-provider-hint" className="text-[13px] text-muted-foreground">
          That list counts for every application of the account. While the address is on it, the provider refuses it whatever is lifted here.
        </p>
      </div>
    </div>
  );
}

/** For those of whom only a hash is kept (EM-057): the address has to be given, since nobody can read it here. */
function LiftByAddress({ onClose }: { onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const [address, setAddress] = useState('');
  const [reason, setReason] = useState<Exclude<SuppressionReason, 'unsubscribed_all'>>('hard_bounce');
  const [atProvider, setAtProvider] = useState(false);
  const grave = reason !== 'manual';
  const lift = useAct({
    mutationFn: () => emailApi.liftSuppression(database.id, { address: address.trim(), reason, ...(grave ? { confirm: address.trim(), atProvider } : {}) }),
    onSuccess: async ({ inForce }) => {
      await refresh();
      toast.success(inForce ? `Lifted. The address stays suppressed: ${REASONS[inForce].label.toLowerCase()}.` : 'Lifted. This address can be written to again.');
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Lift a suppression by its address</DialogTitle>
          <DialogDescription>For somebody you erased, or whom your provider’s list holds: Inlet keeps only a fingerprint of the address, and recognises it when you type it.</DialogDescription>
        </DialogHeader>
        <form
          id="lift-by-address"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            lift.mutate();
          }}
        >
          <Field label="Address">{(id) => <Input id={id} type="text" inputMode="email" autoComplete="off" spellCheck={false} maxLength={254} value={address} onChange={(event) => setAddress(event.target.value)} />}</Field>
          <Field label="Reason to lift" hint={LIFTING[reason]}>
            {(id, hint) => (
              <select id={id} className="select-native w-full" aria-describedby={hint} value={reason} onChange={(event) => setReason(event.target.value as typeof reason)}>
                {(['hard_bounce', 'complaint', 'manual'] as const).map((one) => (
                  <option key={one} value={one}>
                    {REASONS[one].label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {grave ? <AtProvider checked={atProvider} onChange={setAtProvider} /> : null}
          <Problem>{lift.error ? errorText(lift.error) : null}</Problem>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="lift-by-address" variant="destructive" disabled={lift.isPending || address.trim() === ''}>
            Lift the suppression
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
