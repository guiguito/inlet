import { useState } from 'react';
import { Link } from 'react-router';
import { CheckIcon, ChevronsUpDownIcon, FolderIcon, LayoutGridIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SupportWaiting } from '@/components/support/waiting';
import { MODULES, useProjectDatabases } from '@/lib/modules';

/**
 * FR-188, FD-003: the header's project and database context, as a switcher rather than a
 * breadcrumb. A breadcrumb only walks back up; this shows where you are and moves sideways,
 * to a database of any type, in one click, including where the sidebar is hidden.
 */
export function DatabaseSwitcher({
  projectId,
  projectName,
  databaseId,
  databaseName,
}: {
  projectId: string;
  projectName: string;
  databaseId: string;
  databaseName: string;
}) {
  const [open, setOpen] = useState(false);
  const { groups, isLoading } = useProjectDatabases(projectId, open);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="-ml-2 h-8 max-w-full min-w-0 shrink gap-2 px-2 font-normal" data-testid="database-switcher">
          <span className="hidden truncate text-muted-foreground sm:inline">{projectName}</span>
          <span aria-hidden="true" className="hidden text-muted-foreground/60 sm:inline">
            /
          </span>
          <span className="truncate font-medium">{databaseName}</span>
          <ChevronsUpDownIcon className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="min-w-64">
        <DropdownMenuLabel className="truncate">{projectName}</DropdownMenuLabel>
        {groups.map(({ module, databases }) => {
          const { icon: Icon, label, text } = MODULES[module];
          return (
            <div key={module}>
              {groups.length > 1 ? <DropdownMenuLabel className="pt-2 font-normal">{label}</DropdownMenuLabel> : null}
              {databases.map((sibling) => (
                <DropdownMenuItem key={sibling.id} asChild>
                  <Link to={MODULES[module].href(sibling.id)}>
                    <Icon className={text} />
                    <span className="min-w-0 flex-1 truncate">{sibling.name}</span>
                    {module === 'support' ? <SupportWaiting databaseId={sibling.id} inWords /> : null}
                    {sibling.id === databaseId ? <CheckIcon className="text-muted-foreground" /> : null}
                  </Link>
                </DropdownMenuItem>
              ))}
            </div>
          );
        })}
        {isLoading ? <DropdownMenuItem disabled>Loading</DropdownMenuItem> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to={`/projects/${projectId}`}>
            <FolderIcon className="text-muted-foreground" />
            All of this project
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/">
            <LayoutGridIcon className="text-muted-foreground" />
            Every project
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
