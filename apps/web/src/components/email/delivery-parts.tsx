import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CirclePauseIcon, CopyIcon, TriangleAlertIcon, type LucideIcon } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { deliveryApi, type Connection, type DnsName, type Domain, type DomainState, type Resource, type Stream } from '@/lib/email-delivery';
import { formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';
import { CodeBlock } from '@/components/code-block';
import { Button } from '@/components/ui/button';
import { errorText, peopleKey, usePeople, usePlace } from './parts';

/** What the screens of Delivery and of its settings share: what they read, the words of each state, and what is copied to another console. */

// --- Reading ------------------------------------------------------------------

/** A Viewer may not read connections (7.2): nothing is asked for them. */
export function useConnections() {
  const { database, canEdit } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'connections'), queryFn: () => deliveryApi.connections(database.id), enabled: canEdit });
}
export function useStreams() {
  const { database, canEdit } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'streams'), queryFn: () => deliveryApi.streams(database.id), enabled: canEdit });
}
export function useProviders() {
  const { database, canEdit } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'providers'), queryFn: () => deliveryApi.providers(database.id), enabled: canEdit, staleTime: 60_000 });
}
export function useSenders() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'senders'), queryFn: () => deliveryApi.senders(database.id) });
}
const LOOK_AGAIN_MS = 10_000;
/** While one waits for its records, the list is read again: Inlet looks at the DNS by itself. */
export function useDomains() {
  const { database } = usePeople();
  return useQuery({
    queryKey: peopleKey(database.id, 'domains'),
    queryFn: () => deliveryApi.domains(database.id),
    refetchInterval: (query) => (query.state.data?.some((domain) => domain.state !== 'verified') ? LOOK_AGAIN_MS : false),
  });
}

/** After an answer that holds the thing changed: shown at once, and everything else read again. */
export function useWritten() {
  const { database } = usePeople();
  const queryClient = useQueryClient();
  return (kind: string, one?: { id: string }) => {
    if (one) queryClient.setQueryData(peopleKey(database.id, kind, one.id), one);
    return queryClient.invalidateQueries({ queryKey: peopleKey(database.id) });
  };
}

// --- Words ----------------------------------------------------------------------

export const STREAM_WORDS: Record<Stream, { name: string; what: string }> = {
  transactional: { name: 'Transactional', what: 'What one person asked for or caused: a receipt, a sign-in link, a confirmation.' },
  service: { name: 'Service', what: 'What users must know about the product they use: an outage, a change of terms.' },
  marketing: { name: 'Marketing', what: 'Newsletters and campaigns, to people who subscribed.' },
};
export const streamList = (streams: readonly Stream[]) => new Intl.ListFormat('en').format(streams.map((stream) => STREAM_WORDS[stream].name.toLowerCase()));

type Tone = 'good' | 'warn' | 'bad' | 'paused' | 'waiting';
const TONES: Record<Tone, { icon: LucideIcon; colour: string }> = {
  good: { icon: CircleCheckIcon, colour: 'text-success' },
  warn: { icon: TriangleAlertIcon, colour: 'text-warning' },
  bad: { icon: CircleAlertIcon, colour: 'text-destructive' },
  paused: { icon: CirclePauseIcon, colour: 'text-warning' },
  waiting: { icon: CircleDashedIcon, colour: 'text-muted-foreground' },
};
/** A state in words, with a mark that repeats it. */
export function State({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  const { icon: Icon, colour } = TONES[tone];
  return (
    <span className={cn('inline-flex items-start gap-1.5', className)}>
      <Icon aria-hidden="true" className={cn('mt-[0.15em] size-4 shrink-0', colour)} />
      <span>{children}</span>
    </span>
  );
}

export function ConnectionState({ connection }: { connection: Connection }) {
  if (connection.state === 'paused') return <State tone="paused">{connection.pausedBy === 'person' ? 'Paused by your team' : 'Paused by the provider'}</State>;
  if (connection.state === 'failing') return <State tone="bad">Does not work</State>;
  if (connection.test) return <State tone="good">Works, and delivers nothing</State>;
  return connection.state === 'limited' ? <State tone="warn">Works, with limits</State> : <State tone="good">Ready</State>;
}

export const DOMAIN_STATES: Record<DomainState, { tone: Tone; words: string }> = {
  pending: { tone: 'waiting', words: 'Waiting for its DNS records' },
  verified: { tone: 'good', words: 'Verified' },
  partial: { tone: 'warn', words: 'Some records are right' },
  failed: { tone: 'bad', words: 'Not verified' },
};
export function DomainStateWords({ domain }: { domain: Pick<Domain, 'state' | 'paused'> }) {
  if (domain.paused) return <State tone="paused">{domain.paused.streams === 'all' ? 'Paused: nothing leaves' : 'Marketing and service paused'}</State>;
  const { tone, words } = DOMAIN_STATES[domain.state];
  return <State tone={tone}>{words}</State>;
}

/** A day the API gives as `2026-12-24`, which has no hour and no timezone. */
export const dayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
export const ago = (time: string | null, never = 'never') => (time === null ? never : formatRelative(time));
export const percentText = (share: number | null) => (share === null ? '—' : share.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 }));

