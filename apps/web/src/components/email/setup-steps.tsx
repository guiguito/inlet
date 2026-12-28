import type { ReactNode } from 'react';
import { CheckIcon } from 'lucide-react';
import type { Connection, Domain, Sender } from '@/lib/email-delivery';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DeliveryLink, Note, streamList, useConnections, useDomains, useProviders, useSenders } from './delivery-parts';
import { usePeople, usePlace } from './parts';

/**
 * The path of 5.1, from an empty email database to one that sends: what is done, the one thing to do now, and what
 * comes after. It is read from what exists, so it can be left and taken up again, by somebody else too. Gone once a stream
 * leaves through a provider and news of a message has come back.
 */
export function SetupSteps() {
  const { isAdmin } = usePeople();
  const steps = useSteps()?.steps;
  if (!steps) return null;
  const now = steps.findIndex(({ done }) => !done);
  // Mail leaves already: what is left to see is one line, over whatever else the page has to say.
  if (now === steps.length - 1) return <OneStep step={steps[now]!} />;
  return (
    <StepsCard
      testId="setup-steps"
      title="Send your first real message"
      description="Everything works already on the test connection, which accepts each message and delivers none. To write to real people you need an account at a mail provider and a domain of your own. Your DNS provider may take a while to publish the records, so you can leave this page and come back."
      steps={steps.map((step) => ({
        ...step,
        body: (
          <>
            <p className="max-w-[84ch] text-[13px] text-muted-foreground">{step.todo}</p>
            {step.admin && !isAdmin ? <p className="text-[13px]">An Admin does this. Send them this page.</p> : <div className="pt-1.5"><Act step={step} /></div>}
          </>
        ),
      }))}
    />
  );
}

