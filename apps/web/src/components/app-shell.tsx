import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpenIcon, ChevronRightIcon, LayoutGridIcon, LogOutIcon, MenuIcon, PanelLeftIcon, SearchIcon, XIcon } from 'lucide-react';
import { api, type CurrentUser } from '@/lib/api';
import { forgetMember } from '@/lib/session';
import { MODULES, useProjectDatabases, type ModuleKey } from '@/lib/modules';
import { cn } from '@/lib/utils';
import { CommandPalette } from '@/components/command-palette';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Wordmark } from '@/components/logo';
import { saveBeforeLeaving } from '@/components/support/drafts';
import { hasOpening } from '@/components/support/openings';
import { unanswered } from '@/components/support/sending';
import { ThemeToggle } from '@/components/theme-toggle';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export type Crumb = { label: string; to?: string };

const LAST_PROJECT = 'inlet-last-project';
const SIDEBAR = 'inlet-sidebar';

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    // Site data can be blocked; the defaults are fine.
    return null;
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not being able to remember a convenience is not worth an error.
  }
}

/**
 * The management interface's frame: the sidebar holds the project and all its databases, so
 * a sideways move is one click from anywhere (PRD 20.5, Navigation), and the page has the
 * rest of the width.
 */
export function AppShell({
  user,
  crumbs = [],
  context,
  projectId,
  module,
  children,
}: {
  user: CurrentUser;
  crumbs?: Crumb[];
  /**
   * Replaces the breadcrumb where a page can offer somewhere to go rather than only
   * where it is — the database switcher.
   */
  context?: React.ReactNode;
  /** The project on screen; without one the sidebar keeps the project last opened. */
  projectId?: string | undefined;
  /** The database type on screen, whose hue becomes the accent. */
  module?: ModuleKey;
  children: React.ReactNode;
}) {
  const location = useLocation();
  const [searching, setSearching] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(() => stored(SIDEBAR) === 'collapsed');
  const shownProject = projectId ?? stored(LAST_PROJECT) ?? undefined;

  useEffect(() => {
    if (projectId) store(LAST_PROJECT, projectId);
  }, [projectId]);
  useEffect(() => setDrawer(false), [location.pathname, location.search]);

  // On the root, not on a wrapper: dialogs and menus are portalled to the body and take the hue too.
  useLayoutEffect(() => {
    if (module) document.documentElement.dataset.module = module;
    else delete document.documentElement.dataset.module;
    return () => {
      delete document.documentElement.dataset.module;
    };
  }, [module]);

  const toggle = () => {
    setCollapsed(!collapsed);
    store(SIDEBAR, collapsed ? 'open' : 'collapsed');
  };
  const sidebar = <Sidebar user={user} projectId={shownProject} onSearch={() => (setDrawer(false), setSearching(true))} />;

  return (
    <div className="flex min-h-dvh bg-background">
      <a href="#content" className="sr-only z-50 rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background focus:not-sr-only focus:fixed focus:left-3 focus:top-3">
        Skip to the page
      </a>

      {collapsed ? null : <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r bg-rail lg:block">{sidebar}</aside>}

      <DialogPrimitive.Root open={drawer} onOpenChange={setDrawer}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[oklch(0.15_0.02_235/0.55)] duration-150 data-[state=open]:animate-in data-[state=open]:fade-in-0 lg:hidden" />
          <DialogPrimitive.Content className="fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] border-r bg-rail shadow-lg duration-200 ease-out data-[state=open]:animate-in data-[state=open]:slide-in-from-left lg:hidden" aria-describedby={undefined}>
            <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
            {sidebar}
            <DialogPrimitive.Close className="absolute right-3 top-3.5 grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Close navigation">
              <XIcon className="size-4" />
            </DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-13 items-center gap-2 border-b bg-background px-4 sm:px-6 lg:px-8">
          <Button variant="ghost" size="icon-sm" className="-ml-2 lg:hidden" aria-label="Open navigation" onClick={() => setDrawer(true)}>
            <MenuIcon />
          </Button>
          <Button variant="ghost" size="icon-sm" className="-ml-2 hidden text-muted-foreground lg:inline-flex" aria-label={collapsed ? 'Show the sidebar' : 'Hide the sidebar'} aria-pressed={!collapsed} onClick={toggle}>
            <PanelLeftIcon />
          </Button>
          <div className="min-w-0 flex-1 pl-1">{context ?? <Breadcrumb crumbs={crumbs} />}</div>
          <Button variant="ghost" size="icon-sm" className={cn(!collapsed && 'lg:hidden')} aria-label="Go to a project or database" onClick={() => setSearching(true)}>
            <SearchIcon />
          </Button>
        </header>

        <main id="content" tabIndex={-1} key={location.pathname} className="w-full min-w-0 flex-1 px-4 py-6 outline-hidden focus-visible:outline-hidden sm:px-6 lg:px-8">
          {children}
        </main>
      </div>

      <CommandPalette open={searching} onOpenChange={setSearching} projectId={shownProject} />
    </div>
  );
}

function Breadcrumb({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            // On a phone only the way back up and the page itself fit.
            <li key={`${crumb.label}-${index}`} className={cn('min-w-0 items-center gap-1.5', index < crumbs.length - 2 ? 'hidden sm:flex' : 'flex')}>
              {index > 0 ? <ChevronRightIcon className={cn('size-3.5 shrink-0 opacity-60', index === crumbs.length - 2 && 'hidden sm:block')} aria-hidden="true" /> : null}
              {crumb.to && !last ? (
                <Link className="truncate transition-colors hover:text-foreground" to={crumb.to}>
                  {crumb.label}
                </Link>
              ) : (
                <span className="truncate font-medium text-foreground" aria-current={last ? 'page' : undefined}>
                  {crumb.label}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

const ITEM = 'flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground';

function Sidebar({ user, projectId, onSearch }: { user: CurrentUser; projectId: string | undefined; onSearch: () => void }) {
  const { pathname } = useLocation();
  const queryClient = useQueryClient();
  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => api.getProject(projectId!), enabled: Boolean(projectId) });
  const { groups } = useProjectDatabases(projectId);
  const signOut = useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: () => {
      queryClient.clear();
      // What this member was writing to somebody is not for the next one at this tab.
      // It was saved, or its author was asked, before (`leave`).
      forgetMember(user.id);
      window.location.assign('/sign-in');
    },
  });
  /** What signing out would lose, in sentences: asked about first. */
  const [lost, setLost] = useState<string[]>([]);
  const leave = async () => {
    const sentences = [
      ...(await saveBeforeLeaving(user.id)),
      ...(hasOpening(user.id) ? ['The message you began to somebody is not sent, and not kept.'] : []),
      ...(unanswered(user.id) > 0 ? ['Inlet has not answered yet about a reply you sent. It may have left.'] : []),
    ];
    if (sentences.length > 0) setLost(sentences);
    else signOut.mutate();
  };
  const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-13 shrink-0 items-center px-4">
        <Link to="/" className="rounded-md" aria-label="Inlet home">
          <Wordmark />
        </Link>
      </div>

      <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-2 pb-4 pt-1">
        <div className="space-y-1">
          <button type="button" className={cn(ITEM, 'w-full border border-input bg-card shadow-xs hover:bg-card')} onClick={onSearch}>
            <SearchIcon className="size-4 shrink-0" />
            Go to…
            <kbd className="ml-auto font-sans text-xs">{mac ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          <NavLink to="/" end className={({ isActive }) => cn(ITEM, 'mt-2', isActive && 'bg-accent font-medium text-foreground')}>
            <LayoutGridIcon className="size-4 shrink-0" />
            Projects
          </NavLink>
        </div>

        {project.data || groups.length > 0 ? (
          <div className="space-y-4">
            {project.data ? (
              <Link to={`/projects/${project.data.id}`} aria-current={pathname === `/projects/${project.data.id}` ? 'page' : undefined} className={cn(ITEM, 'font-semibold text-foreground', pathname === `/projects/${project.data.id}` && 'bg-accent')}>
                <span className="truncate">{project.data.name}</span>
              </Link>
            ) : null}
            {groups.map(({ module, databases }) => {
              const { icon: Icon, label, text, href } = MODULES[module];
              return (
                <div key={module}>
                  <p className="px-2.5 pb-1 text-xs text-muted-foreground">{label}</p>
                  <ul className="space-y-px">
                    {databases.map((database) => {
                      const here = pathname === href(database.id) || pathname.startsWith(`${href(database.id)}/`);
                      return (
                        <li key={database.id}>
                          <Link to={href(database.id)} title={database.name} aria-current={here ? 'page' : undefined} className={cn(ITEM, here && 'bg-accent font-medium text-foreground')}>
                            <Icon className={cn('size-4 shrink-0', text)} />
                            <span className="truncate">{database.name}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        ) : null}
      </nav>

      <div className="flex shrink-0 items-center gap-1 border-t px-2 py-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" className="h-9 min-w-0 flex-1 justify-start gap-2.5 px-2 font-normal" aria-label={`Account of ${user.displayName}`}>
              <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-foreground text-[11px] font-semibold text-background">{user.displayName.slice(0, 1).toUpperCase()}</span>
              <span className="truncate text-[13px]">{user.displayName}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="min-w-56">
            <DropdownMenuLabel className="truncate">{user.email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void leave()} data-testid="sign-out">
              <LogOutIcon />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" asChild title="API documentation">
          <a href="/docs" target="_blank" rel="noreferrer" aria-label="API documentation">
            <BookOpenIcon />
          </a>
        </Button>
        <ThemeToggle />
      </div>
      <ConfirmDialog
        open={lost.length > 0}
        onOpenChange={(open) => !open && setLost([])}
        title="Sign out and lose what is not kept?"
        confirmLabel="Sign out"
        cancelLabel="Stay"
        pending={signOut.isPending}
        pendingLabel="Signing out"
        onConfirm={() => signOut.mutate()}
        description={lost.map((sentence) => (
          <p key={sentence}>{sentence}</p>
        ))}
      />
    </div>
  );
}

/** The rule under a page's header runs the width of the page, whatever its gutters. */
export const BLEED = '-mx-4 px-4 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8';

/** A page's name, its state in words, and what can be done from here. With `module`, a database's. */
export function PageHeader({
  title,
  description,
  meta,
  module,
  actions,
  className,
}: {
  title: string;
  description?: React.ReactNode;
  /** The state line, as elements separated by space rather than by punctuation. */
  meta?: React.ReactNode;
  module?: ModuleKey;
  actions?: React.ReactNode;
  className?: string;
}) {
  const Icon = module ? MODULES[module].icon : null;
  return (
    <div className={cn('mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-4', className)}>
      <div className="flex min-w-0 max-w-full items-center gap-3.5">
        {Icon ? (
          <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/12 text-primary" aria-hidden="true">
            <Icon className="size-5" />
          </span>
        ) : null}
        <div className="min-w-0 space-y-1">
          <h1 className="break-words text-[22px] font-semibold leading-tight tracking-[-0.015em]">{title}</h1>
          {description ? <p className="max-w-[72ch] text-sm text-muted-foreground">{description}</p> : null}
          {meta ? <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-muted-foreground">{meta}</div> : null}
        </div>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
