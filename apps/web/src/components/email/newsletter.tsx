import { useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChartNoAxesColumnIcon, ExternalLinkIcon, PlusIcon, Share2Icon, SlidersHorizontalIcon } from 'lucide-react';
import { SENDING_STATES, wordsFor } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { deliveryApi } from '@/lib/email-delivery';
import { embedSnippets, newslettersApi, type Newsletter } from '@/lib/email-newsletters';
import { CodeBlock } from '@/components/code-block';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { SendingRows } from './campaigns';
import { CopyLine, DeliveryLink, Note, State } from './delivery-parts';
import { FiguresPage } from './newsletter-figures';
import { SettingsPage } from './newsletter-settings';
import { LanguageSelect } from './newsletters';
import { Failed, Field, Pager, peopleKey, useKept, useLists, usePages, usePeople, usePlace, ViewHeader } from './parts';
import { useSettled } from './preview';
import { cityOf, STATES, useNewsletter } from './sending-parts';

/** One newsletter: its issues and its readers, what it brought, how it is shared, and its settings (hub 8.1). */

export function NewsletterPage({ newsletterId }: { newsletterId: string }) {
  const { params } = usePlace();
  const newsletter = useNewsletter(newsletterId);
  if (newsletter.isLoading) return <Skeleton className="h-96" />;
  if (!newsletter.data) {
    const gone = newsletter.error instanceof ApiError && newsletter.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Newsletters" title={gone ? 'No such newsletter' : 'This newsletter could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={newsletter.error} retry={newsletter.refetch} />}
      </div>
    );
  }
  const on = params.get('on');
  // Another title takes the focus: each is a page of its own.
  if (on === 'settings') return <SettingsPage key="settings" newsletter={newsletter.data} />;
  if (on === 'share') return <SharePage key="share" newsletter={newsletter.data} />;
  if (on === 'figures') return <FiguresPage key="figures" newsletter={newsletter.data} />;
  return <Issues key="issues" newsletter={newsletter.data} />;
}

const PAGE = 50;
const FIGURES = [['subscribed', 'Readers'], ['pending', 'Waiting to confirm'], ['unsubscribed', 'Left']] as const;

