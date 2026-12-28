import { lazy, useEffect, type ComponentType } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type CurrentUser } from '@/lib/api';
import { AccessPanel } from '@/components/access-panel';
import { AppShell, BLEED, PageHeader } from '@/components/app-shell';
import { DatabaseSwitcher } from '@/components/database-switcher';
import { EmptyState } from '@/components/empty-state';
import { NotifyPanel } from '@/components/notify-panel';
import { LazyPanel, SETTINGS_LAYOUT } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { SupportPanelProps } from '@/components/support/parts';

// Each is loaded when it is shown, as the groups of an email database are.
const HoldBanner = lazy(() => import('@/components/support/hold').then(({ SupportHoldBanner }) => ({ default: SupportHoldBanner })));
const InboxPanel = lazy(() => import('@/components/support/inbox'));
const ReportsPanel = lazy(() => import('@/components/support/reports'));
const CHANNELS: Record<string, ComponentType<SupportPanelProps>> = {
  app: lazy(() => import('@/components/support/channels')),
  email: lazy(() => import('@/components/support/channel-email')),
  forms: lazy(() => import('@/components/support/channel-forms')),
};
const SETTINGS: Record<string, ComponentType<SupportPanelProps>> = {
  general: lazy(() => import('@/components/support/settings-general')),
  replies: lazy(() => import('@/components/support/settings-replies')),
  keys: lazy(() => import('@/components/support/settings-keys')),
  blocked: lazy(() => import('@/components/support/settings-blocked')),
  webhooks: lazy(() => import('@/components/support/settings-webhooks')),
  activity: lazy(() => import('@/components/support/activity')),
};

/** One support database (Customer Support 8.1). The first entry is where the page opens. */
const TABS = [
  { value: 'inbox', label: 'Inbox' },
  { value: 'reports', label: 'Reports' },
  { value: 'channels', label: 'Channels' },
  { value: 'settings', label: 'Settings' },
] as const;
/** Of Channels (8.1): how people reach the team. */
const WAYS = [
  { value: 'app', label: 'In your app' },
  { value: 'email', label: 'Email' },
  { value: 'forms', label: 'Forms' },
] as const;
const PANELS = [
  { value: 'general', label: 'General' },
  { value: 'replies', label: 'Replies' },
  { value: 'keys', label: 'Keys and agents' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'notifications', label: 'Notifications' },
  { value: 'webhooks', label: 'Webhooks' },
  { value: 'access', label: 'Access' },
  { value: 'activity', label: 'Activity' },
] as const;

