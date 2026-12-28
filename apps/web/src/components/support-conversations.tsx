import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { toast } from 'sonner';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SupportState } from '@inlet/shared/support-core';
import { ApiError, request, type CrashGroupDetail, type CurrentUser } from '@/lib/api';
import { isSessionError } from '@/lib/support-inbox';
import { CLAIMED, STATE_WORDS, subjectOf } from '@/components/support/parts';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { pluralize } from '@/lib/format';

/**
 * What the pages of the other capabilities say of support (Customer Support SU-104, Crash Reports CR-122). They always ask, since
 * they cannot know whether their reader has a support database, and neither wait for the answer nor fail with it. Nothing is
 * shown for nothing. "Not known" is said, with a way to ask again, and is never "none".
 */

type Kind = 'user' | 'installation' | 'session' | 'address';
type Proof = 'verified' | 'vouched' | 'claimed';
type Found = {
  supportDatabaseId: string;
  supportDatabaseName: string;
  id: string;
  number: number;
  subject: string;
  state: SupportState;
  assignee: string | null;
  foundBy: { kind: Kind; proof: Proof }[];
};
type Ids = { userIds?: Id[]; installationIds?: Id[]; sessionIds?: Id[]; addresses?: Id[] };
type Id = string | null | undefined;

/** Of the API, for all kinds together. */
const ASKED_MAX = 20;
/** The API answers within a second. Past this the way to it is what hangs. */
const GIVEN_UP_MS = 10_000;
const SHOWN = 5;

/** Those the page has, the first kinds and the first of each before the others. */
function asked(ids: Ids): Record<string, string[]> {
  let left = ASKED_MAX;
  return Object.fromEntries(
    Object.entries(ids).flatMap(([kind, list]) => {
      const some = [...new Set((list ?? []).filter((id): id is string => Boolean(id)))].slice(0, left);
      left -= some.length;
      return some.length > 0 ? [[kind, some]] : [];
    }),
  );
}

/**
 * The conversations that carry one of the IDs. `framed`: false inside a card. `late`: what stands below is drawn already, so that
 * what comes now takes one line, and the rest of its height when it is asked to.
 */
