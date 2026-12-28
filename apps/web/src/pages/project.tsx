import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KeyRoundIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RotateCwIcon,
  TrashIcon,
  XCircleIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError, type Credential, type CurrentUser } from '@/lib/api';
import { formerTimezoneName } from '@/lib/timezones';
import { AccessPanel } from '@/components/access-panel';
import { AppShell, BLEED, PageHeader } from '@/components/app-shell';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyField } from '@/components/copy-field';
import { EmptyState } from '@/components/empty-state';
import { ActProblem } from '@/components/email/delivery-parts';
import { useAct } from '@/components/email/parts';
import { ErasePanel } from '@/components/erase-panel';
import { useLosingReplies } from '@/components/losing-replies';
import { Problem } from '@/components/page-parts';
import { SupportWaiting } from '@/components/support/waiting';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatRelative, pluralize } from '@/lib/format';
import { MODULES, type ModuleKey } from '@/lib/modules';
import { cn } from '@/lib/utils';

const TABS = ['databases', 'keys', 'access', 'settings'];

/**
 * A project: its databases, its credentials, and its settings
 * (FR-012, FR-013, FR-020, FR-080 to FR-085).
 */
export function ProjectPage({ user }: { user: CurrentUser }) {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = TABS.includes(params.get('tab') ?? '') ? params.get('tab')! : 'databases';
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.getProject(projectId),
  });

  return (
    <AppShell
      user={user}
      projectId={project.error ? undefined : projectId}
      crumbs={[
        { label: 'Projects', to: '/' },
        { label: project.data?.name ?? 'Project' },
      ]}
    >
      {project.isLoading ? (
        <Skeleton className="h-64" />
      ) : project.error && !project.data ? (
        // As on the page of a database: what was read once stays.
        <EmptyState
          title="This project could not be loaded"
          description={
            project.error instanceof ApiError ? project.error.message : 'Try reloading the page.'
          }
          action={
            <Button variant="outline" asChild>
              <Link to="/">Back to projects</Link>
            </Button>
          }
        />
      ) : project.data ? (
        <>
          <PageHeader title={project.data.name} className="mb-3" meta={<span className="font-mono text-xs">{project.data.id}</span>} />
          <Tabs value={tab} onValueChange={(next) => setParams(next === 'databases' ? {} : { tab: next })}>
            <TabsList look="line" className={BLEED}>
              <TabsTrigger value="databases">Databases</TabsTrigger>
              <TabsTrigger value="keys">API keys</TabsTrigger>
              <TabsTrigger value="access">Access</TabsTrigger>
              <TabsTrigger value="settings">Settings</TabsTrigger>
            </TabsList>

            <TabsContent value="databases">
              {/* FD-001, FD-003: the six types side by side, each under its own heading. */}
              <div className="grid items-start gap-5 min-[88rem]:grid-cols-2">
                <FeedbackDatabases projectId={projectId} />
                <CrashDatabases projectId={projectId} />
                <AnalyticsDatabases projectId={projectId} />
                <ConfigDatabases projectId={projectId} />
                <EmailDatabases projectId={projectId} />
                <SupportDatabases projectId={projectId} />
              </div>
            </TabsContent>
            <TabsContent value="keys">
              <div className="space-y-4">
                <CredentialsTab projectId={projectId} />
                {project.data.role === 'admin' ? <UserTokensCard projectId={projectId} /> : null}
              </div>
            </TabsContent>
            <TabsContent value="access">
              <AccessPanel
                scope={{ kind: 'project', projectId, name: project.data.name }}
                currentUserId={user.id}
              />
            </TabsContent>
            <TabsContent value="settings">
              <SettingsTab projectId={projectId} name={project.data.name} />
            </TabsContent>
          </Tabs>
        </>
      ) : null}
    </AppShell>
  );
}