export function SupportDatabasePage({ user }: { user: CurrentUser }) {
  const { databaseId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(({ value }) => value === params.get('tab'))?.value ?? 'inbox';
  // The caller's effective role decides which controls are offered; the API enforces it either way.
  const members = useQuery({ queryKey: ['members', 'supportDatabase', databaseId], queryFn: () => api.listDatabaseMembers(databaseId) });
  const role = members.data?.find((member) => member.userId === user.id)?.effectiveRole;
  // What Slack is told is a Creator's to read and to change (7.3).
  const panels = PANELS.filter(({ value }) => value !== 'notifications' || role !== 'viewer');
  const panel = panels.find(({ value }) => value === params.get('panel'))?.value ?? 'general';
  const way = WAYS.find(({ value }) => value === params.get('panel'))?.value ?? 'app';
  // The inbox takes the height there is: the name stands above it already, in the switcher. And on a phone, a conversation
  // is a page of its own, with its way back: the tabs would take room from it.
  const inInbox = tab === 'inbox';
  const alone = inInbox && params.has('conversation');
  const show = (nextTab: string, nextPanel?: string) => setParams({ tab: nextTab, ...(nextPanel ? { panel: nextPanel } : {}) });
  const database = useQuery({ queryKey: ['support-database', databaseId], queryFn: () => api.getSupportDatabase(databaseId) });
  const project = useQuery({ queryKey: ['project', database.data?.projectId], queryFn: () => api.getProject(database.data!.projectId), enabled: Boolean(database.data) });

  // On a phone the panels do not fit in their row: the one that is open is brought into view, whatever link led to it.
  useEffect(() => {
    // Braces: recent browsers answer a promise, which React would take for a clean-up.
    void document.querySelector('main [role="tabpanel"] [role="tab"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [tab, panel, way, Boolean(database.data)]);

  /** Until the role is known, an Admin would read that only an Admin may do this. */
  const withRole = (Panel: ComponentType<SupportPanelProps>) =>
    members.isLoading ? (
      <Skeleton className="h-64" />
    ) : (
      <LazyPanel>
        {members.error ? (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1">Your role here could not be read, so nothing can be changed.</span>
            <Button variant="outline" size="sm" onClick={() => void members.refetch()}>
              Try again
            </Button>
          </div>
        ) : null}
        <Panel database={database.data!} role={role} members={members.data ?? []} userId={user.id} />
      </LazyPanel>
    );

  return (
    <AppShell
      user={user}
      module="support"
      projectId={database.data?.projectId}
      crumbs={[{ label: 'Projects', to: '/' }, { label: database.data?.name ?? 'Support database' }]}
      {...(database.data
        ? { context: <DatabaseSwitcher projectId={database.data.projectId} projectName={project.data?.name ?? 'Project'} databaseId={databaseId} databaseName={database.data.name} /> }
        : {})}
    >
      {database.isLoading ? (
        <Skeleton className="h-64" />
      ) : database.error && !database.data ? (
        // Read once, it stays: a second read that fails must not take the page away with what somebody is typing in it.
        <EmptyState
          title="This support database could not be loaded"
          description={database.error instanceof ApiError ? database.error.message : 'Try reloading the page.'}
          action={
            <Button variant="outline" asChild>
              <Link to="/">Back to projects</Link>
            </Button>
          }
        />
      ) : database.data ? (
        <>
          {inInbox ? (
            <h1 className="sr-only">{database.data.name}</h1>
          ) : (
            <PageHeader module="support" title={database.data.name} className="mb-3" meta={<span className="font-mono text-xs">{database.data.id}</span>} />
          )}
          {members.isLoading ? null : <LazyPanel fallback={null}><HoldBanner database={database.data} role={role} className={alone ? 'max-md:hidden' : undefined} /></LazyPanel>}
          <Tabs value={tab} onValueChange={(next) => show(next)}>
            <TabsList look="line" className={cn(BLEED, inInbox && '-mt-4', alone && 'max-md:hidden')}>
              {TABS.map(({ value, label }) => (
                // The tab one is in leads back to its list from the conversation that is open.
                <TabsTrigger key={value} value={value} onClick={() => value === tab && params.has('conversation') && show(value)}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="inbox" className="mt-0">{withRole(InboxPanel)}</TabsContent>
            <TabsContent value="reports">{withRole(ReportsPanel)}</TabsContent>
            <TabsContent value="channels">
              <Tabs value={way} onValueChange={(next) => show('channels', next)}>
                <TabsList aria-label="Channels">
                  {WAYS.map(({ value, label }) => (
                    <TabsTrigger key={value} value={value} onClick={() => value === way && params.has('open') && show('channels', value)}>
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {Object.entries(CHANNELS).map(([value, Panel]) => (
                  <TabsContent key={value} value={value} className="mt-5">
                    {withRole(Panel)}
                  </TabsContent>
                ))}
              </Tabs>
            </TabsContent>
            <TabsContent value="settings">
              <Tabs orientation="vertical" className={SETTINGS_LAYOUT} value={panel} onValueChange={(next) => show('settings', next)}>
                <TabsList look="side">
                  {panels.map(({ value, label }) => (
                    <TabsTrigger key={value} value={value} onClick={() => value === panel && params.has('open') && show('settings', value)}>
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {Object.entries(SETTINGS).map(([value, Panel]) => (
                  <TabsContent key={value} value={value} className="mt-0">
                    {withRole(Panel)}
                  </TabsContent>
                ))}
                <TabsContent value="notifications" className="mt-0">
                  <NotifyPanel databaseId={databaseId} />
                </TabsContent>
                <TabsContent value="access" className="mt-0">
                  <AccessPanel scope={{ kind: 'supportDatabase', databaseId, name: database.data.name }} currentUserId={user.id} />
                </TabsContent>
              </Tabs>
            </TabsContent>
          </Tabs>
        </>
      ) : null}
    </AppShell>
  );
}
