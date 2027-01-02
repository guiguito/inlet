import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { FlaskConicalIcon } from 'lucide-react';
import { api } from '@/lib/api';
import { experimentPath, experimentsApi } from '@/lib/experiments';
import { Said } from '@/components/experiments/said';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

/** Experiments 8.1: a split shows what its experiment says, with a link to it, or "Measure this split". */
export function SplitExperiment({ databaseId, condition, canEdit }: { databaseId: string; condition: string; canEdit: boolean }) {
  const experiments = useQuery({ queryKey: ['config-experiments', databaseId], queryFn: () => experimentsApi.ofConfig(databaseId) });
  const database = useQuery({ queryKey: ['config-database', databaseId], queryFn: () => api.getConfigDatabase(databaseId) });
  const projectId = database.data?.projectId;
  const analytics = useQuery({ queryKey: ['analytics-databases', projectId], queryFn: () => api.listAnalyticsDatabases(projectId!), enabled: Boolean(projectId) && canEdit });
  // Who runs first, then the newest: the first of this split is the one to show.
  const found = experiments.data?.experiments.find(({ definition: { source } }) => source.kind === 'split' && source.condition === condition);

  if (found) {
    return (
      <div className="space-y-0.5 text-[13px]" data-testid="split-experiment">
        <p>
          <FlaskConicalIcon className="mr-1.5 inline size-3.5" aria-hidden="true" />
          <Link className="font-medium underline underline-offset-4" to={experimentPath(found.analyticsDatabaseId, found.id)}>
            {found.name}
          </Link>
          {found.verdicts.length === 0 ? <span className="text-muted-foreground"> · not started</span> : null}
        </p>
        {found.verdicts.map((verdict) => (
          <p key={verdict.variant}>
            <Said>{verdict.sentence}</Said>
          </p>
        ))}
      </div>
    );
  }
  const databases = analytics.data ?? [];
  if (!canEdit || databases.length === 0 || !experiments.data) return null;
  const to = (id: string) => experimentPath(id, 'new', { config: databaseId, condition });
  if (databases.length === 1) {
    return (
      <Button variant="outline" size="sm" asChild>
        <Link to={to(databases[0]!.id)}>
          <FlaskConicalIcon />
          Measure this split
        </Link>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          <FlaskConicalIcon />
          Measure this split
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {databases.map((one) => (
          <DropdownMenuItem key={one.id} asChild>
            <Link to={to(one.id)}>In {one.name}</Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
