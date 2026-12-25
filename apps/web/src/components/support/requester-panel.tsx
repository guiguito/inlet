import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { SupportContext, SupportConversation } from '@/lib/support-inbox';
import { usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime, languageName } from '@/lib/format';
import { cn } from '@/lib/utils';
import { blockOf } from './conversation-dialogs';
import { Crashes, EmailOf, LinkedCrashes, OtherConversations, Received, Section, Slot, Submissions, UsageOf, emailShown, usageShown, usePart, type Read } from './context-panel';
import { askAgain, linksKey, useCrashLinks } from './link-dialog';
import { personName } from './parts';

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="break-words text-left text-[13px]" dir="auto">
      {children}
    </dd>
  </div>
);

const appOf = (context: SupportContext | null) => [context?.app?.version, context?.app?.build ? `(${context.app.build})` : null].filter(Boolean).join(' ') || null;
const systemOf = (context: SupportContext | null) => [context?.os?.name, context?.os?.version].filter(Boolean).join(' ') || null;
const PLATFORMS: Record<string, string> = { ios: 'iOS', android: 'Android', macos: 'macOS', windows: 'Windows', linux: 'Linux', web: 'Web' };
const SOURCES = { app: 'The app', team: 'Your team wrote first', backend: 'Added by your backend' } as const;

/** How long the panel waits for its slowest part before it draws those after it. The API gives each a second. */
const PATIENCE_MS = 1_500;

/**
 * SU-100 to SU-103: who writes, how sure that is, from what, and what else Inlet knows of them.
 *
 * Who it is comes first, with its warning, and never waits. Then what was found, crashes before all else. The parts are
 * asked at once and each comes alone, but they are drawn from the top: one is drawn when those above it have answered, so that
 * nothing is pushed down. After `PATIENCE_MS` all are, and one that is late keeps a line in its place (`Slot`).
 */
export function RequesterPanel({ databaseId, conversation, editable }: { databaseId: string; conversation: SupportConversation; editable: boolean }) {
  const { to } = usePlace();
  const queryClient = useQueryClient();
  const { requester, firstContext, latestContext, attributes, language, source, sourceLabel, continues } = conversation;
  const blocks = useQuery({ queryKey: ['support-blocks', databaseId], queryFn: () => api.listSupportBlocks(databaseId) });
  const target = blockOf(requester);
  const block = target && blocks.data?.find(({ kind, value }) => kind === target.kind && value === target.value);
  const claimed = [requester.userId !== null && !requester.userIdVerified ? 'user ID' : null, requester.emailCertainty === 'claimed' ? 'address' : null].filter(Boolean).join(' and ');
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
  const reads = { crashes, links, others, usage, submissions, email, config };
  type Name = keyof typeof reads;

  // Once a part has answered, or failed, it never holds back those below it again.
  const settled = useRef(new Set<Name>());
  for (const name of Object.keys(reads) as Name[]) if (reads[name].data !== undefined || reads[name].error) settled.current.add(name);
  /** Null while the panel waits for them. */
  const [late, setLate] = useState<Set<Name> | null>(null);
  const [opened, setOpened] = useState(new Set<Name>());
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(new Set((Object.keys(reads) as Name[]).filter((name) => !settled.current.has(name)))), PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const slot = (name: Name) => ({ late: late?.has(name) ?? false, opened: opened.has(name), onOpen: () => setOpened((all) => new Set(all).add(name)) });
  const crashesShown = crashes.data && (!late?.has('crashes') || opened.has('crashes')) ? crashes.data.items : [];
  const linkable = { databaseId, conversation, editable };

  const steps: { waits?: Name; draw: ReactNode }[] = [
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
          {(part) => <OtherConversations part={part} />}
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
        <Slot title="Submissions" read={submissions} {...slot('submissions')} has={({ items }) => items.length > 0}>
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
          {(part) => <Received part={part} busy={config.isFetching} onCountry={setCountry} />}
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
    <>
      <div className="px-3 pt-2 @min-[60rem]/inbox:hidden">
        <Button variant="ghost" size="sm" asChild>
          <Link to={to({ about: null })}>
            <ArrowLeftIcon />
            Conversation
          </Link>
        </Button>
      </div>
      {claimed ? (
        <p role="note" className="mx-4 mt-4 flex gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
          <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>This person claims the {claimed} below. Do not disclose account details on that basis alone.</span>
        </p>
      ) : null}
      <div className="relative">
        <Section title="Person">
          <Button variant="ghost" size="icon-sm" className="absolute right-3 top-2" aria-label="Look again" title="Look again for what Inlet knows of them" onClick={() => void lookAgain()}>
            <RefreshCwIcon className={cn(busy && 'motion-safe:animate-spin')} />
          </Button>
          <p className="break-words text-left text-[15px] font-semibold" dir="auto">
            {personName(requester)}
          </p>
          {block ? <Badge variant="destructive">Blocked</Badge> : null}
          <dl className="space-y-2.5">
            {requester.userId !== null ? (
              <Line label="User ID">
                <span className="break-all font-mono text-[12.5px]">{requester.userId}</span>
                <span className="block text-xs">{requester.userIdVerified ? 'User ID verified by your backend' : <strong className="font-semibold">User ID claimed, not verified</strong>}</span>
              </Line>
            ) : (
              <Line label="User ID">Not signed in</Line>
            )}
            {requester.email !== null ? (
              <Line label="Address">
                <span className="break-all">{requester.email}</span>
                <span className="block text-xs">{requester.emailCertainty === 'vouched' ? 'Address given by your backend' : <strong className="font-semibold">Address claimed, not verified</strong>}</span>
              </Line>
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
    </>
  );
}
