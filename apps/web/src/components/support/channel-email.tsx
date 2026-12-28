import { useCallback, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError, type EmailDatabase, type SupportDatabase } from '@/lib/api';
import { deliveryApi, type ReceivingDomain } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { channelApi, type ChannelProblem, type LinkedChannel, type SupportChannel } from '@/lib/support-channel';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ActProblem, Note, State } from '@/components/email/delivery-parts';
import { Failed, Field, PeopleProvider, focusNext, peopleKey, useAct, usePlace, useWayBack } from '@/components/email/parts';
import { arrives, CheckButton, faultsOf, hasMailAlready, hosts, MxRecord, providerFirst, StateWords, toSetUp } from '@/components/email/receiving';
import { StepsCard } from '@/components/email/setup-steps';
import { useLosingReplies } from '@/components/losing-replies';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { AddressesCard, AddressPage } from './channel-addresses';
import { addressesKey, channelKey, EmailLink, forTests, hasFailed, names, onceDrawn, onDomain, receives, useAddresses, useChannel, useEmailRole, useReceivingDomain, wasSeen } from './channel-parts';
import type { SupportPanelProps } from './parts';
import { useHold } from './hold';

/**
 * Channels, Email (SU-050 to SU-053), for an Admin who may have a mailbox already and has never heard of MX: what is done, the one thing to do now, and who can
 * do it. Nothing is said to work before it was seen to. The receiving domain is set up on its own page, in the email database; what is left of it to do
 * shows here. A Viewer reads all of it, and is offered nothing that would be refused.
 */
export default function ChannelEmail(props: SupportPanelProps) {
  const { database } = props;
  const { open } = usePlace();
  const channel = useChannel(database.id);
  const heading = useRef<HTMLHeadingElement>(null);
  useWayBack();
  if (!channel.data) return channel.error ? <Failed error={channel.error} retry={channel.refetch} /> : <Skeleton className="h-64" />;
  const { linked, repliesWaiting } = channel.data;
  if (!linked) return <Unlinked {...props} heading={heading} />;
  if (open?.startsWith('sad_'))
    return (
      <div className="space-y-5">
        <Problems linked={linked} domain={undefined} />
        <AddressPage key={open} {...props} linked={linked} addressId={open} />
      </div>
    );
  return <Linked {...props} linked={linked} repliesWaiting={repliesWaiting} heading={heading} />;
}

/** What is made in another tab shows here once there is one. */
const untilSome = ({ state }: { state: { data?: unknown[] | undefined } }) => (state.data?.length === 0 ? 5_000 : false);

type Heading = { heading: RefObject<HTMLHeadingElement | null> };

/** 5.3, from nothing to a message that was seen to arrive. Each is read from what exists, so it can be left and taken up again, by somebody else too. */
const TITLE = 'Answer people by email';
const ABOUT = 'People write to an address of yours, and their messages come to this inbox. Your replies leave by email, and the answers return to the same conversation. Other people may have to do some of the steps: you can leave this page and come back.';

// --- Before anything is linked ----------------------------------------------------------------------

function Unlinked({ database, role, userId, heading }: SupportPanelProps & Heading) {
  const later = (title: string) => ({ title, done: false, body: null });
  return (
    <div className="space-y-5">
      <StepsCard
        testId="channel-steps"
        title={TITLE}
        description={ABOUT}
        steps={[
          { title: 'Link an email database', done: false, body: <p className="max-w-[84ch] text-[13px] text-muted-foreground">It holds the connection to your mail provider, your domains and the names your messages come from.</p> },
          later('Let a domain receive mail'),
          later('Add a support address'),
          later('See a message arrive'),
        ]}
      />
      {role === 'admin' ? (
        <LinkCard database={database} userId={userId} linked={null} heading={heading} />
      ) : (
        <p className="text-sm text-muted-foreground">An Admin of both databases links them. Until then, people read your answers in your app alone.</p>
      )}
    </div>
  );
}