/** One database type of the project: what it is for, its databases, and the way to add one. */
function DatabaseSection<T extends { id: string; name: string; createdAt: string }>({
  module,
  heading,
  description,
  empty,
  createLabel,
  onCreate,
  query,
  columns,
  children,
}: {
  module: ModuleKey;
  heading: string;
  description: string;
  empty: string;
  createLabel: string;
  onCreate: () => void;
  query: { data?: T[] | undefined; isLoading: boolean; error: Error | null };
  columns: { label: string; numeric?: boolean; cell: (database: T) => React.ReactNode }[];
  children: React.ReactNode;
}) {
  const { icon: Icon, text, tint, href } = MODULES[module];
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 p-5">
        <div className="flex min-w-0 flex-1 basis-72 gap-3.5">
          <span className={cn('grid size-9 shrink-0 place-items-center rounded-md', tint, text)} aria-hidden="true">
            <Icon className="size-[18px]" />
          </span>
          <div className="space-y-1">
            <h2 className="text-[15px] font-semibold leading-tight">{heading}</h2>
            <p className="max-w-[60ch] text-[13px] leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={onCreate}>
          <PlusIcon />
          {createLabel}
        </Button>
      </div>
      <div className="border-t">
        {query.isLoading ? (
          <Skeleton className="m-5 h-16" />
        ) : query.error ? (
          <p className="p-5 text-sm text-destructive">{query.error instanceof ApiError ? query.error.message : 'These databases could not be loaded. Try reloading the page.'}</p>
        ) : query.data && query.data.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                {columns.map((column) => (
                  <TableHead key={column.label} className={column.numeric ? 'text-right' : undefined}>
                    {column.label}
                  </TableHead>
                ))}
                <TableHead className="hidden text-right sm:table-cell">Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {query.data.map((database) => (
                <TableRow key={database.id} className="relative">
                  <TableCell>
                    {/* The link covers its row, so the whole row opens the database. */}
                    <Link to={href(database.id)} className="font-medium after:absolute after:inset-0">
                      {database.name}
                    </Link>
                  </TableCell>
                  {columns.map((column) => (
                    <TableCell key={column.label} className={column.numeric ? 'numeric text-right' : 'text-muted-foreground'}>
                      {column.cell(database)}
                    </TableCell>
                  ))}
                  <TableCell className="numeric hidden whitespace-nowrap text-right text-muted-foreground sm:table-cell">{formatRelative(database.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="p-5 text-sm text-muted-foreground">{empty}</p>
        )}
      </div>
      {children}
    </Card>
  );
}

function FeedbackDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['databases', projectId], queryFn: () => api.listDatabases(projectId) });
  return (
    <DatabaseSection
      module="feedback"
      heading="Feedback databases"
      description="Each one is a form and the responses it collects, from your app or a shared link."
      empty="No feedback databases yet. Create one, build its form, then publish it to start collecting."
      createLabel="New feedback database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[
        {
          label: 'Form',
          cell: (database) =>
            database.activeFormVersion === null ? <Badge variant="outline">Unpublished</Badge> : <Badge>Version {database.activeFormVersion}</Badge>,
        },
        { label: 'Responses', numeric: true, cell: (database) => database.submissionCount.toLocaleString() },
      ]}
    >
      <CreateNamedDialog
        open={creating}
        onOpenChange={setCreating}
        id="database-name"
        title="New feedback database"
        description="This creates one form. You go straight to the builder."
        placeholder="In-app feedback"
        submitLabel="Create and open the builder"
        failure="The feedback database could not be created."
        create={(name) => api.createDatabase(projectId, name)}
        invalidate={[['databases', projectId], ['project', projectId]]}
        opens={(id) => `/databases/${id}/builder`}
      />
    </DatabaseSection>
  );
}

/** Release 6: the project's crash databases. */
function CrashDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['crash-databases', projectId], queryFn: () => api.listCrashDatabases(projectId) });
  return (
    <DatabaseSection
      module="crash"
      heading="Crash databases"
      description="Each one receives failure reports from one application and groups them, so a crash loop is one line here and one message in Slack."
      empty="No crash databases yet."
      createLabel="New crash database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[
        { label: 'Groups', numeric: true, cell: (database) => database.groupCount.toLocaleString() },
        { label: 'Reports kept', numeric: true, cell: (database) => database.reportCount.toLocaleString() },
      ]}
    >
      <CreateNamedDialog
        open={creating}
        onOpenChange={setCreating}
        id="crash-database-name"
        title="New crash database"
        description="One per application. Your project’s publishable key already lets it report; the Collect tab has the snippet."
        placeholder="Desktop app"
        failure="The crash database could not be created."
        create={(name) => api.createCrashDatabase(projectId, name)}
        invalidate={[['crash-databases', projectId]]}
        opens={(id) => `/crash-databases/${id}?tab=collect`}
      />
    </DatabaseSection>
  );
}

