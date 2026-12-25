import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlertIcon } from 'lucide-react';
import { profileHref } from '@/lib/analytics-profiles';
import { inboxApi, isSessionError, type ContextParts, type CrashLink, type FoundBy, type PartName, type SupportConversation } from '@/lib/support-inbox';
import { stateWords } from '@/components/email/message-words';
import { errorText, usePlace } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { askAgain, crashWord, useLinking } from './link-dialog';
import { CLAIMED, STATE_WORDS } from './parts';

/**
 * What else Inlet knows of the person (Customer Support SU-072, SU-100 to SU-103): each part of it, and how it stands in the
 * panel. `requester-panel.tsx` puts them in their order. All that others wrote here is text, and may be of any length.
 */

// --- Reading a part -------------------------------------------------------------------------------

/**
 * One part, asked when the conversation is opened, and again when its person turns out to be somebody else than was known: what
 * was found for the one never stands beside the other. Leaving the conversation gives the request up.
 */
export function usePart<Name extends PartName>(databaseId: string, { id, requester }: SupportConversation, part: Name, country?: string) {
  const queryClient = useQueryClient();
  const who = JSON.stringify([requester.userId, requester.userIdVerified, requester.email, requester.emailCertainty, requester.deviceId, requester.installationId]);
  const queryKey = ['support-context', databaseId, id, part, who, requester.sessionId, country ?? null];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => inboxApi.context(databaseId, id, part, country, signal),
    // Another session or country of the same person: what is there stays until the answer comes.
    placeholderData: (held, before) => (before?.queryKey[4] === who ? held : undefined),
    staleTime: Infinity,
    gcTime: 0,
  });
  return {
    data: query.data,
    error: query.error,
    isFetching: query.isFetching,
    again: () => askAgain(queryClient, queryKey, query.refetch),
  };
}
export type Read<Data> = { data: Data | undefined; error: unknown; isFetching: boolean; again: () => Promise<boolean> };

// --- How a part stands in the panel ---------------------------------------------------------------

