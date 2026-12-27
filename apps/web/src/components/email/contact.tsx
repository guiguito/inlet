import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { DownloadIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { profileHref } from '@/lib/analytics-profiles';
import { emailApi, type ContactDetail, type TimelineEntry } from '@/lib/email';
import { noSubject } from '@/lib/email-messages';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyField } from '@/components/copy-field';
import { EmptyState } from '@/components/empty-state';
import { ERASE_PURPOSE, ErasePanel } from '@/components/erase-panel';
import { SupportConversations } from '@/components/support-conversations';
import { Problem } from '@/components/page-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { FieldsCard } from './contact-fields';
import { Proof, SubscriptionsCard } from './contact-subscriptions';
import { EVENT_WORDS, inWords, KIND_WORDS, stateWords, whyWords } from './message-words';
import { Choice, ConsentField, errorText, Failed, fullName, peopleKey, REASONS, SOURCE_WORDS, STATE_WORDS, SuppressionBadge, TRACKING_WORDS, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { AddSuppressionDialog, LiftButton } from './suppressions';

/** EM-020, EM-021: one person: who they are, what they agreed to, what they received, and what else the project knows of them. */
export function ContactPage({ contactId, back }: { contactId: string; back: string }) {
  const { database, isAdmin } = usePeople();
  const [deleting, setDeleting] = useState(false);
  const contact = useQuery({ queryKey: peopleKey(database.id, 'contact', contactId), queryFn: () => emailApi.contact(database.id, contactId) });

  if (contact.isLoading) return <Skeleton className="h-96" />;
  if (!contact.data) {
    const gone = contact.error instanceof ApiError && contact.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back={back} title={gone ? 'No such contact' : 'This contact could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" description="What a deleted contact left is still remembered under Suppressions." /> : <Failed error={contact.error} retry={contact.refetch} />}
      </div>
    );
  }
  const person = contact.data;
  return (
    <div className="space-y-5" data-testid="contact-page">
      <ViewHeader
        back={back}
        title={person.address}
        meta={
          <>
            {fullName(person) ? <span className="text-foreground">{fullName(person)}</span> : null}
            {person.suppression ? <SuppressionBadge reason={person.suppression} /> : null}
            {person.marketingPausedUntil && new Date(person.marketingPausedUntil) > new Date() ? <Badge variant="outline">Paused marketing until {formatDateTime(person.marketingPausedUntil)}</Badge> : null}
            <span className="numeric">
              Added {formatRelative(person.createdAt)} · {SOURCE_WORDS[person.source]}
            </span>
          </>
        }
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <a href={emailApi.contactExportHref(database.id, person.id)} download title="Everything held about this person, as one JSON document">
                <DownloadIcon />
                Export all of it
              </a>
            </Button>
            {isAdmin ? (
              <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
                <TrashIcon />
                Delete
              </Button>
            ) : null}
          </>
        }
      />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div className="min-w-0 space-y-5">
          <FieldsCard contact={person} />
          <SubscriptionsCard contact={person} />
          <TimelineCard contactId={person.id} />
        </div>
        <div className="min-w-0 space-y-5">
          <SuppressionsCard contact={person} />
          <TrackingCard contact={person} />
          <MessagesCard contactId={person.id} />
          <LinksCard contact={person} />
          <SupportConversations projectId={database.projectId} userIds={[person.userId]} addresses={[person.address]} />
          <CopyField label="Contact ID" value={person.id} />
        </div>
      </div>
      {deleting ? <DeleteContact contact={person} onClose={() => setDeleting(false)} /> : null}
    </div>
  );
}

