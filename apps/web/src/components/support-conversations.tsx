import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SupportState } from '@inlet/shared/support-core';
import { request, type CrashGroupDetail, type CurrentUser } from '@/lib/api';
import { isSessionError } from '@/lib/support-inbox';
import { CLAIMED, STATE_WORDS } from '@/components/support/parts';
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
export function SupportConversations({ projectId, framed = true, late = false, ...ids }: Ids & { projectId: string | undefined; framed?: boolean; late?: boolean }) {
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
  const { again, show, line, heading } = useLine(JSON.stringify(body), found.data?.items, found.isError, found.isFetching, found.refetch, late);
  const items = found.data?.items ?? [];
  // The session has ended, or is somebody else's: nothing here is for whoever reads now, and the page says it where it matters.
  if (isSessionError(found.error) || (items.length === 0 && !line)) return null;
  return (
    <Frame title="Support conversations" framed={framed} heading={heading} line={line && <InPlace line={line} again={again} show={show} none="None carries them." />} description={`Those that carry the same ${body.addresses ? 'user ID or address' : 'IDs'}, in the support databases you can open.`}>
      {/* In the table of the reports, a long word would otherwise widen all of it. */}
      <ul className="space-y-3 text-sm">
        {(all ? items : items.slice(0, SHOWN)).map((one) => (
          <li key={one.id} className="min-w-0 space-y-0.5">
            <Link to={`/support-databases/${one.supportDatabaseId}?tab=inbox&conversation=${one.id}`} dir="auto" title={one.subject} className="line-clamp-2 wrap-anywhere text-left font-medium underline underline-offset-4">
              {SEEN.test(one.subject) ? one.subject : 'No subject'}
            </Link>
            <p className="numeric wrap-anywhere text-xs text-muted-foreground">
              Conversation {one.number} in <bdi>{one.supportDatabaseName}</bdi>, <span className="font-medium text-foreground">{STATE_WORDS[one.state]}</span>. {one.assignee ? <>Assigned to <bdi>{one.assignee}</bdi></> : 'Unassigned'}
            </p>
            <p className="wrap-anywhere text-xs text-muted-foreground">Found by {foundWords(one.foundBy)}</p>
          </li>
        ))}
      </ul>
      {items.length > SHOWN ? (
        // One button, so that the keyboard stays on it.
        <Button variant="ghost" size="sm" className="-ml-2 mt-2 h-7 px-2" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show ${items.length - SHOWN} more`}
        </Button>
      ) : null}
      {items.length >= ASKED_MAX && all ? <p className="mt-2 text-xs text-muted-foreground">The 20 latest are shown.</p> : null}
    </Frame>
  );
}

/** A character that somebody can see: a subject of others alone would leave a link of nothing. */
const SEEN = /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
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