/** Which one, who replies come from, and where the answers to them go. `linked`: the last two alone are changed. */
function LinkCard({ database, userId, linked, heading, onDone }: { database: SupportDatabase; userId: string; linked: LinkedChannel | null; onDone?: () => void } & Heading) {
  const all = useQuery({ queryKey: ['email-databases', database.projectId], queryFn: () => api.listEmailDatabases(database.projectId), refetchInterval: untilSome });
  const roles = useQueries({ queries: (all.data ?? []).map(({ id }) => ({ queryKey: ['members', 'emailDatabase', id], queryFn: () => api.listDatabaseMembers(id) })) });
  const [picked, setPicked] = useState<string | null>(null);
  const found = (all.data ?? []).map((email, index) => {
    const admins = (roles[index]?.data ?? []).filter(({ effectiveRole }) => effectiveRole === 'admin');
    return { email, mine: admins.some((admin) => admin.userId === userId), admins: admins.map(({ displayName }) => displayName) };
  });
  const mine = found.filter((one) => one.mine && (!linked || one.email.id === linked.emailDatabaseId)).map(({ email }) => email);
  const others = linked ? [] : found.filter((one) => !one.mine);
  const email = mine.find(({ id }) => id === picked) ?? mine[0];
  const failed = roles.find(({ error, data }) => error && !data);
  const hidden = all.error instanceof ApiError && (all.error.status === 403 || all.error.status === 404);
  return (
    <Card data-testid="channel-link">
      <CardHeader>
        <CardTitle ref={heading} tabIndex={-1} className="scroll-mt-20">
          {linked ? 'Change how replies leave and come back' : 'Link an email database'}
        </CardTitle>
        <CardDescription>{linked ? 'Replies that have not left yet take the new sender. Answers to those already sent still arrive, while their domain does.' : 'Replies then leave by email to people who cannot read them in your app, or have not after some minutes.'}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {hidden ? (
          <p className="max-w-[84ch] text-sm">You are not a member of the project, so you cannot see its email databases. Ask an Admin of the project to link one, on this page.</p>
        ) : all.error && !all.data ? (
          <Failed error={all.error} retry={all.refetch} />
        ) : !all.data || roles.some(({ isLoading }) => isLoading) ? (
          <Skeleton className="h-40" />
        ) : found.length === 0 ? (
          <Note
            tone="plain"
            action={
              <Button variant="outline" size="sm" asChild>
                <Link to={`/projects/${database.projectId}`}>Open the project</Link>
              </Button>
            }
          >
            <p className="font-medium">This project has no email database yet.</p>
            <p>A Creator or an Admin of the project makes one there. Its page then shows how to connect Amazon SES or Resend, step by step.</p>
          </Note>
        ) : (
          <>
            {failed ? <Failed error={failed.error} retry={failed.refetch} /> : null}
            {email ? (
              <LinkForm key={email.id} database={database} email={email} linked={linked} heading={heading} {...(onDone ? { onDone } : {})}>
                {linked ? null : (
                  <Field label="Email database">
                    {(id) => (
                      <select id={id} className="select-native w-full" value={email.id} onChange={(event) => setPicked(event.target.value)}>
                        {mine.map((one) => (
                          <option key={one.id} value={one.id}>
                            {one.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                )}
              </LinkForm>
            ) : null}
            {others.length > 0 && !failed ? (
              <div className="space-y-1 text-sm">
                <p className="max-w-[84ch]">
                  An Admin of both databases links them. {email ? 'You are not an Admin of these' : 'You are an Admin of this one, and of no email database here'}. Their Admins can make you one, or link them if they are Admins here too:
                </p>
                <ul className="list-disc space-y-0.5 pl-5">
                  {others.map(({ email: { id, name }, admins }) => (
                    <li key={id} className="break-words">
                      {name}: {names(admins)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function LinkForm({ database, email, linked, heading, onDone, children }: { database: SupportDatabase; email: EmailDatabase; linked: LinkedChannel | null; onDone?: () => void; children: ReactNode } & Heading) {
  const queryClient = useQueryClient();
  const senders = useQuery({ queryKey: peopleKey(email.id, 'senders'), queryFn: () => deliveryApi.senders(email.id) });
  const domains = useQuery({ queryKey: peopleKey(email.id, 'receiving-domains'), queryFn: () => deliveryApi.receivingDomains(email.id), refetchInterval: untilSome });
  const [picked, setPicked] = useState<{ sender?: string; domain?: string }>({});
  // One of the team's before the sample, which serves tests; one that receives before one that does not.
  const from = (senders.data ?? []).toSorted((a, b) => Number(a.sample) - Number(b.sample));
  const on = (domains.data ?? []).toSorted((a, b) => Number(a.testConnection) - Number(b.testConnection) || Number(arrives(b)) - Number(arrives(a)));
  const sender = from.find(({ id }) => id === (picked.sender ?? linked?.sender.id)) ?? from[0];
  const domain = on.find(({ id }) => id === (picked.domain ?? linked?.receivingDomain.id)) ?? on[0];
  const isSame = linked !== null && sender?.id === linked.sender.id && domain?.id === linked.receivingDomain.id;
  const link = useAct({
    mutationFn: (body: { senderId: string; receivingDomainId: string }) => channelApi.link(database.id, { emailDatabaseId: email.id, ...body }),
    onSuccess: async (channel) => {
      queryClient.setQueryData(channelKey(database.id), channel);
      await done();
    },
    // It may have been done, and the page is asked how it is.
    onError: async (error, { senderId, receivingDomainId }) => {
      if (error instanceof ApiError) return;
      await queryClient.invalidateQueries({ queryKey: channelKey(database.id) });
      const now = queryClient.getQueryData<SupportChannel>(channelKey(database.id))?.linked;
      if (now?.emailDatabaseId === email.id && now.sender.id === senderId && now.receivingDomain.id === receivingDomainId) await done();
    },
  });
  const done = async () => {
    // The address of a page that was open before is of nothing any more.
    await queryClient.invalidateQueries({ queryKey: addressesKey(database.id) });
    toast.success(linked ? 'The change is saved.' : `${email.name} is linked.`);
    if (onDone) onDone();
    else focusNext(heading);
  };
  const failed = senders.error && !senders.data ? senders : domains.error && !domains.data ? domains : null;
  if (failed) return <Failed error={failed.error} retry={failed.refetch} />;
  return (
    <form
      className="max-w-2xl space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (sender && domain) link.mutate({ senderId: sender.id, receivingDomainId: domain.id });
      }}
    >
      {children}
      {!senders.data || !domains.data ? (
        <Skeleton className="h-32" />
      ) : (
        <>
          <Field label="Replies come from" hint="The name and the address people see on your replies.">
            {(id, hint) => (
              <select id={id} className="select-native w-full" aria-describedby={hint} value={sender?.id ?? ''} onChange={(event) => (link.reset(), setPicked({ ...picked, sender: event.target.value }))}>
                {from.map((one) => (
                  <option key={one.id} value={one.id}>
                    {`${one.fromName} <${one.fromAddress}>${one.sample ? ', for tests' : ''}`}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {sender?.sample ? (
            <Note
              action={
                <Button variant="outline" size="sm" asChild>
                  <EmailLink to={email.id} search={onDomain('new-sender')} className="">
                    Create a sender
                  </EmailLink>
                </Button>
              }
            >
              This sender is for tests: people receive nothing from it. You can link it to try the rest, and change it later.
            </Note>
          ) : null}
          {domain ? (
            <Field label="Answers come to" hint="A name of its own, so that the mailboxes you have stay where they are. People see it in the address they answer to.">
              {(id, hint) => (
                <select id={id} className="select-native w-full" aria-describedby={hint} value={domain.id} onChange={(event) => (link.reset(), setPicked({ ...picked, domain: event.target.value }))}>
                  {on.map((one) => (
                    <option key={one.id} value={one.id}>
                      {one.name}
                      {one.testConnection ? ', for tests' : arrives(one) ? '' : ', which receives nothing yet'}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : null}
          {domain?.testConnection ? <Note>This domain is for tests: what people answer never arrives there. You can link it to try the rest. For real mail, add one on the connection of your mail provider, and change it here.</Note> : null}
          {domain ? null : (
            <Note
              action={
                <Button size="sm" asChild>
                  <EmailLink to={email.id} search={onDomain('new-receiving-domain')} className="">
                    Add a receiving domain
                  </EmailLink>
                </Button>
              }
            >
              <p className="font-medium">{email.name} has no receiving domain yet.</p>
              <p>It is where people’s answers arrive: a name under a domain you own, such as help.example.com. Add one in {email.name}, then come back to this page.</p>
            </Note>
          )}
        </>
      )}
      <ActProblem error={link.error} lost="No answer came. If it was done, this page shows it in a moment. Otherwise, press again." />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={link.isPending || !sender || !domain || isSame}>
          {link.isPending ? (linked ? 'Saving' : 'Linking') : linked ? 'Save' : 'Link'}
        </Button>
        {onDone ? (
          <Button type="button" variant="outline" disabled={link.isPending} onClick={onDone}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

// --- Linked -------------------------------------------------------------------------------------------

function Linked({ database, role, userId, linked, repliesWaiting, heading }: SupportPanelProps & { linked: LinkedChannel; repliesWaiting: number } & Heading) {
  const { to } = usePlace();
  const [changing, setChanging] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  const addresses = useAddresses(database.id);
  const domain = useReceivingDomain(linked);
  const email = useEmailRole(linked.name === null ? null : linked.emailDatabaseId, userId);
  const hold = useHold(database.id).data;
  const isAdmin = role === 'admin';
  const { receivingDomain, testConnection } = linked;
  const seen = (addresses.data ?? []).some((one) => one.receivingDomain.id === receivingDomain.id && wasSeen(one));
  // Its page is read more often than the channel, and says the same.
  const stands = receives({ ...receivingDomain, ...(domain.data ? { state: domain.data.state, providerTakes: domain.data.providerTakes } : {}) }, seen);
  const works = stands === 'yes';
  const [first] = addresses.data ?? [];
  const arrived = addresses.data?.find(wasSeen);
  const doneBy = (admins: string[]) => (linked.name === null ? 'You cannot open the email database. Ask an Admin of the project to do this.' : email.role === 'admin' || !email.read ? null : `An Admin of ${linked.name} does this: ${names(admins)}.`);
  const said = (words: ReactNode, more?: ReactNode) => (
    <div className="space-y-1.5">
      <p className="max-w-[84ch] text-[13px] text-muted-foreground">{words}</p>
      {more}
    </div>
  );
  const steps = [
    { title: linked.name ? `Link ${linked.name}` : 'Link an email database', done: true, body: null },
    { title: `Let ${receivingDomain.name} receive mail`, done: works, found: receivingDomain.providerTakes || (domain.data && arrives(domain.data)) ? 'Its MX record is found, and the mail provider takes its mail.' : 'Its MX record is found, and a message was seen to arrive.', body: <DomainTodo linked={linked} domain={domain.data} who={doneBy(email.admins)} /> },
    { title: 'Add a support address', done: first !== undefined, found: first?.address, body: said(isAdmin ? `Such as support@${receivingDomain.name}. You then have the mailbox people know forward to it, or give it to them as it is.` : 'An Admin of this support database adds it.') },
    {
      title: 'See a message arrive',
      done: arrived !== undefined,
      body: testConnection
        ? said('Replies leave through the test connection, which delivers nothing, so no test can come back.')
        : said(addresses.data?.some(hasFailed) ? 'The last test did not arrive. The page of the address says why, and sends another.' : role === 'viewer' ? 'A Creator or an Admin sends a test to the address, from its page.' : 'Send a test to the address. Its page says when it came back, and how to forward a mailbox to it.', first ? <Link className="text-sm font-medium underline underline-offset-4" to={to({ open: first.id })}>{`Open ${first.address}`}</Link> : null),
    },
  ];
  return (
    <div className="space-y-5">
      <Problems linked={linked} domain={domain.data} />
      {testConnection ? (
        <Note tone="plain" action={linked.name ? <Button variant="outline" size="sm" asChild><EmailLink to={linked.emailDatabaseId} search="tab=delivery&panel=connections" className="">Open its connections</EmailLink></Button> : undefined}>
          <div data-testid="channel-trial" className="space-y-1.5">
            <p className="font-medium">People receive nothing by email yet.</p>
            <p>Replies leave through the test connection, which delivers nothing. Connect a mail provider in {linked.name ?? 'the email database'}, and choose it for transactional messages.</p>
          </div>
        </Note>
      ) : null}
      {hold?.mailMissing && !hold.held ? (
        <Note tone="plain">
          What people wrote by email between {formatDateTime(hold.mailMissing.from)} and {formatDateTime(hold.mailMissing.until)} may be missing: this server was restored from a backup, and the mail provider deletes what Inlet took.
        </Note>
      ) : null}
      {addresses.data && !steps.every(({ done }) => done) ? <StepsCard testId="channel-steps" title={TITLE} description={ABOUT} steps={steps.map(({ found, ...step }) => ({ ...step, ...(found ? { found } : {}) }))} /> : null}
      <DomainCard linked={linked} works={works} domain={domain.data} role={email.role} userId={userId} failed={domain.error && !domain.data ? <Failed error={domain.error} retry={domain.refetch} /> : null} />
      <AddressesCard database={database} role={role} linked={linked} addresses={addresses} isNext={works} />
      {changing ? (
        <LinkCard database={database} userId={userId} linked={linked} heading={heading} onDone={() => (setChanging(false), focusNext(change))} />
      ) : (
        <Card data-testid="channel-linked">
          <CardHeader>
            <CardTitle ref={heading} tabIndex={-1} className="scroll-mt-20 break-words">
              Linked to {linked.name ?? 'an email database'}
            </CardTitle>
            <CardDescription>
              {linked.name === null ? 'You cannot open it. ' : ''}The delay before a reply is emailed, signatures and the acknowledgement are in{' '}
              <Link className="font-medium text-foreground underline underline-offset-4" to="?tab=settings&panel=replies">
                Settings, Replies
              </Link>
              .
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm md:grid-cols-2">
              <div className="min-w-0 space-y-0.5">
                <dt className="text-[13px] text-muted-foreground">Replies come from</dt>
                <dd className="break-words">
                  {linked.sender.fromName} &lt;{linked.sender.fromAddress}&gt;
                </dd>
              </div>
              <div className="min-w-0 space-y-0.5">
                <dt className="text-[13px] text-muted-foreground">Answers come to</dt>
                <dd className="space-y-0.5 break-words">
                  <p>{linked.name === null ? receivingDomain.name : <EmailLink to={linked.emailDatabaseId} search={onDomain(receivingDomain.id)}>{receivingDomain.name}</EmailLink>}</p>
                  {receivingDomain.testConnection ? <State tone="waiting">For tests: it receives nothing from people</State> : receivingDomain.problems.length > 0 && receivingDomain.state === 'found' ? <State tone="warn">Its mail may not arrive</State> : works ? <State tone="good">Receives mail</State> : domain.data ? <StateWords domain={domain.data} /> : <RecordState domain={receivingDomain} />}
                </dd>
              </div>
            </dl>
            {receivingDomain.unknownMail > 0 ? (
              <p className="max-w-[84ch] text-[13px]">
                <span className="numeric">{pluralize(receivingDomain.unknownMail, 'message')}</span> came to it for no address in use, and {receivingDomain.unknownMail === 1 ? 'was' : 'were'} deleted unread. If you expected one, look for a typing error in what forwards here.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {isAdmin && email.role === 'admin' ? (
                <Button ref={change} variant="outline" size="sm" onClick={() => (setChanging(true), focusNext(heading))}>
                  Change
                </Button>
              ) : null}
              {isAdmin ? <Unlink database={database} linked={linked} repliesWaiting={repliesWaiting} addresses={(addresses.data ?? []).map(({ address }) => address)} heading={heading} /> : null}
            </div>
            {isAdmin && email.read && email.role !== 'admin' ? <p className="text-[13px] text-muted-foreground">An Admin of {linked.name} as well can change the sender and the domain: {names(email.admins)}.</p> : null}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** To who cannot open its page, while mail is not known to arrive. */
function RecordState({ domain: { state, providerTakes } }: { domain: LinkedChannel['receivingDomain'] }) {
  const [tone, words] = state === 'lost' ? (['bad', 'Its mail no longer arrives'] as const) : state === 'pending' ? (['waiting', 'Waiting for its MX record'] as const) : providerTakes === false ? (['warn', 'Its mail may not arrive'] as const) : (['waiting', 'Not known yet whether its mail arrives'] as const);
  return <State tone={tone}>{words}</State>;
}

// --- What does not work (SU-053) ------------------------------------------------------------------------

/** Where each is put right, in the email database. */
const REPAIR: Record<ChannelProblem, { label: string; search: (domainId: string) => string }> = {
  connection_not_ready: { label: 'Open its connections', search: () => 'tab=delivery&panel=connections' },
  domain_not_verified: { label: 'Open its domains and senders', search: () => 'tab=delivery&panel=domains' },
  receiving_domain: { label: 'Open its receiving domains', search: () => 'tab=delivery&panel=domains' },
  mail_unreadable: { label: 'See what the provider says', search: () => 'tab=delivery&panel=health' },
};

function Problems({ linked, domain }: { linked: LinkedChannel; domain: ReceivingDomain | undefined }) {
  const some = linked.problems.length > 0;
  // Always there, so that what fails while one reads is read aloud.
  return (
    <div role="status" className={some ? 'space-y-3' : 'sr-only'} {...(some ? { 'data-testid': 'channel-problems' } : {})}>
      {linked.problems.map(({ code, message }) => (
        <Note
          key={code}
          tone="bad"
          action={
            linked.name === null ? undefined : (
              <Button variant="outline" size="sm" asChild>
                <EmailLink to={linked.emailDatabaseId} search={REPAIR[code].search(linked.receivingDomain.id)} className="">
                  {REPAIR[code].label}
                </EmailLink>
              </Button>
            )
          }
        >
          <p className="font-medium">{message}</p>
          {code === 'receiving_domain' && domain?.reason ? <p>{domain.reason}</p> : null}
          <p>
            {linked.name === null ? 'You cannot open the email database, where it is put right. Ask an Admin of the project.' : `It is put right in ${linked.name}, which says why.`}
            {code === 'connection_not_ready' || code === 'domain_not_verified' ? ' A reply that waits fails after a day, in its conversation. A new one to somebody whom only email reaches is refused.' : ''}
          </p>
        </Note>
      ))}
    </div>
  );
}

// --- The receiving domain (SU-052) ------------------------------------------------------------------------

/** The one thing to do now for it, or what is not known: the provider first, since mail that comes before it takes the domain is refused. */
function todoOf(domain: ReceivingDomain): string {
  if (hasMailAlready(domain)) return 'It has mail already. Read the warning below before anything else.';
  const isFound = domain.state === 'found';
  if (toSetUp(domain))
    return isFound
      ? 'Its MX record is there, and the mail provider does not take its mail yet. The page of the domain does it with one button, and names what it makes there.'
      : 'First, the mail provider has to take its mail. The page of the domain does it with one button, and names what it makes there. The MX record comes after that: mail that arrives in between is refused.';
  const faults = faultsOf(domain).map(({ message }) => message).join(' ');
  if (faults !== '') return isFound ? `Its MX record is there, and the mail provider does not take its mail. ${faults}` : `First, the mail provider has to take its mail. ${faults} The MX record comes after that.`;
  if (isFound && domain.providerTakes === null)
    return `Its MX record is there. Whether the mail provider takes its mail is not known${domain.problems.length > 0 ? `. ${domain.problems.map(({ message }) => message).join(' ')}` : ' yet: the page of the domain says so once the provider has answered.'} A test of a support address tells too.`;
  if (isFound && domain.providerTakes) return 'A problem with its mail is still open, though the last look found nothing wrong. Inlet looks again by itself, and a test of a support address tells too.';
  if (isFound) return 'Its MX record is there, and something is still missing at the mail provider. The page of the domain says what.';
  if (providerFirst(domain)) return 'First, the mail provider has to take its mail. The page of the domain says how that stands. The MX record comes after that: mail that arrives in between is refused.';
  return domain.state === 'lost'
    ? 'Its MX record is not as it was any more, so its mail does not arrive. Look at it where the DNS of the domain is managed: how it has to be is shown below.'
    : 'Create its MX record, which brings its mail to the provider. It is shown below, to copy where the DNS of the domain is managed. Inlet looks for it by itself.';
}
/** The same for who cannot open the email database, and is told no reasons. */
function todoUnseen({ state, providerTakes, problems }: LinkedChannel['receivingDomain']): string {
  if (state !== 'found') return `Its MX record is not found, and without it no mail arrives.${providerTakes === false ? ' And the mail provider does not take its mail, which comes first.' : ''}`;
  if (providerTakes === false) return 'Its MX record is found, and the mail provider does not take its mail, so none arrives.';
  if (problems.includes('receiving_domain')) return 'Its mail does not arrive. Who can open the email database sees why.';
  return 'Its MX record is found. Whether the mail provider takes its mail is not known yet. Who can open the email database can look. A test of a support address tells too.';
}

function DomainTodo({ linked, domain, who }: { linked: LinkedChannel; domain: ReceivingDomain | undefined; who: string | null }) {
  const { name, id, testConnection } = linked.receivingDomain;
  const provider = testConnection || domain !== undefined && providerFirst(domain);
  const words = testConnection ? forTests(name) : domain ? todoOf(domain) : linked.name === null ? todoUnseen(linked.receivingDomain) : 'Reading how it stands.';
  return (
    <div className="space-y-1.5">
      <p className="max-w-[84ch] text-[13px] text-muted-foreground">{words}</p>
      {who ? <p className="text-[13px]">{who}</p> : null}
      {linked.name === null ? null : (
        <div className="pt-1">
          <Button size="sm" variant={provider ? 'default' : 'outline'} asChild>
            <EmailLink to={linked.emailDatabaseId} search={onDomain(testConnection ? 'new-receiving-domain' : id)} className="max-w-full">
              <span className="truncate">{testConnection ? 'Add a receiving domain' : `Open ${name}`}</span>
            </EmailLink>
          </Button>
        </div>
      )}
    </div>
  );
}

/** Nothing once mail arrives, nor while the provider comes first. */
function DomainCard({ linked, works, domain, role, userId, failed }: { linked: LinkedChannel; works: boolean; domain: ReceivingDomain | undefined; role: 'admin' | 'creator' | 'viewer' | undefined; userId: string; failed: ReactNode }) {
  const email = useQuery({ queryKey: ['email-database', linked.emailDatabaseId], queryFn: () => api.getEmailDatabase(linked.emailDatabaseId), enabled: linked.name !== null });
  const [kept] = useState(() => new Map<string, unknown>());
  // Found by the press of a button that goes with its card: the next thing to do is an address.
  const card = useCallback((drawn: HTMLDivElement | null) => {
    if (!drawn) return;
    // A button that waits for its answer is disabled, and the browser lets go of it without a word: it was the last that had the focus all the same.
    let wasIn = false;
    drawn.addEventListener('focusin', () => (wasIn = true));
    drawn.addEventListener('focusout', ({ relatedTarget }) => (wasIn &&= relatedTarget === null));
    return () => {
      const at = document.activeElement;
      if (drawn.contains(at) || (wasIn && at === document.body)) focusNext(onceDrawn('[data-testid="support-addresses"] button'));
    };
  }, []);
  if (failed) return failed;
  if (!domain || !email.data || works || arrives(domain) || domain.testConnection) return null;
  const { name, id, replaces, suggestedName } = domain;
  if (hasMailAlready(domain))
    return (
      <div data-testid="channel-domain">
        <Note
          action={
            <Button size="sm" className="h-auto max-w-full whitespace-normal py-1.5" asChild>
              <EmailLink to={linked.emailDatabaseId} search={onDomain(id)} className="">
                {suggestedName ? `See how to use ${suggestedName} instead` : `Open ${name}`}
              </EmailLink>
            </Button>
          }
        >
          <p className="font-medium">
            {name} has mail already, at {hosts(replaces)}.
          </p>
          <p>An MX record for Inlet would replace that: the people who have a mailbox at {name} would receive nothing more in it.</p>
          <p>{suggestedName ? `Receive on ${suggestedName}, a name of its own, and leave ${name} alone. Then choose it here, with Change.` : 'Use a name that has no mail, then choose it here, with Change.'}</p>
        </Note>
      </div>
    );
  if (providerFirst(domain)) return null;
  return (
    <PeopleProvider value={{ database: email.data, canEdit: role === 'admin' || role === 'creator', isAdmin: role === 'admin', members: [], userId, kept }}>
      <div data-testid="channel-domain" ref={card}>
        <MxRecord domain={domain} provider="your mail provider" action={role === 'admin' || role === 'creator' ? <CheckButton domain={domain} /> : null} />
      </div>
    </PeopleProvider>
  );
}

// --- Its end (SU-050) --------------------------------------------------------------------------------------------

function Unlink({ database, linked, repliesWaiting, addresses, heading }: { database: SupportDatabase; linked: LinkedChannel; repliesWaiting: number; addresses: string[] } & Heading) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const unlink = useAct({
    mutationFn: (accepted: boolean) => channelApi.unlink(database.id, accepted),
    onSuccess: async (channel) => {
      queryClient.setQueryData(channelKey(database.id), channel);
      done();
    },
    // Refused for a reply written since: how many wait is read again. Without an answer, it may have been done.
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey: channelKey(database.id) });
      if (queryClient.getQueryData<SupportChannel>(channelKey(database.id))?.linked === null) done();
    },
  });
  const done = () => {
    setOpen(false);
    queryClient.removeQueries({ queryKey: addressesKey(database.id) });
    toast.success(`${linked.name ?? 'The email database'} is unlinked.`);
    focusNext(heading);
  };
  const losing = useLosingReplies(unlink.error, repliesWaiting, 'Unlink');
  return (
    <>
      <Button variant="destructive-outline" size="sm" onClick={() => setOpen(true)}>
        Unlink
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => unlink.isBusy() || (unlink.reset(), losing.forget(), setOpen(next))}
        title={`Unlink ${linked.name ?? 'the email database'}?`}
        confirmLabel="Unlink"
        pendingLabel="Unlinking"
        pending={unlink.isPending}
        blocked={losing.blocked}
        onConfirm={() => unlink.mutate(losing.accepted)}
        description={
          <>
            <p>No reply leaves by email any more, and new messages stop arriving. Every conversation stays, and people who use your app go on reading your answers there.</p>
            {addresses.length > 0 ? (
              <p className="break-words">
                {addresses.length === 1 ? 'This support address is' : 'These support addresses are'} deleted: {names(addresses)}. A mailbox that forwards to {addresses.length === 1 ? 'it' : 'them'} goes on forwarding, and nobody receives that mail: end it there.
              </p>
            ) : null}
            <p>Answers to replies already sent still arrive in their conversations, for as long as the receiving domain is there. They say that nobody can answer by email.</p>
          </>
        }
      >
        {losing.ask}
        <ActProblem error={losing.error} lost="No answer came, so it may be done already. The page behind shows what is." />
      </ConfirmDialog>
    </>
  );
}
