import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderPlusIcon, InboxIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError, type CurrentUser, type Project } from '@/lib/api';
import { MODULES, useProjectDatabases } from '@/lib/modules';
import { cn } from '@/lib/utils';
import { AppShell, PageHeader } from '@/components/app-shell';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { formatRelative, pluralize } from '@/lib/format';

/** FR-010, FR-011: create and list projects. */
export function ProjectsPage({ user }: { user: CurrentUser }) {
  const [creating, setCreating] = useState(false);
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.listProjects() });

  return (
    <AppShell user={user} crumbs={[{ label: 'Projects' }]}>
      <PageHeader
        title="Projects"
        description="A project holds your databases and the API keys that reach them."
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            New project
          </Button>
        }
      />

      {projects.isLoading ? (
        <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          <Skeleton className="h-44" />
          <Skeleton className="h-44" />
        </div>
      ) : projects.error ? (
        <EmptyState
          title="Projects could not be loaded"
          description={
            projects.error instanceof ApiError ? projects.error.message : 'Try reloading the page.'
          }
        />
      ) : projects.data && projects.data.length > 0 ? (
        <ul className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {projects.data.map((project, index) => (
            <ProjectPanel key={project.id} project={project} preview={index < PROJECTS_PREVIEWED} />
          ))}
        </ul>
      ) : (
        <EmptyState
          icon={<InboxIcon />}
          title="No projects yet"
          description="Create a project, then add a database for feedback, crashes, analytics, remote config or email."
          action={
            <Button onClick={() => setCreating(true)}>
              <FolderPlusIcon />
              Create your first project
            </Button>
          }
        />
      )}

      <CreateProjectDialog open={creating} onOpenChange={setCreating} />
    </AppShell>
  );
}

/**
 * ponytail: a panel lists its databases with four requests, so only the first projects do;
 * the rest show their name and open as before. An aggregate endpoint is the upgrade.
 */
const PROJECTS_PREVIEWED = 12;

/** A project with a way straight into each of its databases, which is where the work is. */
function ProjectPanel({ project, preview }: { project: Project; preview: boolean }) {
  const { groups, isLoading } = useProjectDatabases(project.id, preview);
  return (
    <li>
      <Card className="flex h-full flex-col">
        <Link to={`/projects/${project.id}`} className="group flex items-start justify-between gap-3 rounded-t-lg p-5 pb-4 transition-colors hover:bg-muted/60 focus-visible:-outline-offset-2">
          <span className="min-w-0 space-y-1">
            <h2 className="truncate text-base font-semibold leading-tight">{project.name}</h2>
            <span className="numeric block text-[13px] text-muted-foreground">Created {formatRelative(project.createdAt)}</span>
          </span>
          <Badge variant="muted" className="capitalize">
            {project.role}
          </Badge>
        </Link>
        <div className="flex-1 border-t p-2">
          {isLoading ? (
            <Skeleton className="m-1 h-16" />
          ) : groups.length > 0 ? (
            <ul className="grid gap-px sm:grid-cols-2">
              {groups.flatMap(({ module, databases }) => {
                const { icon: Icon, label, text, href } = MODULES[module];
                return databases.map((database) => (
                  <li key={database.id} className="min-w-0">
                    <Link to={href(database.id)} className="flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors hover:bg-accent">
                      <Icon className={cn('size-4 shrink-0', text)} aria-hidden="true" />
                      <span className="sr-only">{label}: </span>
                      <span className="truncate">{database.name}</span>
                    </Link>
                  </li>
                ));
              })}
            </ul>
          ) : (
            <p className="px-3 py-2 text-[13px] text-muted-foreground">
              {preview ? 'No databases yet. Open the project to add one.' : pluralize(project.feedbackDatabaseCount, 'feedback database')}
            </p>
          )}
        </div>
      </Card>
    </li>
  );
}

function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState('');
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: () => api.createProject(name.trim()),
    onSuccess: async (project) => {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast.success(`Project "${project.name}" is ready.`);
      setName('');
      onOpenChange(false);
    },
    onError: (error) => {
      toast.error(error instanceof ApiError ? error.message : 'The project could not be created.');
    },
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
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>You become this project's Admin.</DialogDescription>
          </DialogHeader>

          <div className="my-5 space-y-1.5">
            <Label htmlFor="project-name">Name</Label>
            <Input
              id="project-name"
              value={name}
              autoFocus
              required
              maxLength={200}
              placeholder="Deblock App"
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || name.trim().length === 0}>
              {create.isPending ? 'Creating' : 'Create project'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