/** What is done, the one thing to do now, and what comes after. `body`: of the step one is at. */
export function StepsCard({ testId, title, description, steps }: { testId: string; title: string; description: string; steps: { title: string; done: boolean; found?: string; body: ReactNode }[] }) {
  const now = steps.findIndex(({ done }) => !done);
  return (
    <Card data-testid={testId}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <ol className="divide-y border-t">
        {steps.map((step, index) => (
          <li key={step.title} aria-current={index === now ? 'step' : undefined} className={cn('flex gap-3 px-5 py-3.5', index === now && 'bg-primary/5')}>
            <span
              aria-hidden="true"
              className={cn('numeric mt-px grid size-5 shrink-0 place-items-center rounded-full border text-xs', step.done ? 'border-transparent bg-success text-background' : index === now ? 'border-foreground font-semibold' : 'text-muted-foreground')}
            >
              {step.done ? <CheckIcon className="size-3.5" /> : index + 1}
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className={cn('break-words text-sm font-medium', index > now && !step.done && 'text-muted-foreground')}>
                {step.title}
                {step.done ? <span className="sr-only">, done</span> : null}
              </p>
              {step.done ? step.found ? <p className="break-words text-[13px] text-muted-foreground">{step.found}</p> : null : index === now ? step.body : null}
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** On the page of the connection the steps are about, once what is made there is done. */
export function NextStep({ connectionId }: { connectionId: string }) {
  const { open } = usePlace();
  const found = useSteps();
  const step = found?.steps.find(({ done }) => !done);
  return step && found?.about === connectionId && step.place.open !== open ? <OneStep step={step} /> : null;
}

function OneStep({ step }: { step: Step }) {
  const { isAdmin } = usePeople();
  return (
    <Note tone="plain" action={step.admin && !isAdmin ? undefined : <Act step={step} />}>
      <p>
        <span className="font-medium">Next: {step.title.replace(/^./, (first) => first.toLowerCase())}.</span> {step.admin && !isAdmin ? 'An Admin does this.' : step.todo}
      </p>
    </Note>
  );
}

const Act = ({ step: { label, place } }: { step: Step }) => (
  <Button size="sm" asChild>
    <DeliveryLink {...place} className="">
      {label}
    </DeliveryLink>
  </Button>
);

type Step = { title: string; done: boolean; found?: string; todo: string; label: string; place: { panel: 'connections' | 'domains'; open: string; on?: string }; admin?: boolean };

/** `about`: the connection they are about, once there is one. */
type Steps = { about: string | undefined; steps: Step[] };

function useSteps(): Steps | null {
  const { canEdit } = usePeople();
  const [connections, domains, senders, forms] = [useConnections(), useDomains(), useSenders(), useProviders()];
  if (!canEdit || !connections.data || !domains.data || !senders.data) return null;
  return stepsOf(connections.data, domains.data, senders.data, forms.data?.providers.map(({ name }) => name) ?? []);
}

/** Null: a stream leaves through a provider, and nothing is left to see. */
function stepsOf(connections: Connection[], domains: Domain[], senders: Sender[], providers: string[]): Steps | null {
  const real = connections.filter(({ test }) => !test);
  const used = real.find(({ streams }) => streams.length > 0);
  if (used && real.some(({ lastEventAt, capabilities, streams }) => lastEventAt !== null || (streams.length > 0 && capabilities.events.proof === null))) return null;
  // The one that is furthest on the way, so that a second try does not begin the list again.
  const works = real.filter(({ state }) => state === 'ready' || state === 'limited');
  const verified = domains.filter(({ state }) => state === 'verified');
  const one = used ?? works.find(({ id }) => verified.some(({ connectionId }) => connectionId === id)) ?? works[0] ?? real[0];
  const own = domains.filter(({ connectionId }) => connectionId === one?.id);
  const domain = own.find(({ state }) => state === 'verified') ?? own[0];
  const sender = domain && senders.find(({ fromAddress, sample }) => !sample && fromAddress.toLowerCase().endsWith(`@${domain.name}`));
  const on = one ? { on: one.id } : {};
  const steps: Step[] = [
    {
      title: 'Connect a mail provider',
      done: works.length > 0,
      ...(one ? { found: `${one.name}: ${one.state === 'limited' ? 'it works, with limits' : 'it works'}.` } : {}),
      todo: one ? `${one.name} is there and does not work yet: ${one.reasons[0]?.message ?? 'open it to see why.'}` : `Choose ${new Intl.ListFormat('en', { type: 'disjunction' }).format(providers) || 'yours'}. The page shows how to get a credential of your account there. Inlet checks it and says what is missing.`,
      label: one ? `Open ${one.name}` : 'Connect a provider',
      place: { panel: 'connections', open: one?.id ?? 'new-connection' },
      admin: true,
    },
    {
      title: 'Let news of your messages come back',
      done: one !== undefined && one.capabilities.events.proof !== null,
      found: 'Deliveries, bounces and complaints reach Inlet.',
      todo: 'The provider has to tell Inlet what was delivered, what bounced and who complained. Without it, only transactional messages can leave.',
      label: 'Set up events',
      place: { panel: 'connections', open: one?.id ?? 'new-connection' },
      admin: true,
    },
    {
      title: 'Prove that a domain is yours',
      done: domain?.state === 'verified',
      ...(domain ? { found: `${domain.name} is verified.` } : {}),
      todo: domain ? `Create the DNS records of ${domain.name} where its DNS is managed. Inlet looks for them by itself.` : 'Mail leaves from a domain of yours, such as mail.example.com. You prove it by creating a few DNS records, which Inlet shows you.',
      label: domain ? `See the records of ${domain.name}` : 'Add a domain',
      place: { panel: 'domains', open: domain?.id ?? 'new-domain', ...(domain ? {} : on) },
    },
    {
      title: 'Say who your messages come from',
      done: sender !== undefined,
      ...(sender ? { found: `${sender.fromName} <${sender.fromAddress}>` } : {}),
      todo: 'A sender is a name and an address on your domain, and the postal address that marketing messages must show.',
      label: 'Create a sender',
      place: { panel: 'domains', open: 'new-sender' },
    },
    {
      title: 'Choose what leaves through your provider',
      done: used !== undefined,
      ...(used ? { found: `${used.name} carries the ${streamList(used.streams)} messages.` } : {}),
      todo: 'Transactional, service and marketing messages each have a connection and a default sender. Until you choose, all of them leave through the test connection and reach nobody. Start with the transactional ones.',
      label: 'Choose for transactional messages',
      place: { panel: 'connections', open: 'stream-transactional', ...on },
      admin: true,
    },
    {
      title: 'See it work',
      done: false,
      todo: `Send yourself a diagnostic message through ${one?.name ?? 'it'}. It shows that mail leaves, and that news of it comes back.`,
      label: 'Send yourself a message',
      place: { panel: 'connections', open: one?.id ?? 'new-connection' },
    },
  ];
  return { about: one?.id, steps };
}
