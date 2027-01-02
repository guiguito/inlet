import { useSearchParams } from 'react-router';
import { SETTLED } from '@/components/unsaved';
import { ExperimentEditorFor } from './editor';
import { ExperimentPage } from './experiment';
import { ExperimentList } from './list';

export type Role = 'admin' | 'creator' | 'viewer';

/**
 * Insights → Experiments (Experiments PRD 8.1): the list, one experiment, or its editor. The address says which (`experiment`: an ID,
 * which Slack links to, or `new`, with the split that "Measure this split" was pressed on).
 */
export function ExperimentsPanel({ databaseId, projectId, role, unreachable }: { databaseId: string; projectId: string; role: Role | undefined; unreachable: string }) {
  const [params, setParams] = useSearchParams();
  const open = params.get('experiment');
  /** `settled`: after a save, nothing is lost by the move. */
  const go = (experiment: string | null, extra: Record<string, string> = {}, settled = false) =>
    setParams({ tab: 'insights', panel: 'experiments', ...(experiment ? { experiment } : {}), ...extra }, settled ? { state: SETTLED } : {});
  const canEdit = role === 'creator' || role === 'admin';
  const shared = { databaseId, projectId, canEdit, unreachable, go };
  if (!open) return <ExperimentList {...shared} />;
  if (open === 'new' || (params.get('edit') && canEdit)) {
    return <ExperimentEditorFor key={open} {...shared} experimentId={open === 'new' ? null : open} preset={{ config: params.get('config'), condition: params.get('condition') }} />;
  }
  return <ExperimentPage key={open} {...shared} experimentId={open} />;
}

export type PanelProps = {
  databaseId: string;
  projectId: string;
  canEdit: boolean;
  unreachable: string;
  go: (experiment: string | null, extra?: Record<string, string>, settled?: boolean) => void;
};