// --- Notes ------------------------------------------------------------------------

/** Something to know before going on, with what to do about it. */
export function Note({ tone = 'warn', children, action, className }: { tone?: 'warn' | 'plain' | 'bad'; children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div role="note" className={cn('flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border px-3 py-2.5 text-sm', tone === 'warn' ? 'border-warning/60 bg-warning/10' : tone === 'bad' ? 'border-destructive/50 bg-destructive/8' : 'bg-rail', className)}>
      <div className="min-w-0 max-w-[84ch] flex-1 basis-72 space-y-1.5 break-words">{children}</div>
      {action}
    </div>
  );
}

/** FD-035, said to whoever runs the server and to whoever does not. */
export function EncryptionKeyMissing({ what }: { what: string }) {
  return (
    <Note>
      <p className="font-medium">This server cannot keep a secret yet, so {what} would be refused.</p>
      <p>
        Inlet stores such secrets encrypted, with a key that only the server knows. <strong>If you run this server:</strong> make a key with the command below, set it as{' '}
        <code className="font-mono text-[12.5px]">INLET_ENCRYPTION_KEY</code>, keep a copy apart from the backups of the database, and restart Inlet.
      </p>
      <CopyLine label="the command" value="openssl rand -base64 32" />
      <p>
        <strong>If somebody else runs it:</strong> send them this page. They need a minute, and nothing you did here is lost.
      </p>
    </Note>
  );
}
/** An act that failed, where it was made. The missing key is explained rather than named. */
export function ActProblem({ error, secret = 'this', lost }: { error: unknown; secret?: string; /** Said when no answer came, of an act that makes a second one if it is repeated. */ lost?: string | undefined }) {
  if (!error) return null;
  if (error instanceof ApiError && error.code === 'encryption_key_missing') return <EncryptionKeyMissing what={secret} />;
  const said = errorText(error, lost);
  // What the message sums up, when there is more than one of it.
  const more = error instanceof ApiError && error.details.length > 1 ? error.details.map(({ message }) => message) : [];
  return (
    <div role="alert" className="space-y-1 break-words text-[13px] text-destructive">
      <p>{said}</p>
      {more.length > 0 ? (
        <ul className="list-disc pl-4">
          {more.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// --- What is copied elsewhere --------------------------------------------------------

/** A value shown whole, since it is checked by eye against another console, with its button. */
export function CopyLine({ value, label, className }: { value: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be refused; the value stays selectable either way.
    }
  };
  return (
    <div className={cn('flex items-start gap-1.5', className)}>
      <code className="min-h-8 min-w-0 flex-1 break-all rounded-md border bg-card px-2.5 py-1.5 font-mono text-[12.5px] leading-[1.35]">{value}</code>
      <Button type="button" variant="outline" size="icon-sm" aria-label={`Copy ${label}`} onClick={() => void copy()}>
        {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      </Button>
      <span role="status" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
    </div>
  );
}

/** EM-240: one DNS record, each part with its button. Registrars disagree on which name to paste, so both are there. `title` is its own on the page. */
export function DnsRecord({ record, priority, title, state, explains }: { record: DnsName; priority?: number | null; title: string; state?: ReactNode; explains?: ReactNode }) {
  const what = `of the record ${title}`;
  const part = 'text-[13px] text-muted-foreground';
  return (
    <section aria-label={`${title}, ${record.type} ${record.name}`} data-testid="dns-record" className="space-y-3 px-5 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h4 className="text-sm font-medium">{title}</h4>
        {state ? <div className="text-[13px]">{state}</div> : null}
      </div>
      {explains ? <p className="max-w-[84ch] text-[13px] text-muted-foreground">{explains}</p> : null}
      <dl className={cn('grid grid-cols-1 gap-x-4 gap-y-2.5', record.relativeName === null ? 'lg:grid-cols-[4.5rem_minmax(0,5fr)_minmax(0,6fr)]' : 'lg:grid-cols-[4.5rem_minmax(0,5fr)_minmax(0,4fr)_minmax(0,6fr)]')}>
        <div className="space-y-1">
          <dt className={part}>Type</dt>
          <dd className="py-1.5 font-mono text-[12.5px]">
            {record.type}
            {priority == null ? null : <span className="block font-sans text-muted-foreground">priority {priority}</span>}
          </dd>
        </div>
        <div className="min-w-0 space-y-1">
          <dt className={part}>Whole name</dt>
          <dd>
            <CopyLine value={record.name} label={`the whole name ${what}`} />
          </dd>
        </div>
        {record.relativeName === null ? null : (
          <div className="min-w-0 space-y-1">
            <dt className={part}>Short name</dt>
            <dd>
              <CopyLine value={record.relativeName} label={`the short name ${what}`} />
            </dd>
          </div>
        )}
        <div className="min-w-0 space-y-1">
          <dt className={part}>Value</dt>
          <dd>
            <CopyLine value={record.value} label={`the value ${what}`} />
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** Which of the two names to paste, and what usually goes wrong. `zone`: the domain a registrar adds by itself, when it is known. */
export function PasteHelp({ name, zone, short, of, children }: { /** Of a record, whole. */ name: string; zone: string | null; /** Whether the short names are shown. */ short: boolean; /** The domain in question. */ of: string; /** Other faults, as items. */ children?: ReactNode }) {
  return (
    <>
      <p className="max-w-[84ch] text-sm">
        <span className="font-medium">Which name to paste?</span>{' '}
        {short ? 'Some providers add the domain to the name you type. If yours does, paste the short name, otherwise the whole one.' : 'The whole one, unless your provider adds the domain to the name you type. Then leave the domain off its end.'}
      </p>
      <details className="text-[13px]">
        <summary className="text-muted-foreground">Still not found after an hour? What usually goes wrong</summary>
        <ul className="mt-2 max-w-[84ch] list-disc space-y-1 pl-5">
          <li className="break-words">The name ends with the domain twice, as in {name}.{zone ?? of}. Paste the short name instead.</li>
          <li>The value of a CNAME or an MX got your domain added to its end. Put a dot after the value.</li>
          {children}
          {zone && zone !== of ? <li>It was created in a zone of its own for {of}, and the one in use is that of {zone}.</li> : null}
        </ul>
      </details>
    </>
  );
}

/** What a set-up makes at the provider, named before it does (EM-283, EM-289). */
export function SetUpResources({ resources }: { resources: Resource[] }) {
  return (
    <ul className="divide-y rounded-md border text-sm">
      {resources.map(({ kind, name }) => (
        <li key={`${kind} ${name}`} className="grid grid-cols-1 gap-x-4 px-3 py-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
          <span className="first-letter:uppercase">{kind}</span>
          <code className="break-all font-mono text-[12.5px]">{name}</code>
        </li>
      ))}
    </ul>
  );
}
/** The same without the permission: what to do there, and at last where to put what it answers. */
export function SetUpTemplate({ steps = [], template, last }: { steps: string[] | undefined; template: string; last: ReactNode }) {
  return (
    <details>
      <summary className="text-sm font-medium">Create them yourself, with a template</summary>
      <div className="space-y-3 pt-3 text-sm">
        <ol className="list-decimal space-y-1 pl-5">
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
          <li>{last}</li>
        </ol>
        <CodeBlock code={template} label="the template" className="[&_pre]:max-h-80 [&_pre]:overflow-y-auto" />
      </div>
    </details>
  );
}
/** What is left at the provider, for a person to delete there. */
export const Remains = ({ remains }: { remains: Resource[] }) => (
  <ul className="list-disc space-y-0.5 pl-5">
    {remains.map(({ kind, name }) => (
      <li key={`${kind} ${name}`} className="break-all">
        {kind} {name}
      </li>
    ))}
  </ul>
);

/** What was pressed has gone: the keyboard goes on from the title of what is open. */
export const focusTitle = () => window.requestAnimationFrame(() => document.querySelector<HTMLElement>('main h2[tabindex="-1"]')?.focus());

// --- Moving ------------------------------------------------------------------------------

/** To another panel of Delivery, with something open over it. */
export function DeliveryLink({ panel, open, on, className, children }: { panel: 'health' | 'connections' | 'domains' | 'limits'; open?: string; on?: string; className?: string; children: ReactNode }) {
  const { to } = usePlace();
  return (
    <Link className={className ?? 'font-medium underline underline-offset-4'} to={to({ tab: 'delivery', panel, open: open ?? null, on: on ?? null })}>
      {children}
    </Link>
  );
}
