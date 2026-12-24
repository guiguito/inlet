import { lazy, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import { api, ApiError, type CurrentUser, type EmailDatabase, type EmailDatabasePatch, type EmailKeyLimits, type EmailRetention } from '@/lib/api';
import { AccessPanel } from '@/components/access-panel';
import { AppShell, BLEED, PageHeader } from '@/components/app-shell';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DatabaseSwitcher } from '@/components/database-switcher';
import { EmptyState } from '@/components/empty-state';
import { NotifyPanel } from '@/components/notify-panel';
import { LazyPanel, Problem, SETTINGS_LAYOUT } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { languageName, pluralize } from '@/lib/format';

// Loaded when it is shown: the rules of segments weigh on nobody who came for something else.
const PeoplePanel = lazy(() => import('@/components/email/people'));

/**
 * One email database (Email PRD 8.1). It has at most four groups: Messages, People, Delivery and
 * Settings. Each piece that fills one adds its entry here, before Settings, and the first entry
 * is where the page opens. Once Messages is first, a database without contacts opens on People.
 */
const TABS = [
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
    value: 'settings',
    label: 'Settings',
    panels: [
      { value: 'general', label: 'General' },
      { value: 'keys', label: 'Keys and agents' },
      { value: 'notifications', label: 'Notifications' },
      { value: 'access', label: 'Access' },
    ],
  },
] as const;

