import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, RefreshCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { isSessionError, useSessionState, type SupportContext, type SupportConversation } from '@/lib/support-inbox';
import { usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime, languageName } from '@/lib/format';
import { cn } from '@/lib/utils';
import { blockIn } from './conversation-dialogs';
import { Caution, Crashes, EmailOf, LinkedCrashes, Named, OtherConversations, Received, Section, Slot, Submissions, UsageOf, claimedOf, emailShown, identityOf, useFocusKept, usageShown, usePart, type Read } from './context-panel';
import { STAY_MS, askAgain, linksKey, useCrashLinks } from './link-dialog';
import { People, hasPeople, isAddressGiven, useLinkedEmail } from './participants';
import { CLAIMED, personName } from './parts';

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="break-words text-left text-[13px]" dir="auto">
      {children}
    </dd>
  </div>
);

const SURE = { verified: 'verified', vouched: 'given by your backend', claimed: CLAIMED, given: 'given by your team' } as const;
/** SU-103: an ID or an address, and how sure it is, on one line. */
const Known = ({ label, hidden = false, sure, children }: { label: string; hidden?: boolean; sure: keyof typeof SURE | null; children: ReactNode }) => (
  <div>
    <dt className={hidden ? 'sr-only' : 'inline text-muted-foreground'}>{label}</dt>{' '}
    <dd className="inline">
      <bdi>{children}</bdi>{' '}
      {sure ? <span className={cn(sure === 'claimed' && 'font-semibold')}>{SURE[sure]}</span> : null}
    </dd>
  </div>
);

const appOf = (context: SupportContext | null) => [context?.app?.version, context?.app?.build ? `(${context.app.build})` : null].filter(Boolean).join(' ') || null;
const systemOf = (context: SupportContext | null) => [context?.os?.name, context?.os?.version].filter(Boolean).join(' ') || null;
const PLATFORMS: Record<string, string> = { ios: 'iOS', android: 'Android', macos: 'macOS', windows: 'Windows', linux: 'Linux', web: 'Web' };
const SOURCES = { app: 'The app', team: 'Your team wrote first', backend: 'Added by your backend', email: 'By email', submission: 'A submission' } as const;

/** How long the panel waits for its slowest part before it draws those after it. Of the API, only the usage has a limit, of a second. */
const PATIENCE_MS = 1_500;

type Props = { databaseId: string; conversation: SupportConversation; editable: boolean; userId: string; nameOf: (id: string) => string; /** The conversation this one became part of. */ onMerged: (into: string) => void };
/** The panel of one conversation. Once its person is known as somebody else, it begins anew, and the keyboard stays in it. */
export function RequesterPanel(props: Props) {
  const box = useRef<HTMLDivElement>(null);
  useFocusKept(box);
  return (
    <div ref={box}>
      <PersonPanel key={identityOf(props.conversation)} {...props} />
    </div>
  );
}

/**
 * SU-100 to SU-103: who writes, how sure that is, from what, and what else Inlet knows of them.
 *
 * Who it is comes first, with its warning, and never waits. Then what was found, crashes before all else. The parts are asked
 * together, once the reader stays, and drawn from the top: each when those above it have answered, so that nothing is pushed
 * down. After `PATIENCE_MS` all are, and one that is late keeps a line in its place (`Slot`).
 */
