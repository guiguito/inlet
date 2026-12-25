import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { SupportState } from '@inlet/shared/support-core';
import { request, type CrashGroupDetail } from '@/lib/api';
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

/** The conversations that carry one of the IDs. `framed`: false inside a card. */
export function SupportConversations({ projectId, framed = true, ...ids }: Ids & { projectId: string | undefined; framed?: boolean }) {
  const body = asked(ids);
  const found = useQuery({
    queryKey: ['support-conversations-of', projectId, body],
    // An address may be among them: in the body, and in no URL.
    queryFn: ({ signal }) => request<{ items: Found[] }>(`/v1/projects/${projectId}/support-conversations/find`, { method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(GIVEN_UP_MS)]) }),
    enabled: projectId !== undefined && Object.keys(body).length > 0,
  });
  const [all, setAll] = useState(false);
  const { again, line, heading } = useUnknown(JSON.stringify(body), found.data?.items, found.isError, found.isFetching, found.refetch);
  const items = found.data?.items ?? [];
  if (items.length === 0 && !line) return null;
  return (
    <Frame title="Support conversations" framed={framed} heading={heading} description={`Those that carry the same ${body.addresses ? 'user ID or address' : 'IDs'}, in the support databases you can open.`}>
      {line ? (
        <Unknown line={line} again={again} none="None carries them." />
      ) : (
        <>
          {/* In the table of the reports, a long word would otherwise widen all of it. */}
          <ul className="space-y-3 text-sm">
            {(all ? items : items.slice(0, SHOWN)).map((one) => (
              <li key={one.id} className="min-w-0 space-y-0.5">
                <Link to={`/support-databases/${one.supportDatabaseId}?tab=inbox&conversation=${one.id}`} dir="auto" title={one.subject} className="line-clamp-2 wrap-anywhere text-left font-medium underline underline-offset-4">
                  {one.subject || 'No subject'}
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
        </>
      )}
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

/** CR-122: how many conversations are linked to a crash group and how many wait for it, each leading to them. `null`: not known. */
export function CrashGroupSupport({ groupId, support, busy, refetch }: { groupId: string; support: CrashGroupDetail['support']; busy: boolean; refetch: () => Promise<unknown> }) {
  const { again, line, heading } = useUnknown(groupId, support ?? undefined, support === null, busy, refetch);
  if (!support?.length && !line) return null;
  return (
    <Frame title="Support" framed heading={heading}>
      {line ? (
        <Unknown line={line} again={again} none="No conversation is linked to this group." />
      ) : (
        <ul className="space-y-1 text-sm">
          {support!.map(({ supportDatabaseId, name, linked, waiting }) => {
            const to = `/support-databases/${supportDatabaseId}?tab=inbox&view=all&crashGroupId=${groupId}`;
            const link = 'numeric font-medium underline underline-offset-4';
            return (
              <li key={supportDatabaseId} className="wrap-anywhere">
                <Link to={to} className={link}>
                  {pluralize(linked, 'conversation')}
                </Link>
                {waiting > 0 ? (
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
      )}
    </Frame>
  );
}

// --- Not known --------------------------------------------------------------------------------------

type Line = 'unknown' | 'asking' | 'none';
/** What stands in place of an answer that did not come. Once it was asked for again, that there is nothing is said too. */
function useUnknown(what: string, items: unknown[] | undefined, failed: boolean, busy: boolean, refetch: () => Promise<unknown>) {
  const [askedFor, setAskedFor] = useState<string | null>(null);
  // Not of the person who was on the page before.
  const wasAsked = askedFor === what;
  const heading = useRef<HTMLHeadingElement>(null);
  const line: Line | null = items ? (items.length === 0 && wasAsked ? 'none' : null) : wasAsked && busy ? 'asking' : failed ? 'unknown' : null;
  const answered = wasAsked && items !== undefined;
  // The button that asked is gone: the keyboard goes on from what it brought.
  useEffect(() => {
    if (answered && (document.activeElement === document.body || document.activeElement === null)) heading.current?.focus({ preventScroll: true });
  }, [answered]);
  const again = () => {
    if (busy) return;
    setAskedFor(what);
    void refetch();
  };
  return { again, line, heading };
}

function Unknown({ line, none, again }: { line: Line; none: string; again: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <p aria-live="polite" className="text-muted-foreground">
        {{ unknown: 'Support did not answer. Whether there are any is not known.', asking: 'Asking again.', none }[line]}
      </p>
      {line === 'none' ? null : (
        <Button variant="outline" size="sm" aria-disabled={line === 'asking'} onClick={again}>
          Try again
        </Button>
      )}
    </div>
  );
}

function Frame({ title, description, framed, heading, children }: { title: string; description?: string; framed: boolean; heading: RefObject<HTMLHeadingElement | null>; children: ReactNode }) {
  const id = useId();
  const head = { ref: heading, id, tabIndex: -1 };
  if (!framed)
    return (
      <section aria-labelledby={id} className="space-y-1.5">
        <h4 {...head} className="text-xs font-medium text-muted-foreground outline-hidden">
          {title}
        </h4>
        {children}
      </section>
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