export function Section({ title, hint, takesFocus = false, children }: { title: string; hint?: string; takesFocus?: boolean; children: ReactNode }) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // It takes the place of the button that asked for it.
  useEffect(() => {
    if (takesFocus && (document.activeElement === document.body || document.activeElement === null)) heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section aria-labelledby={id} className="space-y-2 border-t px-4 py-4 first:border-t-0">
      <div>
        <h3 ref={heading} id={id} tabIndex={-1} className="text-[13px] font-semibold outline-hidden focus-visible:outline-hidden">
          {title}
        </h3>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * A part among the others. One with nothing is not there. One that failed, or that came after the others were drawn (`late`),
 * has a line of one height in its place, and opens when it is asked to: nothing moves under a pointer by itself.
 */
export function Slot<Data>({ title, read, late, opened, onOpen, has, children }: { title: string; read: Read<Data>; late: boolean; opened: boolean; onOpen: () => void; has: (data: Data) => boolean; children: (data: Data) => ReactNode }) {
  const hadLine = useRef(false);
  const { data, error, isFetching } = read;
  const something = data !== undefined && has(data);
  if (data !== undefined && (opened || !late)) {
    if (something) return <Section title={title} takesFocus={hadLine.current}>{children(data)}</Section>;
    if (!hadLine.current) return null;
  }
  // Said once, over the page.
  if (data === undefined && isSessionError(error)) return null;
  hadLine.current = true;
  const [words, action] = data !== undefined ? (something ? ['Found after the rest.', 'Show'] : ['Nothing found.', null]) : error ? ['This could not be read.', 'Try again'] : opened && isFetching ? ['Asked again. No answer yet.', 'Try again'] : ['No answer yet.', 'Try again'];
  return (
    <section aria-label={title} className="flex min-h-18 items-center justify-between gap-2 border-t px-4 py-3">
      <div className="min-w-0">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {words}
        </p>
      </div>
      {action ? (
        <Button
          variant="outline"
          size="sm"
          aria-label={`${action}: ${title}`}
          onClick={() => {
            onOpen();
            if (!something) void read.again();
          }}
        >
          {action}
        </Button>
      ) : null}
    </section>
  );
}

const CLAIMS: Record<FoundBy['kind'], string> = { user: 'a user ID', installation: 'an installation ID', session: 'a session ID', address: 'an address', device: 'a device' };
const list = new Intl.ListFormat('en');
/** SU-103, in its words, before anything it is about. */
function Warning({ claimed }: { claimed: FoundBy['kind'][] }) {
  return claimed.length === 0 ? null : (
    <p role="note" className="flex gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>Found by {list.format(claimed.map((kind) => CLAIMS[kind]))} this person claims. Do not disclose account details on that basis alone.</span>
    </p>
  );
}

const KINDS: Record<FoundBy['kind'], string> = { user: 'user ID', installation: 'installation ID', session: 'a session of this conversation', address: 'address', device: 'the same device' };
const PROOFS = [
  ['verified', 'verified'],
  ['vouched', 'given by your backend'],
  ['claimed', CLAIMED],
] as const;
function Found({ by }: { by: FoundBy[] }) {
  const ways = PROOFS.flatMap(([proof, words]) => {
    const kinds = by.filter((one) => one.proof === proof).map(({ kind }) => KINDS[kind]);
    return kinds.length > 0 ? [`${list.format(kinds)} (${words})`] : [];
  });
  return ways.length > 0 ? <p className={SMALL}>Found by {ways.join('; ')}</p> : null;
}

const SMALL = 'break-words text-xs text-muted-foreground';
const LINK = 'line-clamp-3 break-words text-left text-[13px] font-medium underline underline-offset-4';
const By = ({ children }: { children: ReactNode }) => (
  <p dir="auto" className={`${SMALL} text-left`}>
    {children}
  </p>
);

/** The first few, and the others when they are asked for. `stays`: shown whatever its place. */
function Some<Item>({ items, shown = 3, stays = () => false, keyOf, label, children }: { items: Item[]; shown?: number; stays?: (item: Item) => boolean; keyOf: (item: Item, index: number) => string; label: string; children: (item: Item) => ReactNode }) {
  const [all, setAll] = useState(false);
  const first = items.filter((item, index) => index < shown || stays(item));
  const more = items.length - first.length;
  return (
    <div className="space-y-2.5">
      <ul aria-label={label} className="space-y-3">
        {(all ? items : first).map((item, index) => (
          <li key={keyOf(item, index)} className="min-w-0 space-y-0.5">
            {children(item)}
          </li>
        ))}
      </ul>
      {more > 0 ? (
        // One button, so that the keyboard stays on it.
        <Button variant="ghost" size="sm" className="-ml-2 h-7 px-2" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show ${more} more`}
          <span className="sr-only">: {label}</span>
        </Button>
      ) : null}
    </div>
  );
}

// --- Crashes ----------------------------------------------------------------------------------------

type Linkable = { databaseId: string; conversation: SupportConversation; editable: boolean };
const crashState = (state: 'open' | 'resolved' | 'ignored', resolvedIn: string | null) => (
  <span className="font-medium text-foreground">
    {{ open: 'Open', resolved: 'Resolved', ignored: 'Ignored' }[state]}
    {state === 'resolved' && resolvedIn ? (
      <>
        {' '}
        in <bdi className="break-all">{resolvedIn}</bdi>
      </>
    ) : null}
  </span>
);
const crashHref = (crash: { crashDatabaseId: string; groupId: string }) => `/crash-databases/${crash.crashDatabaseId}/groups/${crash.groupId}`;

/** Linked or not, one button, so that the keyboard stays on it. */
function LinkRow({ databaseId, conversation, editable, group, linked, title }: Linkable & { group: { crashDatabaseId: string | null; groupId: string }; linked: boolean; title: string }) {
  const act = useLinking(databaseId, conversation.id);
  return (
    <>
      {linked && conversation.snoozedGroup === group.groupId ? <p className={SMALL}>This conversation waits for it.{editable ? ' Removing the link ends that.' : ''}</p> : null}
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        {linked ? <Badge>Linked</Badge> : null}
        {editable ? (
          <Button variant="outline" size="sm" className="h-7 px-2.5" aria-disabled={act.isPending} aria-label={linked ? `Remove the link to ${title}` : `Link ${title}`} onClick={() => act.mutate(linked ? { crashDatabaseId: null, groupId: group.groupId } : group)}>
            {linked ? 'Remove the link' : 'Link'}
          </Button>
        ) : null}
      </div>
      <Problem>{act.error ? errorText(act.error) : null}</Problem>
    </>
  );
}

/** SU-101: those of the conversation's sessions come first, and are said to be. */
export function Crashes({ part, links, ...rest }: Linkable & { part: ContextParts['crashes']; links: CrashLink[] | undefined }) {
  const linkOf = (id: string) => links?.find(({ groupId }) => groupId === id);
  const isLinked = (crash: { groupId: string; linked: boolean }) => (links ? linkOf(crash.groupId) !== undefined : crash.linked);
  return (
    <>
      <Warning claimed={part.claimed} />
      <Some items={part.items} stays={(crash) => isLinked(crash) || crash.by.some(({ kind }) => kind === 'session')} keyOf={({ groupId }) => groupId} label="Crashes">
        {(crash) => {
          // The links are read again when something happens to a crash: they know better how it stands.
          const link = linkOf(crash.groupId);
          const { state, resolvedIn } = link?.readable ? link : crash;
          return (
            <>
              <Link to={crashHref(crash)} dir="auto" title={crash.title} className={LINK}>
                {crash.title}
              </Link>
              <p className={`numeric ${SMALL}`}>
                {crashState(state, resolvedIn)}, {pluralize(crash.reports, 'report')}, the last <span title={formatDateTime(crash.lastReceivedAt)}>{formatRelative(crash.lastReceivedAt)}</span>
              </p>
              <By>{crash.crashDatabaseName}</By>
              <Found by={crash.by} />
              <LinkRow {...rest} group={crash} linked={isLinked(crash)} title={crash.title} />
            </>
          );
        }}
      </Some>
    </>
  );
}

/** SU-072: the links to groups that nothing of the person led to. */
export function LinkedCrashes({ links, ...rest }: Linkable & { links: CrashLink[] }) {
  return (
    <Some items={links} shown={10} keyOf={({ groupId }) => groupId} label="Linked crashes">
      {(link) => (
        <>
          {link.readable ? (
            <>
              <Link to={crashHref(link)} dir="auto" title={link.title} className={LINK}>
                {link.title}
              </Link>
              <p className={SMALL}>{crashState(link.state, link.resolvedIn)}</p>
              <By>{link.crashDatabaseName}</By>
            </>
          ) : (
            <p className="text-[13px]">{crashWord(link)}</p>
          )}
          <LinkRow {...rest} group={{ crashDatabaseId: null, groupId: link.groupId }} linked title={link.readable ? link.title : crashWord(link).replace(/^A/, 'a')} />
        </>
      )}
    </Some>
  );
}

// --- The rest of Inlet --------------------------------------------------------------------------------

/** SU-100. */
export function OtherConversations({ part }: { part: ContextParts['conversations'] }) {
  const { to } = usePlace();
  return (
    <>
      <Warning claimed={part.claimed} />
      <Some items={part.items} keyOf={({ id }) => id} label="Other conversations">
        {(other) => (
          <>
            <Link to={to({ conversation: other.id, about: null })} dir="auto" className={LINK}>
              {other.subject || 'No subject'}
            </Link>
            <p className={`numeric ${SMALL}`}>
              Conversation {other.number}, <span className="font-medium text-foreground">{STATE_WORDS[other.state]}</span>, <span title={formatDateTime(other.lastEntryAt)}>{formatRelative(other.lastEntryAt)}</span>
            </p>
            <Found by={other.foundBy} />
          </>
        )}
      </Some>
    </>
  );
}

export function Submissions({ part }: { part: ContextParts['submissions'] }) {
  return (
    <>
      <Warning claimed={part.claimed} />
      <Some items={part.items} keyOf={({ submissionId }) => submissionId} label="Submissions">
        {(one) => (
          <>
            <Link to={`/databases/${one.feedbackDatabaseId}/submissions/${one.submissionId}`} dir="auto" className={LINK}>
              {one.firstTextAnswer || 'A submission without text'}
            </Link>
            <p className={`numeric ${SMALL}`} title={formatDateTime(one.receivedAt)}>
              {formatRelative(one.receivedAt)}
            </p>
            <By>{one.feedbackDatabaseName}</By>
            <Found by={one.by} />
          </>
        )}
      </Some>
    </>
  );
}

type Usage = ContextParts['usage']['databases'][number];
/** Nobody is `ok` without a profile, and is not shown. No answer is, since it is not nobody. */
export const usageShown = ({ databases }: ContextParts['usage']) => databases.filter(({ answer, profile }) => answer === 'unavailable' || profile !== null);
export function UsageOf({ part, again }: { part: ContextParts['usage']; again: () => void }) {
  const line = ({ id, name, answer, profile, events, by }: Usage) => {
    // Whose profile it is, and so whose page it leads to.
    const ofUser = by.some(({ kind }) => kind === 'user') && profile?.userId;
    return (
      <div key={id} className="space-y-1.5">
        <By>{name}</By>
        {profile ? (
          <>
            <Link to={profileHref(id, ofUser ? { kind: 'user', id: ofUser } : { kind: 'installation', id: profile.installationId })} className={LINK}>
              Usage profile
            </Link>
            <p className={`numeric ${SMALL}`}>
              {profile.lastSeen ? `Last here ${formatRelative(profile.lastSeen)}` : 'Last here at an unknown time'}
              {profile.firstSeen ? `, first on ${formatDateTime(profile.firstSeen)}` : ''}
              {profile.installations > 1 ? `, on ${pluralize(profile.installations, 'installation')}` : ''}.
            </p>
            {!ofUser && profile.userId ? (
              <p className={SMALL}>
                Signed in there as <bdi className="break-all font-mono">{profile.userId}</bdi>
              </p>
            ) : null}
            <Found by={by} />
            {events.length > 0 ? (
              <div className="space-y-1 pt-1">
                <p className="text-xs font-medium">Before their latest message</p>
                <Some items={events} shown={5} keyOf={(_, index) => String(index)} label={`Events in ${name}`}>
                  {(event) => (
                    <p className="flex items-baseline justify-between gap-2 text-xs">
                      <span dir="auto" title={event.name} className="min-w-0 truncate text-left font-mono">
                        {event.name}
                      </span>
                      <time dateTime={event.at} title={formatDateTime(event.at)} className="numeric shrink-0 text-muted-foreground">
                        {formatRelative(event.at)}
                      </time>
                    </p>
                  )}
                </Some>
              </div>
            ) : null}
          </>
        ) : null}
        {answer === 'ok' ? null : (
          <div className="flex items-center justify-between gap-2 rounded-md border bg-rail px-2.5 py-1.5 text-xs">
            <span>{answer === 'partial' ? 'The older events did not come in time.' : 'The event store did not answer. Whether they used the app is not known.'}</span>
            <Button variant="outline" size="sm" className="h-7 px-2" aria-label={`Try again: usage in ${name}`} onClick={again}>
              Try again
            </Button>
          </div>
        )}
      </div>
    );
  };
  return (
    <>
      <Warning claimed={part.claimed} />
      <div className="space-y-4">{usageShown(part).map(line)}</div>
    </>
  );
}

export const emailShown = ({ databases }: ContextParts['email']) => databases.filter(({ contact, messages, suppressed }) => contact !== null || messages.length > 0 || suppressed);
export function EmailOf({ part }: { part: ContextParts['email'] }) {
  return (
    <>
      <Warning claimed={part.claimed} />
      <div className="space-y-4">
        {emailShown(part).map(({ id, name, contact, messages, suppressed, by }) => (
          <div key={id} className="space-y-1.5">
            <By>{name}</By>
            {contact ? (
              <Link to={`/email-databases/${id}?tab=people&open=${contact.id}`} dir="auto" className={`${LINK} break-all`}>
                {contact.address}
              </Link>
            ) : (
              <p className={SMALL}>Nobody in this database has the address.</p>
            )}
            {suppressed ? <Badge variant="destructive">Address suppressed</Badge> : null}
            <Found by={by} />
            {messages.length > 0 ? (
              <Some items={messages} keyOf={(message) => message.id} label={`Messages from ${name}`}>
                {(message) => (
                  <>
                    <p dir="auto" className="line-clamp-2 break-words text-left text-xs">
                      {message.subject ?? 'Its content was deleted'}
                    </p>
                    <p className={`numeric ${SMALL}`} title={formatDateTime(message.at)}>
                      {stateWords(message.state)}, {formatRelative(message.at)}
                    </p>
                  </>
                )}
              </Some>
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
}

// --- What their app receives ----------------------------------------------------------------------------

const LONG = 160;
/** A value of the configuration as text, whole when it is asked for. */
function Value({ value }: { value: unknown }) {
  const words = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  const [all, setAll] = useState(false);
  if (words === '') return <span className="text-muted-foreground">Empty</span>;
  return (
    <>
      <bdi className="break-all font-mono">{all || words.length <= LONG ? words : `${words.slice(0, LONG)}…`}</bdi>
      {words.length > LONG ? (
        <button type="button" className="ms-1 font-medium underline underline-offset-4" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Less' : 'All of it'}
        </button>
      ) : null}
    </>
  );
}

const at = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
/** SU-102. A country is the reader's to give: a conversation holds none. */
export function Received({ part, busy, onCountry }: { part: ContextParts['config']; busy: boolean; onCountry: (country: string | undefined) => void }) {
  const [typed, setTyped] = useState('');
  const id = useId();
  return (
    <>
      <Warning claimed={part.claimed} />
      <p aria-live="polite" className={SMALL}>
        Computed at {at.format(new Date(part.computedAt))} from what this conversation carries, {part.country ? `for the country ${part.country}` : 'without a country'}. Their app may still hold an earlier answer.
      </p>
      {part.databases.map(({ id: databaseId, name, version, parameters }) => (
        <div key={databaseId} className="space-y-1">
          <By>
            {name}, version {version}
          </By>
          {parameters.length === 0 ? (
            <p className="text-[13px]">Every value is its default.</p>
          ) : (
            <details className="text-[13px]">
              <summary className="cursor-pointer font-medium">{pluralize(parameters.length, 'value is not its default', 'values are not their default')}</summary>
              <ul className="space-y-3 pt-2.5">
                {parameters.map((one) => (
                  <li key={one.key} className="space-y-0.5 text-xs">
                    <p dir="auto" className="break-all text-left font-mono font-medium">
                      {one.key}
                    </p>
                    <p>
                      <Value value={one.value} />
                    </p>
                    <p className="text-muted-foreground">
                      Default: <Value value={one.defaultValue} />
                    </p>
                    {one.condition !== null ? (
                      <p className={SMALL}>
                        By the condition <bdi>{one.condition}</bdi>
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ))}
      <form
        className="space-y-1"
        onSubmit={(event) => {
          event.preventDefault();
          onCountry(typed.toUpperCase() || undefined);
        }}
      >
        <label htmlFor={id} className="text-xs font-medium">
          Country, in two letters
        </label>
        <div className="flex gap-2">
          <Input id={id} className="h-8 w-16 uppercase" maxLength={2} pattern="[A-Za-z]{2}" title="Two letters, such as FR" autoComplete="off" spellCheck={false} value={typed} onChange={(event) => setTyped(event.target.value)} />
          <Button type="submit" variant="outline" size="sm" aria-disabled={busy}>
            Compute again
          </Button>
        </div>
      </form>
    </>
  );
}