function Issues({ newsletter }: { newsletter: Newsletter }) {
  const { database, canEdit } = usePeople();
  const { params, go, to } = usePlace();
  const [typed, setTyped] = useKept(`issue-search:${newsletter.id}`, '');
  const search = useSettled(typed.trim(), 300);
  const archived = params.get('archived') === 'true';
  const state = params.get('state') ?? '';
  const filter = { state, search, ...(archived ? { archived: 'true' } : {}) };
  const key = JSON.stringify([newsletter.id, filter]);
  const pages = usePages('issues', key);
  const issues = useQuery({
    queryKey: peopleKey(database.id, 'issues', key, pages.cursor),
    queryFn: () => newslettersApi.issues(database.id, newsletter.id, { ...filter, limit: PAGE, cursor: pages.cursor }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.issues.some((one) => one.state === 'sending') ? 5_000 : 60_000),
  });
  const rows = issues.data?.issues ?? [];
  const filtered = search !== '' || state !== '';
  const bare = rows.length === 0 && !filtered && !archived && pages.index === 0;
  const write = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-issue', newsletter: newsletter.id, on: null })}>
        <PlusIcon />
        Write an issue
      </Link>
    </Button>
  ) : undefined;
  return (
    <div className="space-y-5" data-testid="newsletter-page">
      <ViewHeader
        back="Newsletters"
        backTo={{ open: null, on: null, archived: null, state: null }}
        title={newsletter.name}
        meta={
          <>
            <a className="inline-flex items-center gap-1 break-all underline underline-offset-4" href={`/n/${newsletter.slug}`} target="_blank" rel="noreferrer">
              /n/{newsletter.slug}
              <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            <span>Leaves by the clocks of {cityOf(newsletter.timezone)}</span>
          </>
        }
        actions={
          <>
            {([['figures', 'What it brought', ChartNoAxesColumnIcon], ['share', 'Share', Share2Icon], ['settings', 'Settings', SlidersHorizontalIcon]] as const).map(([on, words, Icon]) => (
              <Button key={on} size="sm" variant="outline" asChild>
                <Link to={to({ on, archived: null, state: null })}>
                  <Icon />
                  {words}
                </Link>
              </Button>
            ))}
            {write}
          </>
        }
      />
      <Closed newsletter={newsletter} />
      <Card className="grid grid-cols-3 divide-x overflow-hidden" data-testid="readers">
        {FIGURES.map(([subscription, words]) => (
          <Link key={subscription} className="space-y-1 px-3 py-4 hover:bg-muted/60 focus-visible:-outline-offset-2 sm:px-5" to={to({ tab: 'people', panel: 'contacts', open: null, on: null, archived: null, state: null, list: newsletter.listId, subscription })}>
            <span className="numeric block text-xl font-semibold leading-none">{newsletter.readers[subscription].toLocaleString()}</span>
            <span className="block text-[13px] text-muted-foreground">{words}</span>
          </Link>
        ))}
      </Card>
      <section aria-labelledby="issues-title" className="space-y-4">
        <h3 id="issues-title" className="text-[15px] font-semibold">
          {archived ? 'Issues that were deleted once sent' : 'Issues'}
        </h3>
        {issues.isLoading ? (
          <Skeleton className="h-64" />
        ) : !issues.data ? (
          <Failed error={issues.error} retry={issues.refetch} />
        ) : bare ? (
          <EmptyState title="No issue yet" description={canEdit ? 'Write the first one. Nothing is sent before you have seen how many people receive it, and pressed.' : 'A Creator or Admin writes issues.'} action={write} />
        ) : (
          <>
            <search className="flex flex-wrap items-end gap-2">
              <Field label="Title" className="w-full sm:w-64">{(id) => <Input id={id} type="search" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />}</Field>
              <Field label="State" className="w-36">
                {(id) => (
                  <select id={id} className="select-native w-full" value={state} onChange={(event) => go({ state: event.target.value || null }, { replace: true })}>
                    <option value="">Every state</option>
                    {SENDING_STATES.map((one) => (
                      <option key={one} value={one}>
                        {STATES[one].words}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              {filtered ? (
                <Button type="button" variant="ghost" onClick={() => (setTyped(''), go({ state: null }, { replace: true }))}>
                  Clear
                </Button>
              ) : null}
            </search>
            {rows.length === 0 && pages.index === 0 ? (
              <EmptyState title={archived && !filtered ? 'Nothing was deleted' : 'No issue matches'} description={archived && !filtered ? 'An issue that was sent and then deleted is here, with its report.' : 'Change what you look for, or clear it.'} />
            ) : (
              <Card aria-busy={issues.isPlaceholderData}>
                <SendingRows rows={rows} caption="Issues, the newest first" label="Title" />
                <Pager pages={pages} size={PAGE} shown={rows.length} next={issues.data.nextCursor} noun="issues" busy={issues.isPlaceholderData} />
              </Card>
            )}
          </>
        )}
        {issues.data ? (
          <Button type="button" size="sm" variant="ghost" aria-pressed={archived} onClick={() => go({ archived: archived ? null : 'true', state: null }, { replace: true })}>
            {archived ? 'Back to the issues' : 'See the deleted ones'}
          </Button>
        ) : null}
      </section>
    </div>
  );
}

/** EM-461: why nobody can subscribe from its page, wherever somebody may look for the reason. */
export function Closed({ newsletter }: { newsletter: Newsletter }) {
  const lists = useLists();
  const { to, params } = usePlace();
  const isPrivate = lists.data?.find(({ id }) => id === newsletter.listId)?.public === false;
  if (isPrivate) {
    return (
      <div data-testid="private-list">
        <Note
          action={
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ tab: 'people', panel: 'lists', open: newsletter.listId, on: null })}>Open the list</Link>
            </Button>
          }
        >
          <p className="font-medium">Its list is private, so nobody can subscribe by themselves.</p>
          <p>The subscribe page, the embed and every form that posts to it answer 404. To open them, let anyone join on the page of the list.</p>
        </Note>
      </div>
    );
  }
  if (newsletter.pages.subscribe) return null;
  return (
    <Note
      tone="plain"
      action={
        params.get('on') === 'settings' ? undefined : (
          <Button size="sm" variant="outline" asChild>
            <Link to={to({ on: 'settings' })}>Open the settings</Link>
          </Button>
        )
      }
    >
      <p>Its subscribe page is off, so the page, the embed and every form that posts to it answer 404. {params.get('on') === 'settings' ? 'Switch it on below, under “Its pages”.' : 'Switch it on in the settings.'}</p>
    </Note>
  );
}

// --- Sharing it (EM-461) --------------------------------------------------------------------------------

const RULES = { anywhere: 'Any site may show it in a frame.', nowhere: 'No site may show it in a frame: choose which ones in the settings, or use the plain form.' } as const;

function SharePage({ newsletter }: { newsletter: Newsletter }) {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const [language, setLanguage] = useState(newsletter.defaultLanguage);
  const link = useQuery({ queryKey: peopleKey(database.id, 'link-domain'), queryFn: () => deliveryApi.linkDomain(database.id), enabled: canEdit, retry: false });
  const own = newsletter.words[language] ?? {};
  const { subscribePage: w } = wordsFor(language).words;
  const snippets = embedSnippets(newsletter, language, { title: own.headline ?? newsletter.name, email: w.email, firstName: w.firstName, button: own.formButton || w.button });
  const { archive, feed } = newsletter.pages;
  const proxied = link.data?.inUse && link.data.proxy ? link.data.proxy.host : null;
  const { embedding, embedOrigins } = newsletter;
  return (
    <div className="space-y-5" data-testid="share">
      <ViewHeader back={newsletter.name} backTo={{ on: null }} title="Share" />
      <Closed newsletter={newsletter} />
      <div className="settings space-y-5">
        <Card>
          <CardHeader>
            <CardTitle>The subscribe page</CardTitle>
            <CardDescription>For a post, a poster or a signature. It is in the language of whoever opens it.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <CopyLine value={newsletter.address} label="the address of the subscribe page" />
            <p className="text-muted-foreground">
              Add <code className="font-mono text-[12.5px]">?ref=poster</code>, with a word of yours, and “What it brought” counts who came from there apart.
            </p>
            {proxied ? (
              <Note tone="plain">
                <p>
                  This address is on {proxied}, your link domain. Its proxy must bring <code className="font-mono text-[12.5px]">/n/</code> to Inlet, as well as what messages need. Open the address once: if it does not answer, see <DeliveryLink panel="domains">Domains and senders</DeliveryLink>.
                </p>
              </Note>
            ) : null}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>The form in a page of yours</CardTitle>
            <CardDescription>In a frame, with the look of the newsletter, or as plain HTML that takes the look of your page.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {newsletter.languages.length > 1 ? (
              <Field label="Language of the form" className="max-w-xs">
                {(id) => <LanguageSelect id={id} value={language} among={newsletter.languages} onChange={setLanguage} />}
              </Field>
            ) : null}
            <div className="space-y-2">
              <h4 className="text-sm font-medium">In a frame</h4>
              <p className="text-[13px] text-muted-foreground">
                {embedding === 'listed' ? `Only these sites may show it: ${embedOrigins.join(', ')}.` : RULES[embedding]} It takes its height by itself with the script below, and works without it.
              </p>
              <CodeBlock code={snippets.frame} label="the frame" testId="snippet-frame" />
            </div>
            <div className="space-y-2">
              <h4 className="text-sm font-medium">As plain HTML</h4>
              <p className="text-[13px] text-muted-foreground">
                It works from any site, without a script. Inlet answers with a page.{newsletter.asks.trackingConsent ? ' It cannot carry the box that asks to be tracked one by one: the frame and the page do.' : ''}
              </p>
              <CodeBlock code={snippets.form} label="the plain form" testId="snippet-form" />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>The feed</CardTitle>
            <CardDescription>The last 25 public issues, whole, for whoever reads with a feed reader.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {archive && feed ? (
              newsletter.languages.map((code) => <CopyLine key={code} value={`${newsletter.address}/feed.xml${code === newsletter.defaultLanguage ? '' : `?language=${encodeURIComponent(code)}`}`} label={`the address of the ${code} feed`} />)
            ) : (
              <p>
                <State tone="paused">It is off{archive ? '' : ', with the archive'}.</State>{' '}
                <Link className="font-medium underline underline-offset-4" to={to({ on: 'settings' })}>
                  Change that in the settings
                </Link>
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