/** Remote Config 8.1: the project's config databases. */
function ConfigDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['config-databases', projectId], queryFn: () => api.listConfigDatabases(projectId) });
  return (
    <DatabaseSection
      module="config"
      heading="Config databases"
      description="Each one holds the values a product’s apps fetch at launch, and who gets which: switches, limits and copy, changed without shipping a release."
      empty="No config databases yet."
      createLabel="New config database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[{ label: 'Active version', cell: (database) => (database.activeVersion === null ? 'Nothing published' : `Version ${database.activeVersion}`) }]}
    >
      <CreateNamedDialog
        open={creating}
        onOpenChange={setCreating}
        id="config-database-name"
        title="New config database"
        description="One per product, which may ship several apps. Your project’s publishable key already lets them fetch from it."
        placeholder="Mobile app"
        failure="The config database could not be created."
        create={(name) => api.createConfigDatabase(projectId, name)}
        invalidate={[['config-databases', projectId]]}
        opens={(id) => `/config-databases/${id}`}
      />
    </DatabaseSection>
  );
}

/** Email PRD 8.1: the project's email databases. */
function EmailDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['email-databases', projectId], queryFn: () => api.listEmailDatabases(projectId) });
  return (
    <DatabaseSection
      module="email"
      heading="Email databases"
      description="Each one holds the people a product writes to, the lists they agreed to be on, and every message sent to them, through the mail provider you choose."
      empty="No email databases yet."
      createLabel="New email database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[{ label: 'Timezone', cell: (database) => database.timezone }]}
    >
      <CreateNamedDialog
        open={creating}
        onOpenChange={setCreating}
        id="email-database-name"
        title="New email database"
        description="One per product or brand. It starts on a test connection that delivers nothing, so you can try everything before you connect a mail provider."
        placeholder="Harbour"
        failure="The email database could not be created."
        create={async (name) => {
          const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
          try {
            return await api.createEmailDatabase(projectId, { name, timezone });
          } catch (error) {
            // A zone this server has no name for yet: it starts in UTC, and Settings changes it.
            if (error instanceof ApiError && error.code === 'timezone_invalid') return api.createEmailDatabase(projectId, { name });
            throw error;
          }
        }}
        invalidate={[['email-databases', projectId]]}
        opens={(id) => `/email-databases/${id}`}
      />
    </DatabaseSection>
  );
}

/** Customer Support 8.1: the project's support databases, with how many conversations wait for the team. */
function SupportDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['support-databases', projectId], queryFn: () => api.listSupportDatabases(projectId) });
  return (
    <DatabaseSection
      module="support"
      heading="Support databases"
      description="Each one is an inbox: people write to your team from inside your application, and read the answers there."
      empty="No support databases yet."
      createLabel="New support database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[{ label: 'Waiting for your team', numeric: true, cell: (database) => <SupportWaiting databaseId={database.id} /> }]}
    >
      <CreateNamedDialog
        open={creating}
        onOpenChange={setCreating}
        id="support-database-name"
        title="New support database"
        description="One per product or team. People see this name until you choose another. It needs no mail provider: Channels has the code for your application."
        placeholder="Mobile app support"
        failure="The support database could not be created."
        create={(name) => api.createSupportDatabase(projectId, name)}
        invalidate={[['support-databases', projectId]]}
        opens={(id) => `/support-databases/${id}?tab=channels`}
      />
    </DatabaseSection>
  );
}

