import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeftIcon, TriangleAlertIcon } from 'lucide-react';
import { api } from '@/lib/api';
import type { SupportContext, SupportConversation } from '@/lib/support-inbox';
import { usePlace } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatDateTime, languageName } from '@/lib/format';
import { blockOf } from './conversation-dialogs';
import { personName } from './parts';

const Section = ({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) => (
  <section className="space-y-2 border-t px-4 py-4 first:border-t-0">
    <div>
      <h3 className="text-[13px] font-semibold">{title}</h3>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
    {children}
  </section>
);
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

/** SU-100, SU-103: who writes, how sure that is, and from what. Of what the conversation itself holds. */
export function RequesterPanel({ databaseId, conversation }: { databaseId: string; conversation: SupportConversation }) {
  const { to } = usePlace();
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
      <div>
      <Section title="Person">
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
          {language ? <Line label="Language">{languageName(language) ?? language}</Line> : null}
        </dl>
      </Section>
      {app.length > 0 ? (
        <Section title="Their app">
          <dl className="space-y-2.5">
            {app.map(({ label, first, latest }) => (
              <Line key={label} label={label}>
                {word(latest ?? first)}
                {first && latest && first !== latest ? <span className="block text-xs text-muted-foreground">{word(first)} at the first message</span> : null}
              </Line>
            ))}
          </dl>
        </Section>
      ) : null}
      {given.length > 0 ? (
        <Section title="Attributes" hint="As the app sent them. Nobody has checked them.">
          <dl className="space-y-2.5">
            {given.map(([key, value]) => (
              <Line key={key} label={key}>
                {String(value)}
              </Line>
            ))}
          </dl>
        </Section>
      ) : null}
      <Section title="Conversation">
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
      </div>
    </>
  );
}
