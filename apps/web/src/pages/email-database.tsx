import { lazy, useEffect, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { Role } from '@inlet/shared';
import { api, ApiError, type CurrentUser } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { AccessPanel } from '@/components/access-panel';
import { AppShell, BLEED, PageHeader } from '@/components/app-shell';
import { DatabaseSwitcher } from '@/components/database-switcher';
import { EmptyState } from '@/components/empty-state';
import { NotifyPanel } from '@/components/notify-panel';
import { LazyPanel, SETTINGS_LAYOUT } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

// Each group is loaded when it is shown: the rules of segments weigh on nobody who came for something else.
const MessagesPanel = lazy(() => import('@/components/email/messages'));
const PeoplePanel = lazy(() => import('@/components/email/people'));
const DeliveryPanel = lazy(() => import('@/components/email/delivery'));
const HoldBanner = lazy(() => import('@/components/email/hold'));
const SettingsPanel = lazy(() => import('@/components/email/settings'));

/**
 * One email database (Email PRD 8.1), in the four groups Foundations 20.5 allows. The first entry is where the page
 * opens, except that a database without contacts opens on People, where they are brought in.
 */
const TABS = [
  {
    value: 'messages',
    label: 'Messages',
    panels: [
      { value: 'overview', label: 'Overview' },
      { value: 'newsletters', label: 'Newsletters' },
      { value: 'campaigns', label: 'Campaigns' },
      { value: 'transactional', label: 'Transactional' },
      { value: 'templates', label: 'Templates and media' },
      { value: 'log', label: 'Log' },
    ],
  },
  {
    value: 'people',
    label: 'People',
    panels: [
      { value: 'contacts', label: 'Contacts' },
      { value: 'lists', label: 'Lists' },
      { value: 'segments', label: 'Segments' },
      { value: 'suppressions', label: 'Suppressions' },
    ],
  },
  {
    value: 'delivery',
    label: 'Delivery',
    panels: [
      { value: 'health', label: 'Health' },
      { value: 'connections', label: 'Connections' },
      { value: 'domains', label: 'Domains and senders' },
      { value: 'limits', label: 'Sending limits' },
    ],
  },
  {
    value: 'settings',
    label: 'Settings',
    panels: [
      { value: 'general', label: 'General' },
      { value: 'tracking', label: 'Tracking and consent' },
      { value: 'keys', label: 'Keys and agents' },
      { value: 'webhooks', label: 'Webhooks' },
      { value: 'notifications', label: 'Notifications' },
      { value: 'access', label: 'Access' },
      { value: 'activity', label: 'Activity' },
    ],
  },
] as const;

export function EmailDatabasePage({ user }: { user: CurrentUser }) {
  const { databaseId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const named = TABS.find((entry) => entry.value === params.get('tab'));
  const tab = named ?? TABS[0];
  const panels: readonly { value: string; label: string }[] = tab.panels;
  const panel = panels.find((entry) => entry.value === params.get('panel'))?.value ?? panels[0]!.value;
  const show = (nextTab: string, nextPanel?: string) => setParams({ tab: nextTab, ...(nextPanel ? { panel: nextPanel } : {}) });
  // The caller's effective role decides which controls are offered; the API enforces it either way.
  const members = useQuery({ queryKey: ['members', 'emailDatabase', databaseId], queryFn: () => api.listDatabaseMembers(databaseId) });
  const role = members.data?.find((member) => member.userId === user.id)?.effectiveRole;

  const database = useQuery({ queryKey: ['email-database', databaseId], queryFn: () => api.getEmailDatabase(databaseId) });
  const project = useQuery({
    queryKey: ['project', database.data?.projectId],
    queryFn: () => api.getProject(database.data!.projectId),
    enabled: Boolean(database.data),
  });

  // An address that names no group: which one depends on whether there is anybody to write to. It is then written down, so that adding the
  // first contact does not move the page. If it cannot be told, the page opens on Messages.
  const people = useQuery({ queryKey: ['email-landing', databaseId], queryFn: () => emailApi.searchContacts(databaseId, { limit: 1 }), enabled: !named, gcTime: 0, retry: false });
  const landing = people.data ? (people.data.total === 0 ? 'people' : 'messages') : people.error ? 'messages' : null;
  useEffect(() => {
    if (named || landing === null) return;
    const next = new URLSearchParams(params);
    next.set('tab', landing);
    setParams(next, { replace: true });
  }, [named, landing, params, setParams]);

  // On a phone the panels do not fit in their row: the one that is open is brought into view, whatever link led to it.
  useEffect(() => {
    // Braces: recent browsers answer a promise, which React would take for a clean-up.
    void document.querySelector('main [role="tabpanel"] [role="tab"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [tab.value, panel, Boolean(database.data)]);

  /** Until the role is known, an Admin would read that only an Admin may do this. */
  const withRole = (panel: (role: Role | undefined) => ReactNode) =>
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
        {panel(role)}
      </LazyPanel>
    );

  return (
    <AppShell
      user={user}
      module="email"
      projectId={database.data?.projectId}
      crumbs={[{ label: 'Projects', to: '/' }, { label: database.data?.name ?? 'Email database' }]}
      {...(database.data
        ? {
            context: (
              <DatabaseSwitcher projectId={database.data.projectId} projectName={project.data?.name ?? 'Project'} databaseId={databaseId} databaseName={database.data.name} />
            ),
          }
        : {})}
    >
      {database.isLoading || (!named && !database.error) ? (
        <Skeleton className="h-64" />
      ) : database.error && !database.data ? (
        // Read once, it stays: a second read that fails must not take the page away with what somebody is typing in it.
        <EmptyState
          title="This email database could not be loaded"
          description={database.error instanceof ApiError ? database.error.message : 'Try reloading the page.'}
          action={
            <Button variant="outline" asChild>
              <Link to="/">Back to projects</Link>
            </Button>
          }
        />
      ) : database.data ? (
        <>
          <PageHeader module="email" title={database.data.name} className="mb-3" meta={<span className="font-mono text-xs">{database.data.id}</span>} />
          {database.data.hold ? withRole((role) => <HoldBanner database={database.data} role={role} />) : null}
          <Tabs value={tab.value} onValueChange={(next) => show(next)}>
            <TabsList look="line" className={BLEED}>
              {TABS.map((entry) => (
                <TabsTrigger key={entry.value} value={entry.value} onClick={() => entry.value === tab.value && params.has('open') && show(entry.value)}>
                  {entry.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {([['messages', MessagesPanel], ['people', PeoplePanel], ['delivery', DeliveryPanel]] as const).map(([group, Group]) => (
              <TabsContent key={group} value={group}>
                <Tabs value={panel} onValueChange={(next) => show(group, next)}>
                  <TabsList aria-label={tab.label}>
                    {panels.map((sub) => (
                      // The tab one is in leads back to its panel from what is open over it.
                      <TabsTrigger key={sub.value} value={sub.value} onClick={() => sub.value === panel && params.has('open') && show(group, sub.value)}>
                        {sub.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  <TabsContent value={panel} className="mt-5">
                    {withRole((role) => (
                      <Group database={database.data} panel={panel} role={role} members={members.data ?? []} userId={user.id} />
                    ))}
                  </TabsContent>
                </Tabs>
              </TabsContent>
            ))}
            <TabsContent value="settings">
              <Tabs orientation="vertical" className={SETTINGS_LAYOUT} value={panel} onValueChange={(next) => show('settings', next)}>
                <TabsList look="side">
                  {panels.map((sub) => (
                    <TabsTrigger key={sub.value} value={sub.value} onClick={() => sub.value === panel && params.has('open') && show('settings', sub.value)}>
                      {sub.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {['general', 'tracking', 'keys', 'webhooks', 'activity'].map((one) => (
                  <TabsContent key={one} value={one} className="mt-0">
                    {withRole((role) => (
                      <SettingsPanel database={database.data} panel={one} role={role} members={members.data ?? []} userId={user.id} />
                    ))}
                  </TabsContent>
                ))}
                <TabsContent value="notifications" className="mt-0">
                  <NotifyPanel databaseId={databaseId} hideContentLevel />
                </TabsContent>
                <TabsContent value="access" className="mt-0">
                  <AccessPanel scope={{ kind: 'emailDatabase', databaseId, name: database.data.name }} currentUserId={user.id} />
                </TabsContent>
              </Tabs>
            </TabsContent>
          </Tabs>
        </>
      ) : null}
    </AppShell>
  );
}