export function EmailDatabasePage({ user }: { user: CurrentUser }) {
  const { databaseId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((entry) => entry.value === params.get('tab')) ?? TABS[0];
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
      {database.isLoading ? (
        <Skeleton className="h-64" />
      ) : database.error ? (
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
          <Tabs value={tab.value} onValueChange={(next) => show(next)}>
            <TabsList look="line" className={BLEED}>
              {TABS.map((entry) => (
                <TabsTrigger key={entry.value} value={entry.value} onClick={() => entry.value === tab.value && params.has('open') && show(entry.value)}>
                  {entry.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="people">
              <Tabs value={panel} onValueChange={(next) => show('people', next)}>
                <TabsList aria-label="People">
                  {panels.map((sub) => (
                    // The tab one is in leads back to its panel from what is open over it.
                    <TabsTrigger key={sub.value} value={sub.value} onClick={() => sub.value === panel && params.has('open') && show('people', sub.value)}>
                      {sub.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                <TabsContent value={panel} className="mt-5">
                  {/* Until the role is known, an Admin would read that only an Admin may do this. */}
                  {members.isLoading ? (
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
                      <PeoplePanel database={database.data} panel={panel} role={role} members={members.data ?? []} />
                    </LazyPanel>
                  )}
                </TabsContent>
              </Tabs>
            </TabsContent>
            <TabsContent value="settings">
              <Tabs orientation="vertical" className={SETTINGS_LAYOUT} value={panel} onValueChange={(next) => show('settings', next)}>
                <TabsList look="side">
                  {panels.map((sub) => (
                    <TabsTrigger key={sub.value} value={sub.value}>
                      {sub.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                <TabsContent value="general" className="mt-0">
                  <GeneralSettings database={database.data} role={role} />
                </TabsContent>
                <TabsContent value="keys" className="mt-0">
                  <KeySettings database={database.data} role={role} />
                </TabsContent>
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

/** One change of the settings, with its confirmation and its failure where it was made (8.1). */
function useUpdate(database: EmailDatabase, success: string | ((patch: EmailDatabasePatch) => string)) {
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: (patch: EmailDatabasePatch) => api.updateEmailDatabase(database.id, patch),
    onSuccess: async (_, patch) => {
      await queryClient.invalidateQueries({ queryKey: ['email-database', database.id] });
      await queryClient.invalidateQueries({ queryKey: ['email-databases', database.projectId] });
      toast.success(typeof success === 'string' ? success : success(patch));
    },
  });
  return { ...update, problem: update.error ? (update.error instanceof ApiError ? update.error.message : 'The change did not complete. Try again.') : null };
}

function OnlyAdmins({ role }: { role: Role | undefined }) {
  return role !== undefined && role !== 'admin' ? <p className="text-[13px] text-muted-foreground">Only an Admin can change these settings.</p> : null;
}

function GeneralSettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const [name, setName] = useState(database.name);
  const rename = useUpdate(database, 'Email database renamed.');
  const canRename = role === 'admin' || role === 'creator';

  return (
    <div className="settings space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Name</CardTitle>
          <CardDescription>The identifier never changes, so your backend keeps working.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              rename.mutate({ name: name.trim() });
            }}
          >
            <Input value={name} maxLength={200} aria-label="Name" disabled={!canRename} onChange={(event) => setName(event.target.value)} />
            <Button type="submit" disabled={!canRename || rename.isPending || name.trim() === '' || name.trim() === database.name}>
              Rename
            </Button>
          </form>
          <Problem>{rename.problem}</Problem>
        </CardContent>
      </Card>
      <LocaleSettings database={database} role={role} />
      <RetentionSettings database={database} role={role} />
      <OnlyAdmins role={role} />
      {role === 'admin' ? <DeletePanel database={database} /> : null}
    </div>
  );
}

function LocaleSettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const [timezone, setTimezone] = useState(database.timezone);
  const [language, setLanguage] = useState(database.defaultLanguage);
  const save = useUpdate(database, 'Timezone and language saved.');
  const isAdmin = role === 'admin';
  // Every browser lists the zones it knows; the one in use may be none of them (UTC is not, in some).
  const zones = useMemo(() => [...new Set([database.timezone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].sort(), [database.timezone]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Timezone and language</CardTitle>
        <CardDescription>What a schedule and a message use when a contact has no timezone or language of their own.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            // The server stores both in their canonical form: pt-br becomes pt-BR.
            save.mutate(
              { timezone, defaultLanguage: language.trim() },
              {
                onSuccess: (saved) => {
                  setTimezone(saved.timezone);
                  setLanguage(saved.defaultLanguage);
                },
              },
            );
          }}
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="email-timezone">Timezone</Label>
              <select id="email-timezone" className="select-native w-full" value={timezone} disabled={!isAdmin} onChange={(event) => setTimezone(event.target.value)}>
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email-language">Default language</Label>
              <Input id="email-language" value={language} maxLength={35} spellCheck={false} disabled={!isAdmin} aria-describedby="email-language-name" onChange={(event) => setLanguage(event.target.value)} />
              <p id="email-language-name" className="text-[13px] text-muted-foreground">
                {languageName(language) ?? 'A language code, such as en, fr or pt-BR.'}
              </p>
            </div>
          </div>
          <Problem>{save.problem}</Problem>
          <Button type="submit" disabled={!isAdmin || save.isPending || language.trim() === '' || (timezone === database.timezone && language.trim() === database.defaultLanguage)}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

const RETENTION_FIELDS: { field: keyof EmailRetention; label: string; unit: string }[] = [
  { field: 'messageMonths', label: 'Messages', unit: 'months' },
  { field: 'contentDays', label: 'Their content', unit: 'days' },
  { field: 'eventDays', label: 'Events', unit: 'days' },
];

/** EM-140. */
function RetentionSettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const [values, setValues] = useState(() => asText(database.retention));
  const save = useUpdate(database, 'Retention saved.');
  const isAdmin = role === 'admin';

  return (
    <Card>
      <CardHeader>
        <CardTitle>Retention</CardTitle>
        <CardDescription>
          How long each message stays in the log, how long its text and values stay readable, and how long its deliveries and clicks are kept one by one. Contacts, consent,
          suppressions and the figures of reports have no limit.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({ retention: asNumbers(values) });
          }}
        >
          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-3">
            {RETENTION_FIELDS.map(({ field, label, unit }) => (
              <NumberField
                key={field}
                id={`retention-${field}`}
                label={`${label}, in ${unit}`}
                hint={`${database.retentionBounds[field].min} to ${database.retentionBounds[field].max.toLocaleString('en-US')}`}
                value={values[field]}
                disabled={!isAdmin}
                onChange={(value) => setValues({ ...values, [field]: value })}
              />
            ))}
          </div>
          <p className="text-[13px] text-muted-foreground">Shortening one deletes what is older, within a day and for good.</p>
          <Problem>{save.problem}</Problem>
          <Button type="submit" disabled={!isAdmin || save.isPending || !changed(values, database.retention)}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

/** Numbers edited as text, so that a field can be empty while it is typed in. */
const asText = <T extends Record<string, number>>(values: T) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)])) as Record<keyof T, string>;
const asNumbers = <K extends string>(values: Record<K, string>) => Object.fromEntries(Object.entries<string>(values).map(([key, value]) => [key, Number(value)])) as Record<K, number>;
const changed = <K extends string>(values: Record<K, string>, saved: Record<K, number>) =>
  Object.values<string>(values).every((value) => value.trim() !== '') && (Object.keys(saved) as K[]).some((key) => Number(values[key]) !== saved[key]);

function NumberField({ id, label, hint, value, disabled, onChange }: { id: string; label: string; hint: string; value: string; disabled: boolean; onChange: (value: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" inputMode="numeric" value={value} disabled={disabled} aria-describedby={`${id}-hint`} onChange={(event) => onChange(event.target.value)} />
      <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
        {hint}
      </p>
    </div>
  );
}

const KEY_LIMIT_FIELDS: { field: keyof EmailKeyLimits; label: string }[] = [
  { field: 'addressesPerDay', label: 'Different addresses a day' },
  { field: 'criticalAddressesPerDay', label: 'Further addresses a day, critical messages only' },
  { field: 'automaticPerHour', label: 'People an hour, automatic messages' },
  { field: 'automaticPerDay', label: 'People a day, automatic messages' },
];

/** Settings → Keys and agents (EM-150, EM-079, EM-153). */
function KeySettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const [limits, setLimits] = useState(() => asText(database.keyLimits));
  const sending = useUpdate(database, (patch) => (patch.keySending ? 'Keys can send to many people.' : 'Keys can no longer send to many people.'));
  const save = useUpdate(database, 'Limits saved.');
  const isAdmin = role === 'admin';

  return (
    <div className="settings space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Sending to many people</CardTitle>
          <CardDescription>
            Off, a secret key writes to one person at a time, and so does an agent connected through MCP: it prepares the rest and a person sends it. On, a key can do what a signed-in
            Creator can, and must repeat the exact number of recipients each time.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-3">
            <Switch id="key-sending" checked={database.keySending} disabled={!isAdmin || sending.isPending} onCheckedChange={(checked) => sending.mutate({ keySending: checked })} />
            <Label htmlFor="key-sending">Let keys and agents send to many people</Label>
          </div>
          <Problem>{sending.problem}</Problem>
          <p className="text-[13px] text-muted-foreground">
            This guards against an agent’s mistake or haste, not against a stolen key: a key can invite people to the project, and a person can send. The activity names the key behind
            each invitation.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Limits of a key</CardTitle>
          <CardDescription>
            How many different people one key can write to, one at a time, and, while the switch above is off, how many receive an automatic message, such as a welcome, because of calls made
            with any key. Beyond a limit, messages are refused or wait for a person, and the team is told.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate({ keyLimits: asNumbers(limits) });
            }}
          >
            <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
              {KEY_LIMIT_FIELDS.map(({ field, label }) => (
                <NumberField
                  key={field}
                  id={`limit-${field}`}
                  label={label}
                  hint={`1 to ${database.keyLimitMaximums[field].toLocaleString('en-US')}`}
                  value={limits[field]}
                  disabled={!isAdmin}
                  onChange={(value) => setLimits({ ...limits, [field]: value })}
                />
              ))}
            </div>
            <Problem>{save.problem}</Problem>
            <Button type="submit" disabled={!isAdmin || save.isPending || !changed(limits, database.keyLimits)}>
              Save
            </Button>
          </form>
        </CardContent>
      </Card>
      <OnlyAdmins role={role} />
    </div>
  );
}

/** EM-004 to EM-006: what goes, what must be carried elsewhere, and what stays at the provider. */
function DeletePanel({ database }: { database: EmailDatabase }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const impact = useQuery({ queryKey: ['email-deletion-impact', database.id], queryFn: () => api.emailDeletionImpact(database.id), enabled: open });
  const remove = useMutation({
    mutationFn: () => api.deleteEmailDatabase(database.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['email-databases', database.projectId] });
      toast.success('Email database deleted.');
      await navigate(`/projects/${database.projectId}`, { replace: true });
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'The deletion did not complete.'),
  });
  const figure = (count: number, noun: string) => <strong className="numeric text-foreground">{pluralize(count, noun)}</strong>;

  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this email database</CardTitle>
        <CardDescription>Its contacts, their consent and every message go with it, and the unsubscribe links already sent stop working.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={`Delete ${database.name}?`}
          confirmText={database.name}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={
            impact.data ? (
              <>
                <p>
                  This deletes {figure(impact.data.contacts, 'contact')}, {impact.data.subscribedContacts.toLocaleString()} of them subscribed, and {figure(impact.data.messages, 'message')}.
                </p>
                {impact.data.sendingsInProgress > 0 ? (
                  <p className="text-destructive">{pluralize(impact.data.sendingsInProgress, 'sending')} in progress. Pause or stop before deleting.</p>
                ) : null}
                <p>{impact.data.notice}</p>
                <p>
                  Export{' '}
                  <a className="font-medium text-foreground underline underline-offset-4" href={`/v1/email-databases/${database.id}/export/suppressions`} download>
                    the suppressions and opt-outs
                  </a>{' '}
                  and{' '}
                  <a className="font-medium text-foreground underline underline-offset-4" href={`/v1/email-databases/${database.id}/export/contacts`} download>
                    the contacts with their consent
                  </a>
                  , as CSV.
                </p>
                {impact.data.unsubscribeLinksUntil ? (
                  <p>
                    Marketing messages were sent in the last 60 days. Several countries require their unsubscribe links to work for 30 to 60 days; that no longer applies from{' '}
                    {impact.data.unsubscribeLinksUntil}.
                  </p>
                ) : null}
                {impact.data.remainsAtProvider.length > 0 ? (
                  <div>
                    <p>Nothing is deleted at your mail provider. These stay there, for you to remove:</p>
                    <ul className="mt-1 list-disc pl-5">
                      {impact.data.remainsAtProvider.map((item) => (
                        <li key={`${item.connection}-${item.kind}-${item.name}`} className="break-words">
                          {item.kind} {item.name}, on {item.connection}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : impact.error ? (
              <p>{impact.error instanceof ApiError ? impact.error.message : 'What would be deleted could not be read.'}</p>
            ) : (
              <p>Working out what would be deleted.</p>
            )
          }
        />
      </CardContent>
    </Card>
  );
}
