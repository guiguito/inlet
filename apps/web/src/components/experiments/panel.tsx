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
export function ExperimentsPanel({ databaseId, projectId, userId, role }: { databaseId: string; projectId: string; userId: string; role: Role | undefined }) {
  const [params, setParams] = useSearchParams();
  const open = params.get('experiment');
  /** `settled`: after a save, nothing is lost by the move. */
  const go = (experiment: string | null, extra: Record<string, string> = {}, settled = false) =>
    setParams({ tab: 'insights', panel: 'experiments', ...(experiment ? { experiment } : {}), ...extra }, settled ? { state: SETTLED } : {});
  const canEdit = role === 'creator' || role === 'admin';
  const shared = { databaseId, projectId, userId, canEdit, go };
  if (!open) return <ExperimentList {...shared} />;
  if (open === 'new' || (params.get('edit') && canEdit)) {
    return <ExperimentEditorFor key={open} {...shared} experimentId={open === 'new' ? null : open} preset={{ config: params.get('config'), condition: params.get('condition') }} />;
  }
  return <ExperimentPage key={open} {...shared} experimentId={open} />;
}

export type PanelProps = {
  databaseId: string;
  projectId: string;
  userId: string;
  canEdit: boolean;
  go: (experiment: string | null, extra?: Record<string, string>, settled?: boolean) => void;
};
