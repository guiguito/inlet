import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CONFIG_EXPERIMENT_KEY_PATTERN, EXPERIMENT_LIMITS, metricKey, type ExperimentDetail, type ExperimentMetric, type ExperimentResults } from '@inlet/shared';
import { experimentsApi, unitWord, type Drafted, type Given } from '@/lib/experiments';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { PlanCautions, PlanError, usePlan } from './plan';
import { Said, Verdicts } from './said';
import { refusal } from './words';

/** What an act changed is read again: the experiment, the lists, its results and its history. */
export function useExperimentRefresh(databaseId: string, id: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all(['experiment', 'experiments', 'experiment-results', 'experiment-activity'].map((name) => queryClient.invalidateQueries({ queryKey: name === 'experiments' ? [name, databaseId] : [name, databaseId, id] })));
}

function Shell({ title, description, onClose, children, footer }: { title: string; description: string; onClose: () => void; children: ReactNode; footer: ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const Cancel = ({ onClose, label = 'Cancel' }: { onClose: () => void; label?: string }) => (
  <Button variant="outline" onClick={onClose}>
    {label}
  </Button>
);

/** The wish and the smallest difference aside, whether two primary metrics measure the same. */
const measures = (metric: ExperimentMetric) => metricKey(metric);

/** EX-002, EX-003: what is fixed from now on, and what is better done first. `results`: of the latest run. `onReshuffle`: for who may change the split. */
export function StartDialog({ databaseId, experiment, given, results, onClose, onReshuffle }: { databaseId: string; experiment: ExperimentDetail; given: Given | undefined; results: ExperimentResults | undefined; onClose: () => void; onReshuffle?: (() => void) | undefined }) {
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  const { definition } = experiment;
  const plan = usePlan(databaseId, definition, given);
  const seen = results?.metrics.find((metric) => metric.role === 'primary')?.metric as ExperimentMetric | undefined;
  const changed = seen !== undefined && measures(seen) !== measures(definition.primary);
  const known = (plan.data?.knownBefore ?? 0) > 0.1;
  const split = definition.source.kind === 'split';
  const start = useMutation({
    mutationFn: () => experimentsApi.start(databaseId, experiment.id, experiment.revision, given),
    onSuccess: async () => {
      await refresh();
      toast.success('Experiment started.');
      onClose();
    },
  });
  return (
    <Shell
      title={experiment.run ? `Start a new run of ${experiment.name}?` : `Start ${experiment.name}?`}
      description="Once it runs, the source, the control, the unit, the activation event, the window, the filters, the primary metric and its smallest difference, the guardrails and the longest duration are fixed: a rule chosen after seeing the data finds what it looks for."
      onClose={onClose}
      footer={
        <>
          <Cancel onClose={onClose} />
          <Button disabled={start.isPending} onClick={() => start.mutate()}>
            {start.isPending ? 'Starting…' : 'Start'}
          </Button>
        </>
      }
    >
      {plan.error ? (
        <PlanError plan={plan} />
      ) : plan.data ? (
        <>
          <p className="text-sm" data-testid="start-plan">
            <Said>{plan.data.sentence}</Said>
          </p>
          <PlanCautions cautions={plan.data.cautions} />
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Working out how long it will take.
        </p>
      )}
      {changed || (known && split) ? (
        <div className={cn('space-y-2 text-sm', changed && 'rounded-md border border-warning/50 bg-warning/8 px-3 py-2')} data-testid="reshuffle-advice">
          {changed ? <p>The primary metric is not the one of the last run, which you have seen. The same people would show the same chance again: draw everybody anew under a new experiment key first.</p> : null}
          {split && onReshuffle ? (
            <Button variant="outline" size="sm" onClick={onReshuffle}>
              Reshuffle with a new key
            </Button>
          ) : (
            <p>{split ? 'Somebody who may change the config database of the split can reshuffle it.' : 'The application assigns the variants: give it another key there, and in this experiment.'}</p>
          )}
        </div>
      ) : null}
      <Problem>{start.error ? refusal(start.error) : null}</Problem>
    </Shell>
  );
}

function Draft({ drafted, children }: { drafted: Drafted; children: ReactNode }) {
  return (
    <div className="space-y-2 text-sm" data-testid="drafted">
      <p>{children}</p>
      <Link className="font-medium underline underline-offset-4" to={`/config-databases/${drafted.configDatabaseId}?view=conditions`}>
        Review the draft and publish it
      </Link>
    </div>
  );
}

/** EX-012, EX-014: a new salt under a new key, written in the config draft. */
export function ReshuffleDialog({ databaseId, experiment, onClose }: { databaseId: string; experiment: ExperimentDetail; onClose: () => void }) {
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  const [key, setKey] = useState(`${(experiment.key ?? 'experiment').slice(0, 38)}_2`);
  const redraw = useMutation({ mutationFn: () => experimentsApi.redraw(databaseId, experiment.id, key), onSuccess: refresh });
  return (
    <Shell
      title="Draw everybody anew"
      description="The split gets a new salt and a new experiment key in the config draft, so that everybody is drawn again and every device waits alike for its answer. Nothing is published."
      onClose={onClose}
      footer={
        redraw.data ? (
          <Cancel onClose={onClose} label="Close" />
        ) : (
          <>
            <Cancel onClose={onClose} />
            <Button disabled={!CONFIG_EXPERIMENT_KEY_PATTERN.test(key) || redraw.isPending} onClick={() => redraw.mutate()}>
              Write it in the draft
            </Button>
          </>
        )
      }
    >
      {redraw.data ? (
        <Draft drafted={redraw.data}>
          The draft now has the key <code className="font-mono">{key}</code> and a new salt. Publish it, then start.
        </Draft>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="new-key">New experiment key</Label>
          <Input id="new-key" className="font-mono" value={key} onChange={(event) => setKey(event.target.value)} />
        </div>
      )}
      <Problem>{redraw.error ? refusal(redraw.error) : null}</Problem>
    </Shell>
  );
}

/**
 * EX-060: ship a variant, keep control, or no conclusion, with why. `results`: of the latest run, whose variants these are, whatever is
 * published now. Kept as they were when the dialog opened: what is read again behind it may be of a run that somebody has just started.
 */
export function DecideDialog({ databaseId, experiment, results: latest, onClose }: { databaseId: string; experiment: ExperimentDetail; results: ExperimentResults; onClose: () => void }) {
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  const [results] = useState(latest);
  const others = results.variants.map(({ key }) => key).filter((key) => key !== results.control);
  const [choice, setChoice] = useState('');
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: () =>
      experimentsApi.decide(databaseId, experiment.id, {
        run: results.run.number,
        ...(choice.startsWith('ship:') ? { decision: 'ship' as const, variant: choice.slice(5) } : { decision: choice as 'control' | 'none' }),
        reason: reason.trim(),
      }),
    onSuccess: async () => {
      await refresh();
      toast.success('Decision kept.');
      onClose();
    },
    // Of another run by now: the page behind shows it.
    onError: refresh,
  });
  return (
    <Shell
      title="Decide"
      description={`${experiment.runs.length > 1 ? `Run ${results.run.number}, the latest. ` : ''}The verdict, the figures and the ranges of this moment are kept with the decision.${experiment.state === 'running' ? ' The run ends first.' : ''}`}
      onClose={onClose}
      footer={
        <>
          <Cancel onClose={onClose} />
          <Button disabled={!choice || decide.isPending} onClick={() => decide.mutate()}>
            Keep this decision
          </Button>
        </>
      }
    >
      <Verdicts of={results.verdicts} className="text-sm" />
      <RadioGroup value={choice} onValueChange={setChoice} aria-label="Decision">
        {[...others.map((variant) => [`ship:${variant}`, `Ship ${variant}`]), ['control', `Keep ${results.control}`], ['none', 'No conclusion']].map(([value, label]) => (
          <label key={value} className="flex min-w-0 items-center gap-3 break-all text-sm">
            <RadioGroupItem value={value!} />
            {label}
          </label>
        ))}
      </RadioGroup>
      <div className="space-y-1.5">
        <Label htmlFor="decision-reason">Why, in a line</Label>
        <Textarea id="decision-reason" rows={2} maxLength={EXPERIMENT_LIMITS.reasonMaxLength} value={reason} onChange={(event) => setReason(event.target.value)} />
      </div>
      <Problem>{decide.error ? refusal(decide.error) : null}</Problem>
    </Shell>
  );
}

