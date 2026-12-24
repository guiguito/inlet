import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { deliveryApi } from '@/lib/email-delivery';
import { formatDateTime } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, CopyLine, Note, State, useWritten } from './delivery-parts';
import { Failed, Field, peopleKey, useAct, usePeople } from './parts';

/** EM-246: the host of the links in messages. The operator lists those the proxy serves; an Admin chooses one. */
export function LinkDomainCard() {
  const { database, isAdmin } = usePeople();
  const written = useWritten();
  const [picked, setPicked] = useState<string | null>(null);
  const link = useQuery({
    queryKey: peopleKey(database.id, 'link-domain'),
    queryFn: () => deliveryApi.linkDomain(database.id),
    refetchInterval: (query) => (query.state.data?.domain && !query.state.data.inUse ? 10_000 : false),
  });
  const settle = (words: string) => async () => {
    await written('link-domain');
    setPicked(null);
    toast.success(words);
  };
  const choose = useAct({ mutationFn: (domain: string | null) => deliveryApi.chooseLinkDomain(database.id, domain), onSuccess: settle('Saved. The page says whether it answers.') });
  const check = useAct({ mutationFn: () => deliveryApi.checkLinkDomain(database.id), onSuccess: settle('Checked.') });
  const now = link.data;
  const value = picked ?? now?.domain ?? '';
  const host = now ? new URL(now.address).host : '';
  return (
    <Card data-testid="link-domain">
      <CardHeader>
        <CardTitle>Link domain</CardTitle>
        <CardDescription>
          Where the links, the unsubscribe pages and the images of your messages lead. Filters and readers trust them more when they are on a name of yours, such as links.example.com, beside the one you send from.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {link.error ? (
          <Failed error={link.error} retry={link.refetch} />
        ) : !now ? (
          <Skeleton className="h-16" />
        ) : (
          <>
            <div role="status" className="space-y-1.5">
              {now.inUse && !now.problem ? (
                <State tone="good">The links of new messages lead to {host}.</State>
              ) : now.domain ? (
                <State tone="warn">
                  {now.domain} is not used yet. The links of new messages lead to {host}.
                </State>
              ) : (
                <p>They lead to {host}, the address of this Inlet.</p>
              )}
              {now.problem ? <p className="max-w-[84ch] break-words">{now.problem}</p> : null}
              {now.nextCheckAt ? <p className="text-[13px] text-muted-foreground">{now.inUse ? 'Looked at every day' : 'Inlet looks again by itself'}, next on {formatDateTime(now.nextCheckAt)}.</p> : null}
            </div>
            {now.choices.length === 0 && !now.domain ? (
              <p className="max-w-[84ch] text-muted-foreground">
                To use one of yours, whoever runs this server first lists it in <code className="font-mono text-[12.5px]">INLET_EMAIL_LINK_DOMAINS</code> and has the reverse proxy serve it. None is listed yet.
              </p>
            ) : isAdmin ? (
              <form
                className="flex max-w-2xl flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  choose.mutate(value || null);
                }}
              >
                <Field label="Use" className="flex-1 basis-60">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={value} onChange={(event) => setPicked(event.target.value)}>
                      <option value="">The address of this Inlet</option>
                      {[...new Set([...now.choices, ...(now.domain ? [now.domain] : [])])].map((choice) => (
                        <option key={choice} value={choice}>
                          {choice}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Button type="submit" variant="outline" disabled={choose.isPending || value === (now.domain ?? '')}>
                  Save
                </Button>
                {now.domain ? (
                  <Button type="button" variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>
                    <RefreshCwIcon />
                    Check now
                  </Button>
                ) : null}
              </form>
            ) : (
              <p className="text-[13px] text-muted-foreground">Only an Admin changes it.</p>
            )}
            {isAdmin && picked !== null && picked !== (now.domain ?? '') ? (
              <Note tone="plain">Links already sent keep the address they were sent with. {host} must go on answering for as long as people may open those messages, unsubscribe links among them.</Note>
            ) : null}
            <ActProblem error={choose.error ?? check.error} />
            {now.dnsRecord && now.proxy ? (
              <div className="grid grid-cols-1 gap-x-8 gap-y-4 border-t pt-4 lg:grid-cols-2">
                <div className="space-y-2">
                  <h4 className="font-medium">1. Create this DNS record</h4>
                  <p className="text-[13px] text-muted-foreground">A {now.dnsRecord.type} record, with this name and this value.</p>
                  <CopyLine value={now.dnsRecord.name} label="the name of the link domain record" />
                  <CopyLine value={now.dnsRecord.value} label="the value of the link domain record" />
                </div>
                <div className="space-y-2">
                  <h4 className="font-medium">2. Have the proxy forward it</h4>
                  <p className="break-words text-[13px] text-muted-foreground">
                    Whoever runs the server brings {new Intl.ListFormat('en').format(now.proxy.paths)} of {now.proxy.host} to Inlet, for {new Intl.ListFormat('en').format(now.proxy.methods)}. {now.proxy.note}
                  </p>
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