function DeleteContact({ contact, onClose }: { contact: ContactDetail; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const [erasing, setErasing] = useState(false);
  const [erased, setErased] = useState(false);
  const remove = useAct({
    mutationFn: () => emailApi.deleteContact(database.id, contact.id),
    onSuccess: () => {
      toast.success('Contact deleted.');
      // Away first: this page would read again a contact that has gone.
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    },
  });
  // EM-021, EM-145. In place, since an Admin of this database alone cannot open the project; and the address is never in the address bar.
  if (erasing) {
    const close = () => {
      onClose();
      if (!erased) return;
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    };
    return (
      <Dialog open onOpenChange={(open) => !open && close()}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Erase this person</DialogTitle>
            <DialogDescription>{ERASE_PURPOSE}</DialogDescription>
          </DialogHeader>
          <ErasePanel projectId={database.projectId} initial={{ kind: 'address', id: contact.address, databaseId: database.id }} framed={false} onErased={() => setErased(true)} />
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Delete ${contact.address}?`}
      confirmLabel="Delete the contact"
      pending={remove.isPending}
      onConfirm={() => remove.mutate()}
      description={
        <>
          <p>This deletes their fields, tags, subscriptions and {pluralize(contact.consent.length, 'consent record')}, and the content of their messages. Messages not sent yet are skipped. There is no way back.</p>
          <p>
            <strong className="text-foreground">What stays.</strong> The messages sent still count in reports, without the address. The lists they left and their suppressions are remembered, so that adding or importing the address again cannot subscribe them.
          </p>
          <p>
            If the person asked to be forgotten,{' '}
            <button type="button" className="rounded-sm font-medium text-foreground underline underline-offset-4" onClick={() => setErasing(true)}>
              erase them instead
            </button>
            : it also removes them from suppressions, webhooks and imported files, and offers the project’s other databases.
          </p>
        </>
      }
    >
      <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
    </ConfirmDialog>
  );
}

// --- What may be sent to them -----------------------------------------------

function SuppressionsCard({ contact }: { contact: ContactDetail }) {
  const { canEdit } = usePeople();
  const [adding, setAdding] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{contact.suppression ? 'Suppressed' : 'Not suppressed'}</CardTitle>
        <CardDescription>{contact.suppression ? REASONS[contact.suppression].stops : 'Nothing stops a message to this address.'}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {contact.suppressions.length > 0 ? (
          <ul className="divide-y text-sm">
            {contact.suppressions.map((one) => (
              <li key={one.reason} className="flex flex-wrap items-start justify-between gap-2 py-2.5 first:pt-0">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium">{REASONS[one.reason].label}</p>
                  <p className="numeric text-[13px] text-muted-foreground">
                    {formatDateTime(one.createdAt)} · {SOURCE_WORDS[one.source]}
                  </p>
                  {one.note ? <p className="break-words text-[13px]">{one.note}</p> : null}
                </div>
                <LiftButton address={contact.address} reason={one.reason} source={one.source} />
              </li>
            ))}
          </ul>
        ) : null}
        {canEdit && !contact.suppressions.some((one) => one.reason === 'manual') ? (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            Stop writing to them
          </Button>
        ) : null}
      </CardContent>
      {adding ? <AddSuppressionDialog address={contact.address} onClose={() => setAdding(false)} /> : null}
    </Card>
  );
}

/** EM-251. Nobody but the person turns a refusal into an agreement. */
function TrackingCard({ contact }: { contact: ContactDetail }) {
  const { database, canEdit } = usePeople();
  const refresh = useRefresh();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<'granted' | 'refused'>('refused');
  const [consent, setConsent] = useState('');
  const save = useAct({
    mutationFn: () => emailApi.changeContact(database.id, contact.id, { tracking: { choice, ...(consent.trim() ? { consent: consent.trim() } : {}) } }),
    onSuccess: async () => {
      await refresh();
      toast.success('Their choice is recorded.');
      setOpen(false);
    },
  });
  const words = {
    unknown: 'Nobody has asked them. What they open or click is counted in total, never as theirs.',
    granted: 'They agreed that what they open and click is recorded as theirs.',
    refused: 'They refused. What they open or click is never recorded as theirs, and only they can change that.',
  }[contact.trackingChoice];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Individual tracking: {TRACKING_WORDS[contact.trackingChoice].toLowerCase()}</CardTitle>
        <CardDescription>{words}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Proof records={contact.consent.filter((record) => record.listId === null)} names={new Map()} />
        {canEdit && contact.trackingChoice !== 'refused' ? (
          <Button variant="outline" size="sm" onClick={() => (setChoice(contact.trackingChoice === 'granted' ? 'refused' : 'granted'), setOpen(true))}>
            Record their choice
          </Button>
        ) : null}
      </CardContent>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Record their choice about tracking</DialogTitle>
            <DialogDescription>What the person told you, not what you would like. A refusal can only be taken back by them.</DialogDescription>
          </DialogHeader>
          <RadioGroup aria-label="Their choice" value={choice} onValueChange={(value) => setChoice(value as typeof choice)}>
            {contact.trackingChoice === 'unknown' ? <Choice value="granted" label="They agree" explains="Their opens and clicks are recorded as theirs, from the next message on." /> : null}
            <Choice value="refused" label="They refuse" explains={contact.trackingChoice === 'granted' ? 'What was recorded as theirs until now is deleted.' : 'Their opens and clicks stay counted in total only.'} />
          </RadioGroup>
          {choice === 'granted' ? <ConsentField label="Where did they agree to it?" value={consent} onChange={setConsent} example="Ticked in their account settings, 3 March" /> : null}
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={save.isPending || (choice === 'granted' && consent.trim() === '')} onClick={() => save.mutate()}>
              Record it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

// --- What they received -----------------------------------------------------

/** To its page in the log. */
function MessageLink({ id, children }: { id: string; children: ReactNode }) {
  const { to } = usePlace();
  return (
    <Link className="break-words font-medium underline-offset-4 hover:underline" to={to({ tab: 'messages', panel: 'log', open: id })}>
      {children}
    </Link>
  );
}

function Older({ query }: { query: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown; isFetchNextPageError: boolean; error: unknown } }) {
  return query.hasNextPage ? (
    <div className="space-y-2">
      <Problem>{query.isFetchNextPageError ? errorText(query.error) : null}</Problem>
      <Button variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
        Show older
      </Button>
    </div>
  ) : null;
}

function MessagesCard({ contactId }: { contactId: string }) {
  const { database } = usePeople();
  const messages = useInfiniteQuery({
    queryKey: peopleKey(database.id, 'contact-messages', contactId),
    queryFn: ({ pageParam }) => emailApi.contactMessages(database.id, contactId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const rows = messages.data?.pages.flatMap((page) => page.messages) ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Messages</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {messages.isLoading ? (
          <Skeleton className="h-16" />
        ) : !messages.data ? (
          <Failed error={messages.error} retry={messages.refetch} />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing was sent to them yet.</p>
        ) : (
          <ul className="divide-y text-sm">
            {rows.map((message) => (
              <li key={message.id} className="space-y-0.5 py-2.5 first:pt-0 last:pb-0">
                <MessageLink id={message.id}>{message.subject ?? unwritten(message)}</MessageLink>
                <p className="numeric flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
                  <span>
                    {stateWords(message.state)}
                    {message.reason ? `, ${whyWords(message.reason)}` : ''}
                  </span>
                  <span>{formatDateTime(message.stateAt)}</span>
                  {message.test ? <Badge variant="outline">test</Badge> : null}
                </p>
              </li>
            ))}
          </ul>
        )}
        <Older query={messages} />
      </CardContent>
    </Card>
  );
}

/** EM-020: messages, what became of them and what the person chose, in one order. */
function TimelineCard({ contactId }: { contactId: string }) {
  const { database } = usePeople();
  const timeline = useInfiniteQuery({
    queryKey: peopleKey(database.id, 'timeline', contactId),
    queryFn: ({ pageParam }) => emailApi.timeline(database.id, contactId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const entries = timeline.data?.pages.flatMap((page) => page.timeline) ?? [];
  const subjects = new Map(entries.flatMap(({ kind, details }) => (kind === 'message' && details.subject ? [[details.messageId, details.subject]] : [])));
  return (
    <Card data-testid="contact-timeline">
      <CardHeader>
        <CardTitle>Timeline</CardTitle>
        <CardDescription>Messages, what became of them, what they chose, and what your app reported. Newest first.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {timeline.isLoading ? (
          <Skeleton className="h-24" />
        ) : !timeline.data ? (
          <Failed error={timeline.error} retry={timeline.refetch} />
        ) : entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing has happened yet.</p>
        ) : (
          <ol className="space-y-3 border-l pl-4 text-sm">
            {entries.map((entry, index) => (
              <li key={index} className="grid grid-cols-1 gap-x-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
                <time dateTime={entry.at} className="numeric text-[13px] text-muted-foreground">
                  {formatDateTime(entry.at)}
                </time>
                <div className="min-w-0 break-words">{describeEntry(entry, subjects)}</div>
              </li>
            ))}
          </ol>
        )}
        <Older query={timeline} />
      </CardContent>
    </Card>
  );
}

/** A row without a subject is known by its issue or campaign. */
const unwritten = (message: Parameters<typeof noSubject>[0] & { sendingName: string | null }) => (message.sendingName ? `${message.sendingName}. ${noSubject(message)}` : noSubject(message));

function describeEntry(entry: TimelineEntry, subjects: Map<unknown, unknown>): ReactNode {
  const muted = (text: ReactNode) => <span className="text-muted-foreground">{text}</span>;
  if (entry.kind === 'custom_event') {
    const { name, params } = entry.details;
    return (
      <>
        <span className="font-mono text-[13px]">{name}</span> {muted(Object.entries(params).map(([key, value]) => `${key}: ${String(value)}`).join(', '))}
      </>
    );
  }
  const { kind, details } = entry;
  const code = (value: unknown) => String(value ?? '');
  const source = SOURCE_WORDS[details.source as keyof typeof SOURCE_WORDS];
  if (kind === 'message') {
    return (
      <>
        <MessageLink id={code(details.messageId)}>{details.subject ?? unwritten({ state: code(details.state), storeContent: details.storeContent !== false, contentRemovedAt: (details.contentRemovedAt as string | null) ?? null, sendingName: (details.sendingName as string | null) ?? null })}</MessageLink>{' '}
        {muted(`${KIND_WORDS[code(details.sendingKind)] ?? 'Message'}. ${stateWords(code(details.state))}${details.stateReason ? `, ${whyWords(code(details.stateReason))}` : ''}.`)}
      </>
    );
  }
  if (kind === 'event') {
    const subject = subjects.get(details.messageId);
    return (
      <>
        {EVENT_WORDS[code(details.type)] ?? inWords(code(details.type))}
        {details.bounceClass ? `, ${code(details.bounceClass)}` : ''}
        {Number(details.count) > 1 ? `, ${Number(details.count).toLocaleString()} times` : ''}
        {details.machine ? ', by a machine' : ''}
        {subject ? muted(<> · {String(subject)}</>) : null}
        {details.diagnostic ? <p className="mt-0.5 break-words font-mono text-xs text-muted-foreground">{details.diagnostic}</p> : null}
      </>
    );
  }
  const state = STATE_WORDS[details.state as keyof typeof STATE_WORDS] ?? code(details.state);
  return (
    <>
      <span className="font-medium">{kind === 'tracking' ? `Individual tracking: ${state.toLowerCase()}` : `${details.listName ?? 'A list since deleted'}: ${state.toLowerCase()}`}</span>{' '}
      {muted(
        <>
          {source}
          {details.placement ? <> · {details.placement}</> : null}
          {details.reason ? <> · {details.reason}</> : null}
        </>,
      )}
    </>
  );
}

// --- What the rest of the project knows -------------------------------------

/** EM-020. Asked apart: the profile comes from the event store, and only what the reader may open is answered. */
function LinksCard({ contact }: { contact: ContactDetail }) {
  const { database } = usePeople();
  const links = useQuery({ queryKey: peopleKey(database.id, 'links', contact.id, contact.userId), queryFn: () => emailApi.links(database.id, contact.id), enabled: contact.userId !== null });
  const link = 'font-medium underline-offset-4 hover:underline';
  const none = links.data && links.data.profiles.length + links.data.crashGroups.length + links.data.submissions.length === 0;
  return (
    <Card data-testid="contact-links">
      <CardHeader>
        <CardTitle>Elsewhere in this project</CardTitle>
        <CardDescription>
          {contact.userId === null ? 'Give this contact the user ID your app uses, and their crash reports, submissions and usage appear here.' : 'What carries their user ID, in the databases you can open.'}
        </CardDescription>
      </CardHeader>
      {contact.userId === null ? null : (
        <CardContent className="space-y-4 text-sm">
          {links.isLoading ? <Skeleton className="h-12" /> : null}
          {links.error ? <Failed error={links.error} retry={links.refetch} /> : null}
          {none ? <p className="text-muted-foreground">Nothing yet.</p> : null}
          {links.data && links.data.profiles.length > 0 ? (
            <LinkGroup title="Usage profile">
              {links.data.profiles.map((profile) => (
                <li key={profile.analyticsDatabaseId}>
                  <Link className={link} to={profileHref(profile.analyticsDatabaseId, { kind: 'user', id: contact.userId! })}>
                    {profile.analyticsDatabaseName}
                  </Link>{' '}
                  <span className="text-muted-foreground">last seen {formatRelative(profile.lastSeen)}</span>
                </li>
              ))}
            </LinkGroup>
          ) : null}
          {links.data && links.data.crashGroups.length > 0 ? (
            <LinkGroup title="Crashes that hit them" more={links.data.truncated.crashGroups}>
              {links.data.crashGroups.map((group) => (
                <li key={group.groupId} className="break-words">
                  <Link className={link} to={`/crash-databases/${group.crashDatabaseId}/groups/${group.groupId}`}>
                    {group.title}
                  </Link>{' '}
                  <span className="text-muted-foreground">
                    {pluralize(group.reports, 'report')}, {group.crashDatabaseName}
                  </span>
                </li>
              ))}
            </LinkGroup>
          ) : null}
          {links.data && links.data.submissions.length > 0 ? (
            <LinkGroup title="What they submitted" more={links.data.truncated.submissions}>
              {links.data.submissions.map((submission) => (
                <li key={submission.submissionId} className="break-words">
                  <Link className={link} to={`/databases/${submission.feedbackDatabaseId}/submissions/${submission.submissionId}`}>
                    {submission.firstTextAnswer ?? `Submission of ${formatDateTime(submission.receivedAt)}`}
                  </Link>{' '}
                  <span className="text-muted-foreground">{submission.feedbackDatabaseName}</span>
                </li>
              ))}
            </LinkGroup>
          ) : null}
        </CardContent>
      )}
    </Card>
  );
}

function LinkGroup({ title, more = false, children }: { title: string; more?: boolean; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="text-[13px] font-medium text-muted-foreground">{title}</h4>
      <ul className="max-h-60 space-y-1 overflow-y-auto">{children}</ul>
      {more ? <p className="text-[13px] text-muted-foreground">The 100 newest are shown.</p> : null}
    </section>
  );
}
