import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PlayIcon, PlusIcon, RefreshCwIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { deliveryApi, type Domain, type Finding, type Inspection } from '@/lib/email-delivery';
import { formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, ago, DnsRecord, DOMAIN_STATES, DomainStateWords, focusTitle, Note, State, useConnections, useSenders, useWritten } from './delivery-parts';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';

const LOOK_AGAIN_MS = 5_000;

/** One sending domain (EM-240 to EM-244, EM-264): what to create, what was found, and what is still to do. */
export function DomainPage({ domainId }: { domainId: string }) {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const [deleted, setDeleted] = useState(false);
  const domain = useQuery({
    queryKey: peopleKey(database.id, 'domain', domainId),
    queryFn: () => deliveryApi.domain(database.id, domainId),
    enabled: !deleted,
    // Inlet looks at the DNS by itself; the page follows what it finds while something is awaited.
    refetchInterval: (query) => (query.state.data && query.state.data.state === 'verified' && query.state.data.readyForBulk && !query.state.data.paused ? 60_000 : LOOK_AGAIN_MS),
  });
  const connections = useConnections();
  const senders = useSenders();
  if (!domain.data && domain.error)
    return (
      <div className="space-y-4">
        <ViewHeader back="Domains and senders" title="Domain" />
        <Failed error={domain.error} retry={domain.refetch} />
      </div>
    );
  if (!domain.data) return <Skeleton className="h-64" />;
  const one = domain.data;
  const via = connections.data?.find(({ id }) => id === one.connectionId);
  const verified = one.state === 'verified';
  const hasSender = (senders.data ?? []).some(({ fromAddress, sample }) => !sample && fromAddress.toLowerCase().endsWith(`@${one.name}`));
  const found = one.records.filter((record) => record.verified === true);
  const missing = one.records.filter((record) => record.verified !== true);
  const dmarc = one.dns?.proposedDmarc ?? null;
  const zone = one.dns?.zone ?? null;
  // "DKIM, 2 of 3": each has a name of its own. The first of a kind says what the kind is for.
  const drawn = (record: Domain['records'][number]) => {
    const alike = one.records.filter(({ purpose }) => purpose === record.purpose);
    const at = alike.indexOf(record);
    return (
      <DnsRecord
        key={`${record.type} ${record.name} ${record.value}`}
        record={record}
        priority={record.priority}
        title={alike.length > 1 ? `${record.purpose}, ${at + 1} of ${alike.length}` : record.purpose}
        explains={at === 0 ? purposeOf(record.purpose, one.dns) : undefined}
        state={record.verified === null ? null : <State tone={record.verified ? 'good' : 'waiting'}>{record.verified ? 'Found' : 'Not found yet'}</State>}
      />
    );
  };
  return (
    <div className="space-y-5" data-testid="domain-page">
      <ViewHeader back="Domains and senders" title={<span className="break-all">{one.name}</span>} meta={<><DomainStateWords domain={one} />{via ? <span>on {via.name}</span> : null}</>} actions={canEdit ? <CheckButton domain={one} /> : undefined} />
      <Announced domain={one} />
      {one.paused ? <Paused domain={one} paused={one.paused} /> : null}
      <Card>
        <CardHeader>
          <CardTitle>{verified ? 'You can send from it' : one.howToVerify ? 'Verify it at your provider' : 'Create these records at your DNS provider'}</CardTitle>
          <CardDescription>
            {verified
              ? one.readyForBulk
                ? 'The provider has verified it, and SPF, DKIM and DMARC pass. It is ready for bulk mail.'
                : one.readyForBulk === null
                  ? 'The provider has verified it. Its public records could not be looked up, so nothing is claimed about bulk mail.'
                  : 'The provider has verified it. For bulk mail, large mailbox providers also want what is still to do below.'
              : one.howToVerify
                ? 'This credential may not manage domains, so Inlet cannot show their records. The first message the provider takes from it proves it here too.'
                : `That is where ${zone ?? 'the domain'} was bought, or where its site is managed. Open the DNS records of ${zone ?? 'the domain'} there, and add each one below. If it asks for a TTL, leave what it proposes.`}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {one.reason ? <Note tone={verified ? 'plain' : 'warn'}>{one.reason}</Note> : null}
          {one.howToVerify ? <Note tone="plain">{one.howToVerify}</Note> : null}
          {!verified && one.records.length > 0 ? (
            <>
              <p className="max-w-[84ch] text-sm">
                <span className="font-medium">Which name to paste?</span>{' '}
                {one.records.some(({ relativeName }) => relativeName !== null)
                  ? 'Some providers add the domain to the name you type. If yours does, paste the short name, otherwise the whole one.'
                  : 'The whole one, unless your provider adds the domain to the name you type. Then leave the domain off its end.'}
              </p>
              <details className="text-[13px]">
                <summary className="text-muted-foreground">Still not found after an hour? What usually goes wrong</summary>
                <ul className="mt-2 max-w-[84ch] list-disc space-y-1 pl-5">
                  <li className="break-words">The name ends with the domain twice, as in {one.records[0]!.name}.{zone ?? one.name}. Paste the short name instead.</li>
                  <li>The value of a CNAME or an MX got your domain added to its end. Put a dot after the value.</li>
                  <li>The record goes through a proxy. At Cloudflare, choose “DNS only” for it.</li>
                  {zone && zone !== one.name ? <li>It was created in a zone of its own for {one.name}, and the one in use is that of {zone}.</li> : null}
                </ul>
              </details>
            </>
          ) : null}
          <p className="text-[13px] text-muted-foreground">
            {!verified && one.records.length > 0 ? `${found.length} of the ${one.records.length} your mail provider asks for ${found.length === 1 ? 'is' : 'are'} found. ` : ''}
            {one.lastCheckAt ? `Looked at ${ago(one.lastCheckAt)}. ` : ''}
            {new Date(one.nextCheckAt) > new Date() ? `Inlet looks again by itself on ${formatDateTime(one.nextCheckAt)}.` : 'Inlet is about to look again.'}
            {verified ? '' : ' Records can take from a minute to a day to be known everywhere, so you can leave this page.'}
          </p>
          {verified && canEdit && senders.data && !hasSender ? (
            <Button size="sm" asChild>
              <Link to={to({ open: 'new-sender' })}>
                <PlusIcon />
                Create a sender on it
              </Link>
            </Button>
          ) : null}
        </CardContent>
        {missing.length > 0 || dmarc || found.length > 0 ? (
          <div className="divide-y border-t">
            {missing.map(drawn)}
            {/* The provider does not ask for it, and it is created in the same place at the same time. */}
            {dmarc ? <DnsRecord record={dmarc} title="DMARC, recommended" explains={DMARC_PROPOSED} state={<State tone="waiting">Not found yet</State>} /> : null}
            {found.length > 0 ? (
              <details>
                <summary className="px-5 py-3.5 text-sm font-medium">
                  {found.length === one.records.length ? (found.length === 1 ? 'The record your provider asked for, found' : `The ${found.length} records your provider asked for, all found`) : `${found.length} found already`}
                </summary>
                <div className="divide-y border-t">{found.map(drawn)}</div>
              </details>
            ) : null}
          </div>
        ) : null}
      </Card>
      {one.dns ? <PublicDns inspection={one.dns} title="What public DNS says" proposedAbove /> : null}
      {canEdit && (one.suggestedReturnPath || one.returnPath) ? <ReturnPath domain={one} /> : null}
      {canEdit ? <DeleteDomain domain={one} onDeleted={() => setDeleted(true)} /> : null}
    </div>
  );
}

