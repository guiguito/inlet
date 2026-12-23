import { useEffect, useId, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQueries, useQuery } from '@tanstack/react-query';
import { FolderIcon, SearchIcon, type LucideIcon } from 'lucide-react';
import { api } from '@/lib/api';
import { MODULE_KEYS, MODULES, databaseQueries } from '@/lib/modules';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

type Entry = { key: string; label: string; context: string; to: string; icon: LucideIcon; tone: string };

/**
 * ponytail: five list requests per project, made when the palette first opens, for the open
 * project and the next 24, and the palette says so when there are more. An aggregate endpoint is the upgrade if a deployment outgrows that.
 */
const PROJECTS_SEARCHED = 25;

/** Jump to any project or database by name: Cmd or Ctrl and K, or the sidebar's Go to. */
export function CommandPalette({ open, onOpenChange, projectId }: { open: boolean; onOpenChange: (open: boolean) => void; projectId: string | undefined }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-[12dvh] flex max-w-xl translate-y-0 flex-col gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">Go to a project or database</DialogTitle>
        <DialogDescription className="sr-only">Type part of a name, then choose with the arrow keys and Enter.</DialogDescription>
        <Finder projectId={projectId} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function Finder({ projectId, onDone }: { projectId: string | undefined; onDone: () => void }) {
  const id = useId();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.listProjects() });
  const all = projects.data ?? [];
  const searched = [...all.filter((project) => project.id === projectId), ...all.filter((project) => project.id !== projectId)].slice(0, PROJECTS_SEARCHED);
  const lists = useQueries({ queries: searched.flatMap((project) => databaseQueries(project.id).map((entry) => ({ ...entry, queryFn: entry.queryFn as () => Promise<{ id: string; name: string }[]> }))) });

  const entries: Entry[] = [
    ...all.map((project) => ({ key: project.id, label: project.name, context: 'Project', to: `/projects/${project.id}`, icon: FolderIcon, tone: 'text-muted-foreground' })),
    ...lists.flatMap((list, index) => {
      const project = searched[Math.floor(index / MODULE_KEYS.length)]!;
      const { label, icon, text, href } = MODULES[MODULE_KEYS[index % MODULE_KEYS.length]!];
      return (list.data ?? []).map((database) => ({ key: database.id, label: database.name, context: `${label} in ${project.name}`, to: href(database.id), icon, tone: text }));
    }),
  ];
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const shown = entries.filter((entry) => words.every((word) => `${entry.label} ${entry.context} ${entry.key}`.toLowerCase().includes(word))).slice(0, 50);
  const index = Math.min(active, Math.max(0, shown.length - 1));
  const loading = projects.isLoading || lists.some((list) => list.isLoading);

  useEffect(() => {
    document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' });
  }, [id, index]);

  const go = (entry: Entry | undefined) => {
    if (!entry) return;
    onDone();
    void navigate(entry.to);
  };

  return (
    <>
      <div className="flex items-center gap-3 border-b pl-4 pr-12">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-activedescendant={shown.length > 0 ? `${id}-${index}` : undefined}
          aria-label="Go to"
          placeholder="Go to a project or database"
          className="h-14 w-full bg-transparent text-[15px] outline-hidden placeholder:text-muted-foreground focus-visible:outline-hidden"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') setActive(Math.min(index + 1, shown.length - 1));
            else if (event.key === 'ArrowUp') setActive(Math.max(index - 1, 0));
            else if (event.key === 'Enter') go(shown[index]);
            else return;
            event.preventDefault();
          }}
        />
      </div>
      <ul id={`${id}-list`} role="listbox" aria-label="Projects and databases" className="max-h-[50dvh] overflow-y-auto p-2">
        {shown.map((entry, position) => (
          <li
            key={entry.key}
            id={`${id}-${position}`}
            role="option"
            aria-selected={position === index}
            className={cn('flex items-center gap-3 rounded-md px-3 py-2 text-sm', position === index && 'bg-accent')}
            onMouseMove={() => position !== index && setActive(position)}
            onClick={() => go(entry)}
          >
            <entry.icon className={cn('size-4 shrink-0', entry.tone)} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">{entry.label}</span>
            <span className="max-w-[50%] truncate text-[13px] text-muted-foreground">{entry.context}</span>
          </li>
        ))}
      </ul>
      {shown.length === 0 ? (
        <p role="status" className="px-5 pb-6 pt-3 text-sm text-muted-foreground">
          {loading ? 'Reading your projects.' : query ? `Nothing you can open matches “${query}”.` : 'No projects yet.'}
        </p>
      ) : null}
      {all.length > searched.length ? (
        <p className="border-t px-5 py-2.5 text-xs text-muted-foreground">Every project is listed, with the databases of {searched.length} of them. Open another project to find its databases here.</p>
      ) : null}
    </>
  );
}