function PersonPanel({ databaseId, conversation, editable, userId, nameOf, onMerged }: Props) {
  const { to } = usePlace();
  const queryClient = useQueryClient();
  const { requester, firstContext, latestContext, attributes, language, source, sourceLabel, continues } = conversation;
  const blocks = useQuery({ queryKey: ['support-blocks', databaseId], queryFn: () => api.listSupportBlocks(databaseId) });
  const block = blockIn(blocks.data, requester);
  const claimed = claimedOf(conversation);
  const app = [
    { label: 'Version', first: appOf(firstContext), latest: appOf(latestContext) },
    { label: 'Platform', first: firstContext?.platform ?? null, latest: latestContext?.platform ?? null },
    { label: 'System', first: systemOf(firstContext), latest: systemOf(latestContext) },
  ].filter(({ first, latest }) => first || latest);
  const word = (value: string | null) => (value ? (PLATFORMS[value] ?? value) : 'Not given');
  const given = Object.entries(attributes);

  const [country, setCountry] = useState<string>();
  const crashes = usePart(databaseId, conversation, 'crashes');
  const others = usePart(databaseId, conversation, 'conversations');
  const usage = usePart(databaseId, conversation, 'usage');
  const submissions = usePart(databaseId, conversation, 'submissions');
  const email = usePart(databaseId, conversation, 'email');
  const config = usePart(databaseId, conversation, 'config', country);
  const held = useCrashLinks(databaseId, conversation.id);
  const links: Read<NonNullable<typeof held.data>> = { data: held.data, error: held.error, isFetching: held.isFetching, again: () => askAgain(queryClient, linksKey(databaseId, conversation.id), held.refetch) };
  const linkedEmail = useLinkedEmail(databaseId);
  const mailbox: Read<{ is: boolean }> = { data: linkedEmail.data === undefined ? undefined : { is: linkedEmail.data !== null }, error: linkedEmail.error, isFetching: linkedEmail.isFetching, again: async () => (await linkedEmail.refetch()).isError };
  const reads = { mailbox, crashes, links, others, usage, submissions, email, config };
  type Name = keyof typeof reads;

  // Once a part has answered, or failed, it never holds back those below it again.
  const settled = useRef(new Set<Name>());
  for (const name of Object.keys(reads) as Name[]) if (reads[name].data !== undefined || reads[name].error) settled.current.add(name);
  /** Null while the panel waits for them. */
  const [late, setLate] = useState<Set<Name> | null>(null);
  const [opened, setOpened] = useState(new Set<Name>());
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(new Set((Object.keys(reads) as Name[]).filter((name) => !settled.current.has(name)))), STAY_MS + PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  // Refused while nobody, or somebody else, was signed in: asked again once this member is back.
  const session = useSessionState();
  useEffect(() => {
    if (session === 'here') for (const read of Object.values(reads)) if (isSessionError(read.error)) void read.again();
  }, [session]);
  const slot = (name: Name) => ({ late: late?.has(name) ?? false, opened: opened.has(name), onOpen: () => setOpened((all) => new Set(all).add(name)) });
  const crashesShown = crashes.data && (!late?.has('crashes') || opened.has('crashes')) ? crashes.data.items : [];
  const linkable = { databaseId, conversation, editable };

  const steps: { waits?: Name; draw: ReactNode }[] = [
    {
      // Before anything is written to them. Come late, it is not put above what is read.
      waits: 'mailbox',
      draw: hasPeople(conversation, late?.has('mailbox') ? null : linkedEmail.data) ? <People databaseId={databaseId} conversation={conversation} editable={editable} nameOf={nameOf} /> : null,
    },
    {
      waits: 'crashes',
      draw: (
        <Slot title="Crashes" read={crashes} {...slot('crashes')} has={({ items }) => items.length > 0}>
          {(part) => <Crashes part={part} links={links.data} {...linkable} />}
        </Slot>
      ),
    },
    {
      waits: 'links',
      draw: (
        <Slot title="Linked crashes" read={{ ...links, data: links.data?.filter(({ groupId }) => !crashesShown.some((crash) => crash.groupId === groupId)) }} {...slot('links')} has={(all) => all.length > 0}>
          {(all) => <LinkedCrashes links={all} {...linkable} />}
        </Slot>
      ),
    },
    {
      draw:
        app.length > 0 || language ? (
          <Section title="Their app">
            <dl className="space-y-2.5">
              {app.map(({ label, first, latest }) => (
                <Line key={label} label={label}>
                  {word(latest ?? first)}
                  {first && latest && first !== latest ? <span className="block text-xs text-muted-foreground">{word(first)} at the first message</span> : null}
                </Line>
              ))}
              {language ? <Line label="Language">{languageName(language) ?? language}</Line> : null}
            </dl>
          </Section>
        ) : null,
    },
    {
      waits: 'others',
      draw: (
        <Slot title="Other conversations" read={others} {...slot('others')} has={({ items }) => items.length > 0}>
          {(part) => <OtherConversations part={part} databaseId={databaseId} conversation={conversation} userId={userId} editable={editable} onMerged={onMerged} />}
        </Slot>
      ),
    },
    {
      waits: 'usage',
      draw: (
        <Slot title="Usage" read={usage} {...slot('usage')} has={(part) => usageShown(part).length > 0}>
          {(part) => <UsageOf part={part} again={() => void usage.again()} />}
        </Slot>
      ),
    },
    {
      waits: 'submissions',
      draw: (
        <Slot title="Submissions" read={submissions} {...slot('submissions')} has={({ items, openedFrom }) => items.length + openedFrom.length > 0}>
          {(part) => <Submissions part={part} />}
        </Slot>
      ),
    },
    {
      waits: 'email',
      draw: (
        <Slot title="Email" read={email} {...slot('email')} has={(part) => emailShown(part).length > 0}>
          {(part) => <EmailOf part={part} />}
        </Slot>
      ),
    },
    {
      waits: 'config',
      draw: (
        <Slot title="What their app receives" read={config} {...slot('config')} has={({ databases }) => databases.length > 0}>
          {(part) => <Received part={part} busy={config.isFetching} onCountry={(next) => (next === country ? void config.again() : setCountry(next))} />}
        </Slot>
      ),
    },
    {
      draw:
        given.length > 0 ? (
          <Section title="Attributes" hint="As the app sent them. Nobody has checked them.">
            <dl className="space-y-2.5">
              {given.map(([key, value]) => (
                <Line key={key} label={key}>
                  {String(value)}
                </Line>
              ))}
            </dl>
          </Section>
        ) : null,
    },
    {
      draw: (
        <Section title="This conversation">
          <dl className="space-y-2.5">
            <Line label="From">{sourceLabel ? `${SOURCES[source]}, from ${sourceLabel}` : SOURCES[source]}</Line>
            <Line label="Began">{formatDateTime(conversation.createdAt)}</Line>
            {continues ? (
              <Line label="Follows">
                <Link to={to({ conversation: continues, about: null })} className="font-medium underline underline-offset-4">
                  An earlier conversation
                </Link>
              </Line>
            ) : null}
          </dl>
        </Section>
      ),
    },
  ];
  const first = late ? -1 : steps.findIndex(({ waits }) => waits !== undefined && !settled.current.has(waits));
  const busy = Object.values(reads).some(({ isFetching }) => isFetching);
  const lookAgain = async () => {
    const failed = await Promise.all(Object.values(reads).map((read) => read.again()));
    if (failed.includes(true)) toast.error('Some of it could not be read again. What is shown may be from before.');
  };

  return (
    <Named value={claimed}>
      <div className="px-3 pt-2 @min-[60rem]/inbox:hidden">
        <Button variant="ghost" size="sm" asChild>
          <Link to={to({ about: null })}>
            <ArrowLeftIcon />
            Conversation
          </Link>
        </Button>
      </div>
      {claimed.length > 0 ? <Caution className="mx-4 mt-4">This person claims the {claimed.map((kind) => (kind === 'user' ? 'user ID' : 'address')).join(' and ')} below.</Caution> : null}
      <div className="relative">
        <Section title="Person">
          <Button variant="ghost" size="icon-sm" className="absolute right-3 top-2" aria-label="Look again" title="Look again for what Inlet knows of them" onClick={() => void lookAgain()}>
            <RefreshCwIcon className={cn(busy && 'motion-safe:animate-spin')} />
          </Button>
          <p className="break-words text-left text-[15px] font-semibold" dir="auto">
            {personName(requester)}
          </p>
          {block ? <Badge variant="destructive">Blocked</Badge> : null}
          {/* A line each, for whom the panel is wide enough: what was found stands higher. */}
          <dl className="space-y-1 text-xs">
            <Known label="User ID" sure={requester.userId === null ? null : requester.userIdVerified ? 'verified' : 'claimed'}>
              {requester.userId === null ? 'Not signed in' : <span className="break-all font-mono">{requester.userId}</span>}
            </Known>
            {requester.email !== null ? (
              <Known label="Address" hidden sure={isAddressGiven(conversation) ? 'given' : (requester.emailCertainty ?? 'claimed')}>
                <span className="break-all">{requester.email}</span>
              </Known>
            ) : null}
          </dl>
        </Section>
        {steps.slice(0, first < 0 ? undefined : first).map(({ draw }, index) => (
          <Fragment key={index}>{draw}</Fragment>
        ))}
        {first < 0 ? null : (
          <div className="border-t px-4 py-4">
            <Skeleton className="h-10" />
            <span className="sr-only">Looking for what else Inlet knows of them.</span>
          </div>
        )}
      </div>
    </Named>
  );
}