const DMARC_PROPOSED = 'It tells mailbox providers what to do with mail that claims to be from you and is not. There is none yet. This one asks them to refuse nothing, and large providers want one of whoever writes to many people. Once all your own mail passes, change p=none to p=quarantine.';
/** What a record of the provider is for, in the words of the inspection (EM-242). */
const purposeOf = (purpose: string, dns: Inspection | null) => {
  const check = /dkim/i.test(purpose) ? 'dkim' : /spf/i.test(purpose) ? 'spf' : /return/i.test(purpose) ? 'return_path' : null;
  return dns?.findings.find((finding) => finding.check === check)?.purpose;
};

/** A change that happens while one waits is said, and not only drawn. */
function Announced({ domain }: { domain: Domain }) {
  const before = useRef(domain.state);
  const [said, setSaid] = useState('');
  useEffect(() => {
    if (before.current !== domain.state) setSaid(`${domain.name}: ${DOMAIN_STATES[domain.state].words}.`);
    before.current = domain.state;
  }, [domain.state]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

function CheckButton({ domain }: { domain: Domain }) {
  const { database } = usePeople();
  const written = useWritten();
  const check = useAct({
    mutationFn: () => deliveryApi.domainAct(database.id, domain.id, 'check'),
    onSuccess: async (answer) => {
      await written('domain', answer);
      toast.success(answer.state === 'verified' ? (answer.readyForBulk ? 'Verified, and ready for bulk mail.' : 'Verified.') : 'Not everything is there yet. The page shows what was found.');
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'The check did not complete. Try again.'),
  });
  return (
    <Button variant="outline" size="sm" disabled={check.isPending} onClick={() => check.mutate()}>
      <RefreshCwIcon />
      {check.isPending ? 'Looking' : 'Check now'}
    </Button>
  );
}

/** EM-211, EM-264. */
function Paused({ domain, paused }: { domain: Domain; paused: NonNullable<Domain['paused']> }) {
  const { database, canEdit } = usePeople();
  const written = useWritten();
  const resume = useAct({
    mutationFn: () => deliveryApi.domainAct(database.id, domain.id, 'resume'),
    onSuccess: async (answer) => {
      focusTitle();
      await written('domain', answer);
      toast.success('Resumed. What waited leaves now.');
    },
  });
  const all = paused.streams === 'all';
  return (
    <Note
      action={
        canEdit ? (
          <Button size="sm" disabled={resume.isPending} onClick={() => resume.mutate()}>
            <PlayIcon />
            Resume
          </Button>
        ) : undefined
      }
    >
      <p className="font-medium">{all ? 'Nothing leaves from this domain: the provider refuses it.' : 'Marketing and service messages from this domain wait: receivers refuse its mail because it is not authenticated. Transactional messages go on.'}</p>
      <p>{paused.reason}</p>
      <p className="text-[13px] text-muted-foreground">
        Since {formatDateTime(paused.since)}. {all ? `It ends when a check finds the domain verified again${paused.until ? `, or when the message tried after ${formatDateTime(paused.until)} is taken` : ''}.` : 'It ends when a check finds SPF, DKIM and DMARC right.'} You can also resume it now. If the cause is
        still there, the next refusal pauses it again. Nobody was suppressed for these refusals.
      </p>
      <ActProblem error={resume.error} />
    </Note>
  );
}

// --- What public DNS says -----------------------------------------------------------

const CHECK_WORDS: Record<Finding['check'], string> = { dkim: 'DKIM', spf: 'SPF', dmarc: 'DMARC', return_path: 'Return path', bimi: 'BIMI, optional' };
const STATUS: Record<Finding['status'], { tone: 'good' | 'bad' | 'warn' | 'waiting'; words: string }> = {
  pass: { tone: 'good', words: 'Right' },
  fail: { tone: 'bad', words: 'Wrong' },
  missing: { tone: 'warn', words: 'Missing' },
  unknown: { tone: 'waiting', words: 'Could not be told' },
};
const ORDER: Finding['check'][] = ['dkim', 'spf', 'dmarc', 'return_path', 'bimi'];

/** EM-242, EM-273: each record raw, judged, and explained in a sentence. */
export function PublicDns({ inspection, title, proposedAbove = false }: { inspection: Inspection; title: string; /** The DMARC record that is missing is shown with the others to create. */ proposedAbove?: boolean }) {
  const findings = ORDER.flatMap((check) => inspection.findings.filter((finding) => finding.check === check));
  const { aligned, proposedDmarc } = inspection;
  const proves = [aligned.dkim ? 'DKIM' : null, aligned.spf ? 'SPF' : null].filter(Boolean).join(' and ');
  return (
    <Card data-testid="public-dns">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>{title}</CardTitle>
          <CardDescription>What any mail server that receives your messages can read about {inspection.domain}.</CardDescription>
        </div>
        <p className="numeric text-sm">
          <span className="font-semibold">{inspection.score}</span> of 100{inspection.partial ? ', and one line could not be judged' : ''}
        </p>
      </CardHeader>
      <ul className="divide-y border-t text-sm">
        {findings.map((finding) => {
          // An optional record that is not there is nothing to correct.
          const { tone, words } = finding.check === 'bimi' && finding.status === 'missing' ? { tone: 'waiting' as const, words: 'None' } : STATUS[finding.status];
          return (
            <li key={finding.check} data-testid={`finding-${finding.check}`} className="grid grid-cols-1 gap-x-6 gap-y-1.5 px-5 py-3.5 md:grid-cols-[9rem_minmax(0,1fr)]">
              <div className="flex items-baseline justify-between gap-3 md:block md:space-y-1">
                <p className="font-medium">{CHECK_WORDS[finding.check]}</p>
                <State tone={tone} className="text-[13px]">
                  {words}
                </State>
              </div>
              <div className="min-w-0 space-y-1.5">
                <p className="max-w-[84ch] break-words">{finding.message}</p>
                <p className="max-w-[84ch] text-[13px] text-muted-foreground">{finding.purpose}</p>
                {finding.records.length > 0 ? (
                  <details className="text-[13px]">
                    <summary className="text-muted-foreground">As published at {finding.name}</summary>
                    {finding.records.map((record, index) => (
                      <code key={index} className="mt-1.5 block break-all rounded-md border bg-rail px-2.5 py-1.5 font-mono text-xs">
                        {record}
                      </code>
                    ))}
                  </details>
                ) : null}
              </div>
            </li>
          );
        })}
        <li className="grid grid-cols-1 gap-x-6 gap-y-1.5 px-5 py-3.5 md:grid-cols-[9rem_minmax(0,1fr)]">
          <p className="font-medium">Alignment</p>
          <p className="max-w-[84ch]">
            {proves ? `${proves} ${aligned.dkim && aligned.spf ? 'prove' : 'proves'} the very domain your readers see in the From address, as DMARC asks of at least one of them.` : 'Neither SPF nor DKIM proves the domain your readers see in the From address, and DMARC asks it of one of them.'}
          </p>
        </li>
      </ul>
      {proposedDmarc && !proposedAbove ? (
        <div className="border-t">
          <DnsRecord record={proposedDmarc} title="DMARC, proposed" explains={DMARC_PROPOSED} />
        </div>
      ) : null}
    </Card>
  );
}

// --- Return path, deletion ----------------------------------------------------------------

/** EM-287. */
function ReturnPath({ domain }: { domain: Domain }) {
  const { database } = usePeople();
  const written = useWritten();
  const set = useAct({
    mutationFn: (host: string | null) => deliveryApi.setReturnPath(database.id, domain.id, host),
    onSuccess: async (answer) => {
      await written('domain', answer);
      toast.success(answer.returnPath ? 'Set. Create its records above.' : 'The provider’s own return path is used again.');
    },
  });
  const chosen = domain.returnPath === `bounce.${domain.name}`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Return path</CardTitle>
        <CardDescription>The host bounces go to. One under your domain lets SPF speak for you, beside DKIM. It must serve nothing else.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="break-words">
          {domain.returnPath ? (
            <>
              Bounces go to <code className="font-mono text-[12.5px]">{domain.returnPath}</code>.
            </>
          ) : (
            'Bounces go to a host of the provider. Mail is delivered all the same.'
          )}
        </p>
        {/* It is taken back when it was chosen here. Another may be the provider's demand. */}
        {!domain.returnPath || chosen ? (
          <Button variant="outline" size="sm" className="h-auto max-w-full whitespace-normal py-1.5 text-left" disabled={set.isPending} onClick={() => set.mutate(chosen ? null : domain.suggestedReturnPath)}>
            {chosen ? 'Use the provider’s own again' : `Use ${domain.suggestedReturnPath}`}
          </Button>
        ) : null}
        <ActProblem error={set.error} />
      </CardContent>
    </Card>
  );
}

/** EM-006: forgotten here alone. */
function DeleteDomain({ domain, onDeleted }: { domain: Domain; onDeleted: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const written = useWritten();
  const [open, setOpen] = useState(false);
  const remove = useAct({
    mutationFn: () => deliveryApi.deleteDomain(database.id, domain.id),
    onSuccess: async () => {
      onDeleted();
      go({ open: null }, { settled: true });
      toast.success(`${domain.name} is forgotten here. It remains at your provider.`);
      await written('domain-deleted');
    },
  });
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this domain</CardTitle>
        <CardDescription>Inlet forgets it. The provider keeps it, since other applications of the account may send with it.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => (remove.reset(), setOpen(next))}
          title={`Delete ${domain.name}?`}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={<p>Nothing can be sent from it any more. It remains at the provider with its DNS records: delete it there too if nothing else uses it.</p>}
        >
          <ActProblem error={remove.error} />
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}

// --- Any domain -------------------------------------------------------------------------------

/** EM-273. A Viewer may use it. */
export function InspectDomain() {
  const { database } = usePeople();
  const [name, setName] = useState('');
  const [selectors, setSelectors] = useState('');
  const inspect = useAct({
    mutationFn: () => {
      const given = selectors.split(/[\s,]+/).filter(Boolean);
      return deliveryApi.inspect(database.id, { domain: name.trim(), ...(given.length > 0 ? { selectors: given } : {}) });
    },
  });
  return (
    <div className="space-y-5">
      <ViewHeader back="Domains and senders" title="Inspect a domain" />
      <Card>
        <CardHeader>
          <CardTitle>Whose mail records do you want to read?</CardTitle>
          <CardDescription>Yours or anybody’s. Inlet reads public DNS and sends nothing to the domain itself.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid max-w-4xl grid-cols-1 items-start gap-4 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              inspect.mutate();
            }}
          >
            <Field label="Domain">{(id) => <Input id={id} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="example.com" value={name} onChange={(event) => setName(event.target.value)} />}</Field>
            <Field label="DKIM selectors (optional)" hint="A DKIM key is found only by its selector: the s= in the DKIM-Signature of a message. Those of your own domains are tried already.">
              {(id, hint) => <Input id={id} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="google, s1" aria-describedby={hint} value={selectors} onChange={(event) => setSelectors(event.target.value)} />}
            </Field>
            <div className="sm:col-span-2">
              <Button type="submit" disabled={inspect.isPending || name.trim() === ''}>
                {inspect.isPending ? 'Looking' : 'Inspect'}
              </Button>
            </div>
          </form>
          <ActProblem error={inspect.error} />
        </CardContent>
      </Card>
      <div role="status">{inspect.data ? <PublicDns inspection={inspect.data} title={`What public DNS says of ${inspect.data.domain}`} /> : null}</div>
    </div>
  );
}
