import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { GlobeIcon, PlusIcon, SearchIcon } from 'lucide-react';
import { deliveryApi } from '@/lib/email-delivery';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, DeliveryLink, DOMAIN_STATES, DomainStateWords, Note, State, useConnections, useDomains, useWritten } from './delivery-parts';
import { LinkDomainCard } from './link-domain';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';
import { ReceivingCard } from './receiving';
import { SendersCard } from './senders';
import { SetupSteps } from './setup-steps';

/** EM-240 to EM-247: where mail comes from, who signs it, where answers arrive, and where its links lead. */
export function DomainsPanel() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const domains = useDomains();
  const connections = useConnections();
  const via = (id: string) => connections.data?.find((one) => one.id === id)?.name;
  const add = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-domain' })}>
        <PlusIcon />
        Add a domain
      </Link>
    </Button>
  ) : null;
  return (
    <div className="space-y-5">
      <SetupSteps />
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Sending domains</CardTitle>
            <CardDescription>
              Mail leaves from a domain of yours, which you prove by creating DNS records. A name of its own, such as mail.example.com, keeps the reputation of what you send apart from that of your main domain.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ open: 'inspect-domain' })}>
                <SearchIcon />
                Inspect any domain
              </Link>
            </Button>
            {domains.data?.length ? add : null}
          </div>
        </CardHeader>
        {domains.error ? (
          <CardContent>
            <Failed error={domains.error} retry={domains.refetch} />
          </CardContent>
        ) : !domains.data ? (
          <CardContent>
            <Skeleton className="h-24" />
          </CardContent>
        ) : domains.data.length === 0 ? (
          <CardContent>
            <EmptyState icon={<GlobeIcon />} title="No domain yet" description="Until there is one, messages leave through the test connection only, and reach nobody." action={add ?? undefined} className="py-10" />
          </CardContent>
        ) : (
          <ul className="divide-y border-t text-sm">
            {domains.data.map((domain) => (
              <li key={domain.id} data-testid="domain-row" className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,16rem)_minmax(0,16rem)]">
                <div className="min-w-0">
                  <Link className="break-all font-medium underline-offset-4 hover:underline" to={to({ open: domain.id })}>
                    {domain.name}
                  </Link>
                  {via(domain.connectionId) ? <p className="text-[13px] text-muted-foreground">on {via(domain.connectionId)}</p> : null}
                </div>
                <DomainStateWords domain={domain} />
                <div className="text-muted-foreground">{domain.readyForBulk ? 'Ready for bulk mail' : domain.readyForBulk === null ? 'Its DNS could not be looked up' : domain.state === 'verified' ? 'Not ready for bulk mail' : null}</div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <SendersCard />
      <ReceivingCard />
      <LinkDomainCard />
    </div>
  );
}

// --- Adding one ------------------------------------------------------------------

/** EM-240: a new one, or one the account has already. */
export function NewDomain({ on }: { on: string | null }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const connections = useConnections();
  const written = useWritten();
  const real = (connections.data ?? []).filter(({ test }) => !test);
  const [picked, setPicked] = useState(on);
  const connection = real.find(({ id }) => id === picked) ?? real[0];
  const [name, setName] = useState('');
  const add = useAct({
    mutationFn: (domain: string) => deliveryApi.addDomain(database.id, { connectionId: connection!.id, domain }),
    onSuccess: async (domain) => {
      await written('domain', domain);
      go({ open: domain.id, on: null }, { replace: true, settled: true });
    },
  });
  const there = useQuery({ queryKey: peopleKey(database.id, 'account-domains', connection?.id), queryFn: () => deliveryApi.accountDomains(database.id, connection!.id), enabled: connection !== undefined });
  const others = there.data?.domains.filter(({ added }) => !added) ?? [];
  return (
    <div className="space-y-5">
      <ViewHeader back="Domains and senders" title="Add a sending domain" />
      {!canEdit ? (
        <EmptyState title="A Creator or an Admin adds domains" description="Ask one of them, and send them this page." />
      ) : connections.error ? (
        <Failed error={connections.error} retry={connections.refetch} />
      ) : !connections.data ? (
        <Skeleton className="h-48" />
      ) : !connection ? (
        <EmptyState
          title="Connect a mail provider first"
          description="A domain is verified by the provider that sends from it."
          action={
            <Button asChild>
              <DeliveryLink panel="connections" open="new-connection" className="">
                Connect a provider
              </DeliveryLink>
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>A domain you own</CardTitle>
              <CardDescription>You need access to its DNS, where you bought the domain or where its site is managed. Inlet shows you what to create there.</CardDescription>
            </CardHeader>
            <CardContent>
              <form
                className="max-w-2xl space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  add.mutate(name.trim());
                }}
              >
                {real.length > 1 ? (
                  <Field label="Connection" hint="The provider that will send from it.">
                    {(id, hint) => (
                      <select id={id} className="select-native w-full" aria-describedby={hint} value={connection.id} onChange={(event) => (add.reset(), setPicked(event.target.value))}>
                        {real.map((one) => (
                          <option key={one.id} value={one.id}>
                            {one.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                ) : null}
                <Field label="Domain" hint="Prefer a name of its own, such as mail.example.com, over the one your people read their mail on.">
                  {(id, hint) => <Input id={id} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="mail.example.com" aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
                </Field>
                <ActProblem error={add.error} />
                <Button type="submit" disabled={add.isPending || name.trim() === ''}>
                  {add.isPending ? 'Adding' : 'Add the domain'}
                </Button>
              </form>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Domains {connection.name} has already</CardTitle>
              <CardDescription>Bring one in as it is. Nothing changes at the provider.</CardDescription>
            </CardHeader>
            {there.error ? (
              <CardContent>
                <Failed error={there.error} retry={there.refetch} />
              </CardContent>
            ) : there.data?.howToVerify ? (
              <CardContent>
                <Note tone="plain">{there.data.howToVerify} You can still add the domain here by its name.</Note>
              </CardContent>
            ) : others.length === 0 ? (
              <CardContent>
                <p role="status" className="text-sm text-muted-foreground">
                  {there.isLoading ? 'Asking the provider' : 'None that is not here.'}
                </p>
              </CardContent>
            ) : (
              <ul className={cn('divide-y border-t text-sm', others.length > 8 && 'max-h-96 overflow-y-auto')}>
                {others.map((one) => (
                  <li key={one.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-5 py-2.5">
                    <span className="min-w-0 break-all">{one.name}</span>
                    <span className="flex items-center gap-4">
                      <State tone={DOMAIN_STATES[one.state].tone} className="text-[13px]">
                        {DOMAIN_STATES[one.state].words}
                      </State>
                      <Button variant="outline" size="sm" disabled={add.isPending} aria-label={`Bring in ${one.name}`} onClick={() => add.mutate(one.name)}>
                        Bring in
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