/** Foundations FD-036: a project Admin ends every token at once. */
function UserTokensCard({ projectId }: { projectId: string }) {
  const [ending, setEnding] = useState(false);
  const end = useMutation({
    mutationFn: () => api.revokeUserTokens(projectId),
    onSuccess: () => {
      setEnding(false);
      toast.success('Every user token has ended.');
    },
  });
  return (
    <div className="settings">
      <Card>
        <CardHeader>
          <CardTitle>User tokens</CardTitle>
          <CardDescription>
            Your backend obtains one with a secret key, to prove to Inlet who is signed in to your application. Each ends by itself, within a day at most. Revoking the key does not end those it obtained.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="destructive-outline" onClick={() => setEnding(true)}>
            <XCircleIcon />
            End all tokens
          </Button>
          <ConfirmDialog
            open={ending}
            onOpenChange={(open) => (end.reset(), setEnding(open))}
            title="End all user tokens?"
            confirmLabel="End all tokens"
            pendingLabel="Ending"
            pending={end.isPending}
            onConfirm={() => end.mutate()}
            description={
              <>
                <p>Every token given so far, in every application of this project, stops working at once.</p>
                <p>No conversation is lost. Applications ask your backend for a new token, and people who are signed in go on where they were.</p>
                <p>If a secret key has leaked, revoke it first: whoever holds it can obtain new tokens.</p>
              </>
            }
          >
            <Problem>{end.error ? (end.error instanceof ApiError ? end.error.message : 'The tokens could not be ended. Try again.') : null}</Problem>
          </ConfirmDialog>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * UX Analytics 8.1: the project's analytics databases. Creating one asks for a reporting
 * timezone, proposed from the browser and confirmed by the person (AN-002), because it
 * decides every day, week and month the database reports and can never change.
 */
function AnalyticsDatabases({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const databases = useQuery({ queryKey: ['analytics-databases', projectId], queryFn: () => api.listAnalyticsDatabases(projectId) });
  return (
    <DatabaseSection
      module="analytics"
      heading="Analytics databases"
      description="Each one counts how a product is used: active installations, funnels and retention, from the events its apps send."
      empty="No analytics databases yet."
      createLabel="New analytics database"
      onCreate={() => setCreating(true)}
      query={databases}
      columns={[{ label: 'Reporting timezone', cell: (database) => database.timezone }]}
    >
      {creating ? <CreateAnalyticsDatabaseDialog projectId={projectId} onClose={() => setCreating(false)} /> : null}
    </DatabaseSection>
  );
}

/** A database that needs only a name; the analytics one also asks for its timezone. */
function CreateNamedDialog({
  open,
  onOpenChange,
  id,
  title,
  description,
  placeholder,
  submitLabel = 'Create',
  failure,
  create: createDatabase,
  invalidate,
  opens,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  id: string;
  title: string;
  description: string;
  placeholder: string;
  submitLabel?: string;
  failure: string;
  create: (name: string) => Promise<{ id: string }>;
  invalidate: string[][];
  opens: (id: string) => string;
}) {
  const [name, setName] = useState('');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: () => createDatabase(name.trim()),
    onSuccess: async (database) => {
      for (const queryKey of invalidate) await queryClient.invalidateQueries({ queryKey });
      setName('');
      onOpenChange(false);
      await navigate(opens(database.id));
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : failure),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="my-5 space-y-1.5">
            <Label htmlFor={id}>Name</Label>
            <Input id={id} value={name} autoFocus required maxLength={200} placeholder={placeholder} onChange={(event) => setName(event.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || name.trim().length === 0}>
              {create.isPending ? 'Creating' : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * AN-005's message names a command and a variable between backticks, as the API sends it;
 * they are shown as code rather than as literal backticks.
 */
function withCodeSpans(text: string) {
  return text.split('`').map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="font-mono text-[12px]">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function CreateAnalyticsDatabaseDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [confirmed, setConfirmed] = useState(false);
  const [zoneProblem, setZoneProblem] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState<string | null>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: () => api.createAnalyticsDatabase(projectId, name.trim(), timezone.trim()),
    onSuccess: async (database) => {
      await queryClient.invalidateQueries({ queryKey: ['analytics-databases', projectId] });
      onClose();
      await navigate(`/analytics-databases/${database.id}`);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'analytics_not_enabled') {
        setNotEnabled(error.message);
        return;
      }
      if (error instanceof ApiError && error.code === 'timezone_invalid') {
        // AN-002: a zone renamed after the server's timezone data was published is known to
        // it by its former name; propose that, and ask again.
        const former = formerTimezoneName(timezone.trim());
        setConfirmed(false);
        if (former) {
          setTimezone(former);
          setZoneProblem(`The server does not list ${timezone.trim()}. It knows the same zone as ${former}, which is filled in. Confirm it to continue.`);
        } else {
          setZoneProblem(`${error.message} Enter another zone, such as Europe/Paris.`);
        }
        return;
      }
      toast.error(error instanceof ApiError ? error.message : 'The analytics database could not be created.');
    },
  });

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent>
        {notEnabled ? (
          <>
            <DialogHeader>
              <DialogTitle>Analytics is not enabled</DialogTitle>
              <DialogDescription>{withCodeSpans(notEnabled)}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" onClick={onClose}>
                Close
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <DialogHeader>
              <DialogTitle>New analytics database</DialogTitle>
              <DialogDescription>
                One per product, which may ship several apps. Your project’s publishable key already
                lets its apps send events.
              </DialogDescription>
            </DialogHeader>
            <div className="my-5 space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="analytics-database-name">Name</Label>
                <Input
                  id="analytics-database-name"
                  value={name}
                  autoFocus
                  required
                  maxLength={200}
                  placeholder="Checkout app"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="analytics-database-timezone">Reporting timezone</Label>
                <Input
                  id="analytics-database-timezone"
                  value={timezone}
                  required
                  maxLength={64}
                  onChange={(event) => {
                    setTimezone(event.target.value);
                    setConfirmed(false);
                    setZoneProblem(null);
                  }}
                />
                {zoneProblem ? (
                  <p role="alert" className="text-[13px] text-destructive">
                    {zoneProblem}
                  </p>
                ) : null}
                <div className="flex items-start gap-2 pt-1">
                  <Checkbox
                    id="analytics-database-timezone-confirm"
                    checked={confirmed}
                    onCheckedChange={(value) => setConfirmed(value === true)}
                  />
                  <Label htmlFor="analytics-database-timezone-confirm" className="text-[13px] leading-snug font-normal">
                    Days, weeks and months are counted in {timezone.trim() || 'this zone'}. It cannot be
                    changed later.
                  </Label>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={create.isPending || name.trim().length === 0 || timezone.trim().length === 0 || !confirmed}>
                {create.isPending ? 'Creating' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CredentialsTab({ projectId }: { projectId: string }) {
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ secret: string; type: string } | null>(null);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const queryClient = useQueryClient();

  const credentials = useQuery({
    queryKey: ['credentials', projectId],
    queryFn: () => api.listCredentials(projectId),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['credentials', projectId] });

  const rotate = useMutation({
    mutationFn: (credentialId: string) => api.rotateCredential(projectId, credentialId),
    onSuccess: async (credential) => {
      await invalidate();
      setRevealed({ secret: credential.secret, type: credential.type });
    },
    onError: (error) =>
      toast.error(error instanceof ApiError ? error.message : 'That key could not be rotated.'),
  });

  const revoke = useMutation({
    mutationFn: (credentialId: string) => api.revokeCredential(projectId, credentialId),
    onSuccess: async () => {
      await invalidate();
      setRevoking(null);
      toast.success('That key no longer works.');
    },
    onError: (error) =>
      toast.error(error instanceof ApiError ? error.message : 'That key could not be revoked.'),
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid max-w-5xl flex-1 gap-x-10 gap-y-2 text-sm leading-relaxed text-muted-foreground md:grid-cols-2">
          <p>
            A <strong className="font-medium text-foreground">publishable client key</strong> is
            safe to ship in a browser or mobile app. It can read the published form, open a
            submission intent, upload screenshots and submit.
          </p>
          <p>
            A <strong className="font-medium text-foreground">secret server key</strong> carries
            Admin authority over this project. Keep it on a server. It is shown once.
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>
          <PlusIcon />
          New key
        </Button>
      </div>

      {credentials.isLoading ? (
        <Skeleton className="h-32" />
      ) : credentials.data && credentials.data.length > 0 ? (
        <Card>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Label</TableHead>
                <TableHead className="hidden sm:table-cell">Type</TableHead>
                <TableHead>Key</TableHead>
                <TableHead className="hidden sm:table-cell">Last used</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {credentials.data.map((credential) => (
                <TableRow key={credential.id} className={credential.revokedAt ? 'opacity-60' : ''}>
                  <TableCell>
                    <span className="font-medium">{credential.label}</span>
                    {credential.revokedAt ? (
                      <Badge variant="destructive" className="ml-2">
                        Revoked
                      </Badge>
                    ) : null}
                    {credential.rotatedAt && !credential.revokedAt ? (
                      <Badge variant="muted" className="ml-2">
                        Rotated {formatRelative(credential.rotatedAt)}
                      </Badge>
                    ) : null}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <Badge variant={credential.type === 'secret' ? 'primary' : 'default'}>
                      {credential.type === 'secret' ? 'Secret server' : 'Publishable client'}
                    </Badge>
                  </TableCell>
                  <TableCell className="w-[40%] min-w-44">
                    {credential.revokedAt ? (
                      <span className="text-sm text-muted-foreground">Destroyed on revoke</span>
                    ) : credential.key ? (
                      <CopyField value={credential.key} />
                    ) : (
                      <code className="font-mono text-xs text-muted-foreground">
                        {credential.prefix}
                        {'•'.repeat(8)}
                        {credential.lastFour}
                      </code>
                    )}
                  </TableCell>
                  <TableCell className="numeric hidden text-muted-foreground sm:table-cell">
                    {credential.lastUsedAt ? formatRelative(credential.lastUsedAt) : 'Never'}
                  </TableCell>
                  <TableCell>
                    {credential.revokedAt ? null : (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" aria-label={`Manage ${credential.label}`}>
                            <MoreHorizontalIcon />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => rotate.mutate(credential.id)}>
                            <RotateCwIcon />
                            Rotate
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => setRevoking(credential)}
                          >
                            <XCircleIcon />
                            Revoke
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : (
        <EmptyState
          icon={<KeyRoundIcon />}
          title="No API keys yet"
          description="Create a publishable client key to integrate your app."
          action={
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              Create a key
            </Button>
          }
        />
      )}

      <CreateCredentialDialog
        projectId={projectId}
        open={creating}
        onOpenChange={setCreating}
        onCreated={(credential) => setRevealed({ secret: credential.secret, type: credential.type })}
      />

      <Dialog open={revealed !== null} onOpenChange={() => setRevealed(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {revealed?.type === 'secret' ? 'Copy this secret server key now' : 'Your new key'}
            </DialogTitle>
            <DialogDescription>
              {revealed?.type === 'secret'
                ? 'This is the only time the full key is shown. Store it where your server can read it.'
                : 'A publishable key stays readable here, so you can copy it again later.'}
            </DialogDescription>
          </DialogHeader>
          {revealed ? <CopyField value={revealed.secret} label="Key" /> : null}
          <DialogFooter>
            <Button onClick={() => setRevealed(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={() => setRevoking(null)}
        title={`Revoke ${revoking?.label ?? 'this key'}`}
        confirmLabel="Revoke key"
        pending={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        description={
          <>
            <p>Every request made with this key is refused from now on.</p>
            <p>
              Any client still using it stops working. The key value is destroyed and cannot be
              recovered.
            </p>
          </>
        }
      />
    </div>
  );
}

function CreateCredentialDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (credential: { secret: string; type: string }) => void;
}) {
  const [label, setLabel] = useState('');
  const [type, setType] = useState<'publishable' | 'secret'>('publishable');
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: () => api.createCredential(projectId, type, label.trim()),
    onSuccess: async (credential) => {
      await queryClient.invalidateQueries({ queryKey: ['credentials', projectId] });
      setLabel('');
      onOpenChange(false);
      onCreated(credential);
    },
    onError: (error) =>
      toast.error(error instanceof ApiError ? error.message : 'That key could not be created.'),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>New API key</DialogTitle>
            <DialogDescription>Keys belong to the project, not to you.</DialogDescription>
          </DialogHeader>

          <div className="my-5 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="credential-type">Type</Label>
              <Select value={type} onValueChange={(next) => setType(next as typeof type)}>
                <SelectTrigger id="credential-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="publishable">Publishable client key</SelectItem>
                  <SelectItem value="secret">Secret server key</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {type === 'publishable'
                  ? 'Safe to embed in a browser or mobile app. Limited to the client flows: feedback, crash reports, analytics events, fetching a published config and writing to support.'
                  : 'Full Admin authority over this project. Shown once.'}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="credential-label">Label</Label>
              <Input
                id="credential-label"
                value={label}
                required
                maxLength={100}
                placeholder={type === 'publishable' ? 'iOS app' : 'Reporting job'}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || label.trim().length === 0}>
              {create.isPending ? 'Creating' : 'Create key'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SettingsTab({ projectId, name }: { projectId: string; name: string }) {
  const [draftName, setDraftName] = useState(name);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const databases = useQuery({
    queryKey: ['databases', projectId],
    queryFn: () => api.listDatabases(projectId),
  });

  const rename = useMutation({
    mutationFn: () => api.renameProject(projectId, draftName.trim()),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast.success('Project renamed.');
    },
    onError: (error) =>
      toast.error(error instanceof ApiError ? error.message : 'The project could not be renamed.'),
  });

  const remove = useAct({
    mutationFn: (accepted: boolean) => api.deleteProject(projectId, accepted),
    onSuccess: () => done(),
    // Without an answer it may have been done, or be under way.
    onError: async (error) => {
      if (error instanceof ApiError && error.status !== 404) return;
      const isGone = await api.getProject(projectId).then(
        () => false,
        (reading: unknown) => reading instanceof ApiError && reading.status === 404,
      );
      if (isGone) await done();
    },
  });
  const done = async () => {
    await queryClient.invalidateQueries({ queryKey: ['projects'] });
    toast.success('Project deleted.');
    await navigate('/', { replace: true });
  };
  const losing = useLosingReplies(remove.error, 0, 'Delete');

  const totalSubmissions = (databases.data ?? []).reduce(
    (sum, database) => sum + database.submissionCount,
    0,
  );

  return (
    <div className="settings space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Name</CardTitle>
          <CardDescription>Shown in the project list and in breadcrumbs.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              rename.mutate();
            }}
          >
            <Input
              value={draftName}
              maxLength={200}
              aria-label="Project name"
              onChange={(event) => setDraftName(event.target.value)}
            />
            <Button
              type="submit"
              variant="outline"
              disabled={rename.isPending || draftName.trim() === name || draftName.trim() === ''}
            >
              Save
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Foundations FD-033: the project's erasure of an installation ID, a user ID or an address. */}
      <ErasePanel projectId={projectId} />

      <Card className="border-destructive/40">
        <CardHeader>
          <CardTitle>Delete this project</CardTitle>
          <CardDescription>
            This removes every database it contains, with its responses, crash reports, events,
            config versions, contacts, messages and support conversations, and every API key. It cannot be undone.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="destructive-outline" onClick={() => setDeleting(true)}>
            <TrashIcon />
            Delete project
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={deleting}
        onOpenChange={(open) => remove.isBusy() || (remove.reset(), losing.forget(), setDeleting(open))}
        title={`Delete ${name}`}
        confirmText={name}
        confirmLabel="Delete project"
        pending={remove.isPending}
        blocked={losing.blocked}
        onConfirm={() => remove.mutate(losing.accepted)}
        description={
          <>
            <p>
              This deletes {pluralize(databases.data?.length ?? 0, 'feedback database')} and{' '}
              {pluralize(totalSubmissions, 'response')}, with every screenshot attached to them.
            </p>
            <p>
              Exports contain data only. Download any screenshots you need before deleting. Every
              API key in this project stops working immediately.
            </p>
          </>
        }
      >
        {losing.ask}
        <ActProblem error={losing.error} lost="No answer came, so it may be deleted already, or still be under way. Look at your projects before you try again." />
      </ConfirmDialog>
    </div>
  );
}
