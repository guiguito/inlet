import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { newslettersApi, type PagesAsk, type PagesShown } from '@/lib/email-newsletters';
import { ApiError } from '@/lib/api';
import { Skeleton } from '@/components/ui/skeleton';
import { CheckList, mistakesOf, type Target } from './content-editor';
import { calledLanguage } from './message-words';
import { Heads, MessageFrame, Switcher, useSettled } from './preview';
import { errorText, Failed, peopleKey, usePeople } from './parts';

const whatOf = (ask: unknown): string => (JSON.parse(String(ask)) as PagesAsk).what;

/**
 * A page of a newsletter as its readers will see it (EM-486), made by the code that serves it, with words that are not saved yet. In a frame of
 * its own origin that runs nothing: what a team writes in a page never runs beside its session.
 */
export function PagesPreview({ newsletterId, ask, revision, title, children, onRefused, onGo }: { newsletterId: string; ask: PagesAsk; /** Of what the server reads besides: another, another answer. */ revision: number; title: string; /** What chooses the page, above it. */ children?: ReactNode; /** Why it cannot be shown, or null once it can. */ onRefused?: (error: unknown) => void; onGo?: (place: Target) => void }) {
  const { database } = usePeople();
  const settled = useSettled(JSON.stringify(ask));
  const shown = useQuery({
    queryKey: peopleKey(database.id, 'pages', newsletterId, revision, settled),
    queryFn: ({ signal }) => newslettersApi.preview(database.id, newsletterId, JSON.parse(settled) as PagesAsk, signal),
    // Of the same page only: another one would stand under a name that is not its own.
    placeholderData: (before, query) => (query && whatOf(query.queryKey.at(-1)) === ask.what ? before : undefined),
    gcTime: 30_000,
    staleTime: 10_000,
    retry: false,
  });
  const [last, setLast] = useState<{ what: string; page: PagesShown }>();
  useEffect(() => {
    if (shown.data && !shown.isPlaceholderData) setLast({ what: whatOf(settled), page: shown.data });
  }, [shown.data, shown.isPlaceholderData]);
  const [width, setWidth] = useState<'phone' | 'desktop'>('phone');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const page = (whatOf(settled) === ask.what ? shown.data : undefined) ?? (last?.what === ask.what ? last.page : undefined);
  const refused = shown.error instanceof ApiError && shown.error.status === 400;
  useEffect(() => onRefused?.(shown.error), [shown.error]);
  const mistakes = mistakesOf(shown.error);
  return (
    <div className="space-y-3" aria-busy={shown.isFetching || settled !== JSON.stringify(ask)} data-testid="pages-preview">
      {children}
      {refused ? (
        <div role="note" className="space-y-1.5 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
          <p>
            {page ? 'This is the last one that could be shown.' : 'There is nothing to show yet.'} {errorText(shown.error)}
          </p>
          {mistakes.length > 0 ? <CheckList checks={mistakes} {...(onGo ? { onGo } : {})} /> : null}
        </div>
      ) : shown.error ? (
        <Failed error={shown.error} retry={shown.refetch} />
      ) : null}
      {page ? (
        <>
          {page.message ? <Heads message={page.message} /> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Switcher label="Width" options={[{ value: 'phone', label: 'Phone' }, { value: 'desktop', label: 'Desktop' }]} value={width} onChange={setWidth} />
            <Switcher label="Background" options={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={setTheme} />
          </div>
          {page.html === null ? <p className="text-sm text-muted-foreground">This issue is plain text only.</p> : <MessageFrame html={page.html} width={width} dark={theme === 'dark'} remote title={title} />}
          <p className="text-[13px] text-muted-foreground">
            {page.sample ? `No issue is written in ${calledLanguage(page.language)} yet: its text is a sample, in English. ` : page.language !== ask.language && !shown.isPlaceholderData ? `This issue has no ${calledLanguage(ask.language)} edition, so its readers get the ${calledLanguage(page.language)} one. ` : page.issue && !ask.issueId ? `With your issue “${page.issue.name}”. ` : ''}
            Nothing can be pressed here.
          </p>
        </>
      ) : shown.error ? null : (
        <Skeleton className="h-96" />
      )}
    </div>
  );
}