/** EX-061: what was decided, at 100% in the draft. EX-041: who is still followed is left out by its publication. */
export function ShipDialog({ databaseId, experiment, results, variant, onClose }: { databaseId: string; experiment: ExperimentDetail; results: ExperimentResults; variant: string; onClose: () => void }) {
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  const waiting = results.variants.reduce((sum, one) => sum + one.waiting, 0);
  const ship = useMutation({ mutationFn: () => experimentsApi.ship(databaseId, experiment.id), onSuccess: refresh });
  return (
    <Shell
      title={`Put ${variant} at 100% in the draft`}
      description="The population of the split stays, so that what was tested on one platform ships on that platform. Nothing is published."
      onClose={onClose}
      footer={
        ship.data ? (
          <Cancel onClose={onClose} label="Close" />
        ) : (
          <>
            <Cancel onClose={onClose} />
            <Button disabled={ship.isPending} onClick={() => ship.mutate()}>
              Write it in the draft
            </Button>
          </>
        )
      }
    >
      {waiting > 0 ? (
        <p className="text-sm" data-testid="ship-waiting">
          {waiting.toLocaleString('en-US')} {unitWord(results.definition.unit)} are still being followed. Publishing before their window closes leaves them out of the result.
        </p>
      ) : null}
      {ship.data ? <Draft drafted={ship.data}>A draft waits with {variant} at 100%.</Draft> : null}
      <p className="text-[13px] text-muted-foreground">Later, the split can be removed by giving the winning value as the parameter’s default.</p>
      <Problem>{ship.error ? refusal(ship.error) : null}</Problem>
    </Shell>
  );
}