export function SupportConversations({ projectId, framed = true, late = false, except = [], ...ids }: Ids & { projectId: string | undefined; framed?: boolean; late?: boolean; /** Those the page shows already. */ except?: string[] }) {
  const body = asked(ids);
  // Whoever this page is of: another tab may have signed somebody else in (SU-085).
  const reader = useQueryClient().getQueryData<CurrentUser | null>(['session'])?.id;
  const found = useQuery({
    queryKey: ['support-conversations-of', projectId, body, reader],
    // An address may be among them: in the body, and in no URL.
    queryFn: ({ signal }) => request<{ items: Found[] }>(`/v1/projects/${projectId}/support-conversations/find`, { method: 'POST', body, headers: reader ? { 'inlet-as': reader } : {}, signal: AbortSignal.any([signal, AbortSignal.timeout(GIVEN_UP_MS)]) }),
    enabled: projectId !== undefined && Object.keys(body).length > 0,
  });
  const [all, setAll] = useState(false);
  const items = found.data?.items.filter(({ id }) => !except.includes(id));
  const { again, show, line, heading } = useLine(JSON.stringify(body), items, found.isError, found.isFetching, found.refetch, late);
  // The session has ended, or is somebody else's: nothing here is for whoever reads now, and the page says it where it matters.
  if (isSessionError(found.error) || (!items?.length && !line)) return null;
  return (
    <Frame title="Support conversations" framed={framed} heading={heading} line={line && <InPlace line={line} again={again} show={show} none="None carries them." />} description={`Those that carry the same ${body.addresses ? 'user ID or address' : 'IDs'}, in the support databases you can open.`}>
      {/* In the table of the reports, a long word would otherwise widen all of it. */}
      <ul className="space-y-3 text-sm">
        {(all ? (items ?? []) : (items ?? []).slice(0, SHOWN)).map((one) => (
          <li key={one.id} className="min-w-0 space-y-0.5">
            <Link to={`/support-databases/${one.supportDatabaseId}?tab=inbox&conversation=${one.id}`} dir="auto" title={one.subject} className="line-clamp-2 wrap-anywhere text-left font-medium underline underline-offset-4">
              {subjectOf(one.subject)}
            </Link>
            <p className="numeric wrap-anywhere text-xs text-muted-foreground">
              Conversation {one.number} in <bdi>{one.supportDatabaseName}</bdi>, <span className="font-medium text-foreground">{STATE_WORDS[one.state]}</span>. {one.assignee ? <>Assigned to <bdi>{one.assignee}</bdi></> : 'Unassigned'}
            </p>
            <p className="wrap-anywhere text-xs text-muted-foreground">Found by {foundWords(one.foundBy)}</p>
          </li>
        ))}
      </ul>
      {items && items.length > SHOWN ? (
        // One button, so that the keyboard stays on it.
        <Button variant="ghost" size="sm" className="-ml-2 mt-2 h-7 px-2" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show ${items.length - SHOWN} more`}
        </Button>
      ) : null}
      {(found.data?.items.length ?? 0) >= ASKED_MAX && all ? <p className="mt-2 text-xs text-muted-foreground">The 20 latest are shown.</p> : null}
    </Frame>
  );
}

const KINDS: Record<Kind, string> = { user: 'user ID', installation: 'installation ID', session: 'session ID', address: 'address' };
/** SU-104, in the words of the panel of the inbox. */
const PROOFS: [Proof, string][] = [
  ['verified', 'verified'],
  ['vouched', 'given by your backend'],
  ['claimed', CLAIMED],
];
const list = new Intl.ListFormat('en');
const foundWords = (by: Found['foundBy']) =>
  PROOFS.flatMap(([proof, words]) => {
    const kinds = by.filter((one) => one.proof === proof).map(({ kind }) => KINDS[kind]);
    return kinds.length > 0 ? [`${list.format(kinds)} (${words})`] : [];
  }).join('; ');

/** CR-122: how many conversations are linked to a crash group and how many wait for it, each leading to them. `null`: not known. Nothing
 * waits for a group that is not open: those that did come back some seconds after it is resolved, which the page does not see. */
export function CrashGroupSupport({ groupId, isOpen, support, busy, refetch }: { groupId: string; isOpen: boolean; support: CrashGroupDetail['support']; busy: boolean; refetch: () => Promise<unknown> }) {
  const { again, show, line, heading } = useLine(groupId, support ?? undefined, support === null, busy, refetch);
  if (!support?.length && !line) return null;
  return (
    <Frame title="Support" framed heading={heading} line={line && <InPlace line={line} again={again} show={show} none="No conversation is linked to this group." />}>
      <ul className="space-y-1 text-sm">
        {(support ?? []).map(({ supportDatabaseId, name, linked, waiting }) => {
          const to = `/support-databases/${supportDatabaseId}?tab=inbox&view=all&crashGroupId=${groupId}`;
          const link = 'numeric font-medium underline underline-offset-4';
          return (
            <li key={supportDatabaseId} className="wrap-anywhere">
              <Link to={to} className={link}>
                {pluralize(linked, 'conversation')}
              </Link>
              {isOpen && waiting > 0 ? (
                <>
                  ,{' '}
                  <Link to={`${to}&waits=true`} className={link}>
                    {pluralize(waiting, 'waits', 'wait')} for this
                  </Link>
                </>
              ) : null}
              , in <bdi>{name}</bdi>
            </li>
          );
        })}
      </ul>
    </Frame>
  );
}

// --- A submission that became a conversation (SU-070, FR-213) ------------------------------------------

type SubmissionSupport = {
  supportDatabaseId: string;
  name: string;
  mayOpen: boolean;
  conversation: { id: string; number: number; state: SupportState; assignee: string | null; filtered: boolean } | null;
  pending: boolean;
  problem: string | null;
  unreachable: 'no_address' | 'not_linked' | 'suppressed' | 'channel_problem' | null;
};
const PENDING_MS = 3_000;
/** What the support databases that the reader can open have of a submission. */
export function useSubmissionSupport(databaseId: string, submissionId: string) {
  const reader = useQueryClient().getQueryData<CurrentUser | null>(['session'])?.id;
  return useQuery({
    queryKey: ['submission-support', databaseId, submissionId, reader],
    queryFn: async ({ signal }) => (await request<{ databases: SubmissionSupport[] }>(`/v1/feedback-databases/${databaseId}/submissions/${submissionId}/support-conversations`, { signal: AbortSignal.any([signal, AbortSignal.timeout(GIVEN_UP_MS)]) })).databases,
    // A rule opens one within seconds.
    refetchInterval: ({ state }) => (state.data?.some(({ pending }) => pending) ? PENDING_MS : false),
    refetchOnWindowFocus: 'always',
  });
}

const UNREACHABLE: Record<NonNullable<SubmissionSupport['unreachable']>, (name: string) => string> = {
  no_address: () => 'Nobody can receive a reply: the submission holds no address.',
  not_linked: (name) => `Nobody can receive a reply: ${name} is linked to no email database.`,
  suppressed: () => 'Nobody can receive a reply: nothing is sent to the address of the submission, which is suppressed in the linked email database.',
  channel_problem: (name) => `No reply can leave now: the email of ${name} does not work. Its Channels say why.`,
};

export function SubmissionSupportCard({ databaseId, submissionId }: { databaseId: string; submissionId: string }) {
  const read = useSubmissionSupport(databaseId, submissionId);
  const [opening, setOpening] = useState<SubmissionSupport | null>(null);
  const { again, show, line, heading } = useLine(submissionId, read.data, read.isError && read.data === undefined, read.isFetching, read.refetch);
  const box = useRef<HTMLUListElement>(null);
  if (isSessionError(read.error) || (!read.data?.length && !line)) return null;
  return (
    <Frame title="Support" framed heading={heading} line={line && <InPlace line={line} again={again} show={show} none="No support database that you can open." />}>
      <ul ref={box} className="space-y-3 text-sm">
        {(read.data ?? []).map((one) => (
          <li key={one.supportDatabaseId} data-support={one.supportDatabaseId} className="min-w-0 space-y-1 wrap-anywhere">
            {one.conversation ? (
              <>
                <Link to={`/support-databases/${one.supportDatabaseId}?tab=inbox&view=all&conversation=${one.conversation.id}`} className="numeric font-medium underline underline-offset-4">
                  Conversation {one.conversation.number}
                </Link>
                <p className="text-xs text-muted-foreground">
                  In <bdi>{one.name}</bdi>, <span className="font-medium text-foreground">{one.conversation.filtered ? 'in Filtered' : STATE_WORDS[one.conversation.state]}</span>. {one.conversation.assignee ? <>Assigned to <bdi>{one.conversation.assignee}</bdi></> : 'Unassigned'}
                </p>
              </>
            ) : (
              <>
                <p>
                  No conversation in <bdi className="font-medium">{one.name}</bdi> was opened from it.
                </p>
                {one.pending ? <p className="text-xs text-muted-foreground">A rule asks for one: Inlet opens it by itself{one.problem ? `, and tries again. ${one.problem}` : ' within seconds.'}</p> : one.problem ? <p className="text-xs text-muted-foreground">A rule asked for one, and it could not be opened. {one.problem}</p> : null}
                {one.mayOpen ? (
                  <Button variant="outline" size="sm" onClick={() => setOpening(one)}>
                    Open a conversation
                    {(read.data?.length ?? 0) > 1 ? <span className="sr-only"> in {one.name}</span> : null}
                  </Button>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
      {opening ? (
        <OpenFromSubmission
          feedbackDatabaseId={databaseId}
          submissionId={submissionId}
          support={opening}
          again={read.refetch}
          onClose={() => setOpening(null)}
          onDone={() => box.current?.querySelector<HTMLElement>(`[data-support="${opening.supportDatabaseId}"] a`)}
        />
      ) : null}
    </Frame>
  );
}

function OpenFromSubmission({ feedbackDatabaseId, submissionId, support, again, onClose, onDone }: { feedbackDatabaseId: string; submissionId: string; support: SubmissionSupport; again: () => Promise<unknown>; onClose: () => void; onDone: () => HTMLElement | null | undefined }) {
  const reader = useQueryClient().getQueryData<CurrentUser | null>(['session'])?.id;
  // One dialog, one conversation, however often its button is pressed after an answer that was lost.
  const key = useRef(crypto.randomUUID());
  const shown = async () => {
    await again();
    onClose();
    // The button that was pressed is gone: the keyboard goes on from the conversation.
    window.setTimeout(() => (document.activeElement === document.body || document.activeElement === null) && onDone()?.focus(), 60);
  };
  const open = useAct({
    mutationFn: () => request<{ conversationId: string; number: number }>(`/v1/support-databases/${support.supportDatabaseId}/conversations`, { method: 'POST', headers: { 'idempotency-key': key.current, ...(reader ? { 'inlet-as': reader } : {}) }, body: { from: 'submission', feedbackDatabaseId, submissionId } }),
    onSuccess: async ({ number }) => {
      await shown();
      toast.success(`Conversation ${number} is open.`);
    },
    onError: async (error) => {
      if (!(error instanceof ApiError) || error.code !== 'submission_has_conversation') return;
      // A colleague, or a rule, was first: theirs is what the page shows.
      await shown();
      toast(error.message);
    },
  });
  return (
    <ConfirmDialog
      open
      harmless
      onOpenChange={(next) => !next && !open.isBusy() && onClose()}
      title="Open a conversation from this submission?"
      confirmLabel="Open a conversation"
      pendingLabel="Opening"
      pending={open.isPending}
      onConfirm={() => open.mutate()}
      description={
        <>
          <p>
            It is in <bdi className="font-medium text-foreground">{support.name}</bdi>, and begins with the answers, each under its question, and copies of the images. Nothing is sent: the person hears of it with your first reply.
          </p>
          {support.unreachable ? <p className="font-medium text-foreground">{UNREACHABLE[support.unreachable](support.name)}</p> : null}
        </>
      }
    >
      <Problem>{open.error ? errorText(open.error, 'Inlet did not answer, so it may have been opened. Press again: it is not opened twice.') : null}</Problem>
    </ConfirmDialog>
  );
}

// --- One line in its place --------------------------------------------------------------------------

type Line = 'unknown' | 'asking' | 'none' | 'late';
/** What stands in place of an answer that did not come, or came too late. Once it was asked for again, that there is nothing is said too. */
function useLine(what: string, items: unknown[] | undefined, failed: boolean, busy: boolean, refetch: () => Promise<unknown>, late = false) {
  const [askedFor, setAskedFor] = useState<string | null>(null);
  const [shownFor, setShownFor] = useState<string | null>(null);
  // Not of the person who was on the page before.
  const wasAsked = askedFor === what;
  const heading = useRef<HTMLHeadingElement>(null);
  /** Whether it was late when it came. What is below may be drawn after it. */
  const came = useRef<{ what: string; late: boolean } | null>(null);
  if (items && came.current?.what !== what) came.current = { what, late };
  const closed = items !== undefined && came.current!.late && !wasAsked && shownFor !== what;
  const line: Line | null = items ? (items.length === 0 ? (wasAsked ? 'none' : null) : closed ? 'late' : null) : wasAsked && busy ? 'asking' : failed ? 'unknown' : null;
  const opened = (wasAsked && items !== undefined) || shownFor === what;
  // The button that was pressed is gone: the keyboard goes on from what it brought.
  useEffect(() => {
    if (opened && (document.activeElement === document.body || document.activeElement === null)) heading.current?.focus({ preventScroll: true });
  }, [opened]);
  const again = () => {
    if (busy) return;
    setAskedFor(what);
    void refetch();
  };
  return { again, show: () => setShownFor(what), line, heading };
}

function InPlace({ line, none, again, show }: { line: Line; none: string; again: () => void; show: () => void }) {
  return (
    <>
      <p aria-live="polite" className="col-span-2 row-start-2 text-[13px] text-muted-foreground">
        {{ unknown: 'Not known: support did not answer.', asking: 'Asking again.', none, late: 'Found after the rest.' }[line]}
      </p>
      {line === 'none' ? null : (
        <Button variant="outline" size="sm" className="col-start-2 row-start-1" aria-disabled={line === 'asking'} onClick={line === 'late' ? show : again}>
          {line === 'late' ? 'Show' : 'Try again'}
        </Button>
      )}
    </>
  );
}

/** The heading and the button, and under both the sentence, which has the whole width. */
const LINE = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1';
function Frame({ title, description, framed, heading, line, children }: { title: string; description?: string; framed: boolean; heading: RefObject<HTMLHeadingElement | null>; line: ReactNode; children: ReactNode }) {
  const id = useId();
  const head = { ref: heading, id, tabIndex: -1 };
  if (!framed)
    return (
      <section aria-labelledby={id} className={line ? LINE : 'space-y-1.5'}>
        <h4 {...head} className="text-xs font-medium text-muted-foreground outline-hidden">
          {title}
        </h4>
        {line || children}
      </section>
    );
  if (line)
    return (
      <Card role="region" aria-labelledby={id} className={cn(LINE, 'px-5 py-3')}>
        <CardTitle {...head} className="outline-hidden">
          {title}
        </CardTitle>
        {line}
      </Card>
    );
  return (
    <Card role="region" aria-labelledby={id}>
      <CardHeader className={cn(!description && 'pb-2')}>
        <CardTitle {...head} className="outline-hidden">
          {title}
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
