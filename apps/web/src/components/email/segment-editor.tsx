import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { CopyIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { CUSTOM_EVENT_NAME_PATTERN, readSegment, SEGMENT_LIMITS, type AttributeType, type SegmentProblem } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { emailApi, type Segment } from '@/lib/email';
import { languageName, pluralize, toLocalInput } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { ContactLink, errorText, Failed, Field, focusNext, fullName, peopleKey, SuppressionBadge, useAct, useEventNames, useLists, usePeople, usePlace, useRefresh, useTags, ViewHeader } from './parts';
import { SendingNames } from './held';
import { sendingsText, useSendingNames } from './sending-parts';
import { definitionOf, FIELD_GROUPS, FIELDS, formOfDefinition, inPageWords, isDays, isPresence, isTimed, isTracked, lines, newGroup, newRule, operatorsOf, operatorWords, withOperator, withType, type FieldName, type GroupForm, type Operator, type RuleForm, type SegmentForm } from './segment-form';

export function SegmentPage({ segmentId }: { segmentId: string | null }) {
  const { database, canEdit } = usePeople();
  const segment = useQuery({ queryKey: peopleKey(database.id, 'segment', segmentId), queryFn: () => emailApi.segment(database.id, segmentId!), enabled: segmentId !== null });
  if (segment.isLoading) return <Skeleton className="h-96" />;
  if (segmentId !== null && !segment.data) {
    const gone = segment.error instanceof ApiError && segment.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Segments" title={gone ? 'No such segment' : 'This segment could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={segment.error} retry={segment.refetch} />}
      </div>
    );
  }
  if (segmentId === null && !canEdit) return <EmptyState title="A Creator or Admin writes segments" />;
  return <SegmentEditor opened={segment.data ?? null} />;
}

/** A value, once it has rested. */
function useSettled<T>(value: T, milliseconds: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), milliseconds);
    return () => window.clearTimeout(timer);
  }, [value, milliseconds]);
  return settled;
}

/** Those of a list whose place is this one, or within it. */
const at = (problems: SegmentProblem[], path: string) => problems.filter((problem) => problem.path === path || problem.path.startsWith(`${path}.`));

/** EM-060 to EM-068: the rules on one side, who they select on the other, counted as they change. */
function SegmentEditor({ opened }: { opened: Segment | null }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  // As it was read or last saved here. What a colleague saves meanwhile is found when this one is saved.
  const [saved, setSaved] = useState(opened);
  const [theirs, setTheirs] = useState<Segment | null>(null);
  const [users, setUsers] = useState(opened?.usedBy ?? []);
  const [name, setName] = useState(saved?.name ?? '');
  const [description, setDescription] = useState(saved?.description ?? '');
  const [form, setForm] = useState<SegmentForm>(() => (saved ? formOfDefinition(saved.definition) : { match: 'all', groups: [newGroup()] }));
  const [first] = useState(() => JSON.stringify(definitionOf(form)));
  const [refused, setRefused] = useState<{ definition: string; problems: SegmentProblem[] } | null>(null);
  const [pressed, setPressed] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // As JSON, so that it is the same as long as it says the same.
  const definition = useMemo(() => JSON.stringify(definitionOf(form)), [form]);
  const read = useMemo(() => readSegment(JSON.parse(definition)), [definition]);
  const settled = useSettled(definition, 400);
  const preview = useQuery({
    queryKey: peopleKey(database.id, 'segment-preview', settled),
    queryFn: ({ signal }) => emailApi.previewSegment(database.id, JSON.parse(settled), signal),
    enabled: read.ok && settled === definition,
    placeholderData: keepPreviousData,
  });
  const invalid = preview.error instanceof ApiError && preview.error.code === 'segment_invalid' ? preview.error : null;
  const asProblems = (error: ApiError): SegmentProblem[] => error.details.map(({ path = '', message }) => ({ path, message }));
  // A rule nobody has filled in yet is not a mistake, until it is saved.
  const local = read.ok ? [] : read.problems.filter(({ path }) => {
    const place = /^groups\.(\d+)\.rules\.(\d+)/.exec(path);
    return pressed || !place || form.groups[Number(place[1])]?.rules[Number(place[2])]?.touched;
  });
  const problems = [...local, ...(read.ok && settled === definition && invalid ? asProblems(invalid) : []), ...(read.ok && refused?.definition === definition && !invalid ? refused.problems : [])];

  const newRules = definition !== (saved ? JSON.stringify(definitionOf(formOfDefinition(saved.definition))) : first);
  const unsaved = canEdit && (newRules || name.trim() !== (saved?.name ?? '') || description.trim() !== (saved?.description ?? ''));
  /** As it was understood: a language or an address comes back in its canonical form. */
  const show = (segment: Segment) => {
    setSaved(segment);
    setTheirs(null);
    setUsers(segment.usedBy);
    setName(segment.name);
    setDescription(segment.description);
    setForm(formOfDefinition(segment.definition));
  };
  const save = useAct({
    mutationFn: async () => {
      const body = { name: name.trim(), description: description.trim(), definition: JSON.parse(definition) as unknown };
      if (!saved) return emailApi.createSegment(database.id, body);
      if (newRules) {
        const now = await emailApi.segment(database.id, saved.id);
        // EM-068: who the scheduled ones are for changes with it, so they are named before, also those scheduled since this page was read.
        const unsaid = now.usedBy.some(({ id }) => !users.some((one) => one.id === id));
        setUsers(now.usedBy);
        if (!theirs && JSON.stringify(now.definition) !== JSON.stringify(saved.definition)) {
          setTheirs(now);
          return null;
        }
        if (unsaid) return null;
      }
      return emailApi.changeSegment(database.id, saved.id, { ...(body.name === saved.name ? {} : { name: body.name }), ...(body.description === saved.description ? {} : { description: body.description }), ...(newRules ? { definition: body.definition } : {}) });
    },
    onSuccess: async (segment) => {
      if (!segment) return;
      toast.success(saved ? 'Segment saved.' : 'Segment created.');
      show(segment);
      if (!saved) go({ open: segment.id }, { replace: true, settled: true });
      await refresh();
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'segment_invalid') setRefused({ definition, problems: asProblems(error) });
    },
  });
  const duplicate = useAct({
    mutationFn: () => emailApi.duplicateSegment(database.id, saved!.id),
    onSuccess: async (copy) => {
      toast.success('Copied. This is the copy.');
      go({ open: copy.id });
      await refresh();
    },
  });
  const remove = useAct({
    mutationFn: () => emailApi.deleteSegment(database.id, saved!.id),
    onSuccess: () => {
      toast.success('Segment deleted.');
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    },
  });

  return (
    <div className="space-y-5" data-testid="segment-editor">
      <ViewHeader
        back="Segments"
        title={saved?.name ?? 'New segment'}
        meta={canEdit ? undefined : 'You can try other rules here; a Creator or Admin saves them.'}
        actions={
          saved && canEdit ? (
            <>
              <Button variant="outline" size="sm" disabled={duplicate.isPending || unsaved} title={unsaved ? 'Save your changes first: the copy is made of what is saved.' : undefined} onClick={() => duplicate.mutate()}>
                <CopyIcon />
                Duplicate
              </Button>
              <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
                <TrashIcon />
                Delete
              </Button>
            </>
          ) : undefined
        }
      />
      <Problem>{duplicate.error ? errorText(duplicate.error) : null}</Problem>
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <form
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            setPressed(true);
            if (canEdit && read.ok && name.trim() !== '') save.mutate();
          }}
        >
          {canEdit ? (
            <Card>
              <CardContent className="grid grid-cols-1 gap-4 pt-5 sm:grid-cols-2">
                <Field label="Name">{(id) => <Input id={id} maxLength={200} aria-invalid={pressed && name.trim() === ''} value={name} onChange={(event) => setName(event.target.value)} />}</Field>
                <Field label="Description (optional)">{(id) => <Input id={id} maxLength={2000} value={description} onChange={(event) => setDescription(event.target.value)} />}</Field>
              </CardContent>
            </Card>
          ) : null}
          <SegmentRules form={form} onChange={setForm} problems={problems} judged={read.ok && !invalid && preview.data?.tracking ? preview.data.tracking.rules : []} />
          {canEdit ? (
            <div className="space-y-2 border-t pt-4">
              <Problem>
                {save.error && !(save.error instanceof ApiError && save.error.code === 'segment_invalid')
                  ? errorText(save.error)
                  : pressed && name.trim() === ''
                    ? 'Name the segment.'
                    : pressed && problems.length > 0
                      ? 'A rule above needs correcting before this can be saved.'
                      : null}
              </Problem>
              {theirs ? (
                <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
                  <span className="min-w-0 flex-1 basis-64">Somebody changed the rules of this segment since you opened it. Nothing is saved yet: put yours in their place, or read theirs, and yours are lost.</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => show(theirs)}>
                    Read theirs
                  </Button>
                </div>
              ) : null}
              {newRules && users.length > 0 ? (
                <div role="alert" className="space-y-1 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]" data-testid="segment-users">
                  <p>
                    {sendingsText(users.length)} that {users.length === 1 ? 'waits for its time uses' : 'wait for their time use'} this segment. Saving these rules changes who receives {users.length === 1 ? 'it' : 'them'}. Up to ten more people than were confirmed, or a tenth more if that is a larger number, are written to without asking. Beyond that, it is held until somebody confirms.
                  </p>
                  <SendingNames sendings={users} />
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" disabled={save.isPending || (saved !== null && !unsaved)}>
                  {!saved ? 'Create the segment' : theirs ? 'Replace their rules' : 'Save the segment'}
                </Button>
                {/* Beside the rules only where the page is wide. */}
                {read.ok && !invalid && preview.data ? <span className="numeric text-sm font-medium xl:hidden">{pluralize(preview.data.total, 'contact')} in it now</span> : null}
                {saved && unsaved ? <span className="text-[13px] text-muted-foreground">Not saved yet</span> : null}
              </div>
            </div>
          ) : null}
        </form>
        <PreviewCard query={preview} ready={read.ok && settled === definition} complete={read.ok} invalid={invalid !== null} />
      </div>
      <AskBeforeLeaving when={unsaved} lost={saved ? `What you changed in ${saved.name} is lost.` : 'The segment is not created yet, and what you wrote is lost.'} />
      {saved ? (
        <ConfirmDialog
          open={deleting}
          onOpenChange={(open) => (remove.reset(), setDeleting(open))}
          title={`Delete ${saved.name}?`}
          confirmLabel="Delete the segment"
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={<p>The rules go; no contact changes. A segment that a scheduled sending uses cannot be deleted.</p>}
        >
          <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/** The rules themselves, of a saved segment or of one sending (EM-601). */
export function SegmentRules({ form, onChange, problems, judged = [] }: { form: SegmentForm; onChange: (form: SegmentForm) => void; problems: SegmentProblem[]; judged?: { path: string; contacts: number }[] }) {
  const addGroup = useRef<HTMLButtonElement>(null);
  return (
    <>
      {form.groups.length > 1 ? <Match value={form.match} onChange={(match) => onChange({ ...form, match })} what="groups" /> : null}
      {form.groups.map((group, g) => (
        <GroupCard
          key={group.id}
          group={group}
          place={g}
          alone={form.groups.length === 1}
          problems={problems}
          judged={judged}
          onChange={(change) => onChange({ ...form, groups: form.groups.map((one) => (one.id === group.id ? change(one) : one)) })}
          onRemove={() => (onChange({ ...form, groups: form.groups.filter((one) => one.id !== group.id) }), focusNext(addGroup))}
        />
      ))}
      <div className="flex flex-wrap gap-2">
        {form.groups.length < SEGMENT_LIMITS.groups ? (
          <Button ref={addGroup} type="button" variant="outline" size="sm" onClick={() => onChange({ ...form, groups: [...form.groups, { ...newGroup(), rules: [addedRule()] }] })}>
            <PlusIcon />
            Add a group of rules
          </Button>
        ) : null}
      </div>
    </>
  );
}

function Match({ value, onChange, what }: { value: 'all' | 'any'; onChange: (value: 'all' | 'any') => void; what: 'rules' | 'groups' }) {
  return (
    <label className="flex flex-wrap items-center gap-2 text-sm">
      Contacts for whom
      <select className="select-native h-8 text-[13px]" aria-label={`How the ${what} combine`} value={value} onChange={(event) => onChange(event.target.value as 'all' | 'any')}>
        <option value="all">every one</option>
        <option value="any">at least one</option>
      </select>
      of these {what} is true
    </label>
  );
}

function GroupCard({
  group,
  place,
  alone,
  problems,
  judged,
  onChange,
  onRemove,
}: {
  group: GroupForm;
  place: number;
  alone: boolean;
  problems: SegmentProblem[];
  judged: { path: string; contacts: number }[];
  onChange: (change: (group: GroupForm) => GroupForm) => void;
  onRemove: () => void;
}) {
  const path = `groups.${place}`;
  const addRule = useRef<HTMLButtonElement>(null);
  const own = problems.filter((problem) => at([problem], path).length > 0 && !problem.path.startsWith(`${path}.rules.`));
  return (
    <Card data-testid="segment-group">
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
          <CardTitle className={alone ? 'sr-only' : undefined}>Group {place + 1}</CardTitle>
          <Match value={group.match} onChange={(match) => onChange((one) => ({ ...one, match }))} what="rules" />
        </div>
        {alone ? null : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove group ${place + 1}`} onClick={onRemove}>
            <TrashIcon />
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {group.rules.map((rule, r) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            label={alone ? `rule ${r + 1}` : `rule ${r + 1} of group ${place + 1}`}
            problems={at(problems, `${path}.rules.${r}`)}
            judged={judged.find((one) => one.path === `${path}.rules.${r}`)?.contacts}
            onChange={(next) => onChange((one) => ({ ...one, rules: one.rules.map((other) => (other.id === rule.id ? next : other)) }))}
            {...(group.rules.length > 1 ? { onRemove: () => (onChange((one) => ({ ...one, rules: one.rules.filter((other) => other.id !== rule.id) })), focusNext(addRule)) } : {})}
          />
        ))}
        {own.map((problem) => (
          <Problem key={problem.message}>{problem.message}</Problem>
        ))}
        {group.rules.length < SEGMENT_LIMITS.rules ? (
          <Button ref={addRule} type="button" variant="outline" size="sm" onClick={() => onChange((one) => ({ ...one, rules: [...one.rules, addedRule()] }))}>
            <PlusIcon />
            Add a rule
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

const addedRule = (): RuleForm => ({ ...newRule(), added: true });

const TYPE_WORDS: Record<AttributeType, string> = { string: 'as a text', number: 'as a number', boolean: 'as yes or no', instant: 'as a date' };

function RuleRow({ rule, label, problems, judged, onChange, onRemove }: { rule: RuleForm; label: string; problems: SegmentProblem[]; judged: number | undefined; onChange: (rule: RuleForm) => void; onRemove?: () => void }) {
  const { database } = usePeople();
  const lists = useLists();
  const attributes = useQuery({ queryKey: peopleKey(database.id, 'attributes'), queryFn: () => emailApi.attributes(database.id) });
  const words = [...new Set(problems.map((problem) => inPageWords(problem.message)))];
  const remove = onRemove ? (
    <Button type="button" variant="ghost" size="icon-sm" className="ml-auto mt-0.5" aria-label={`Remove ${label}`} onClick={onRemove}>
      <TrashIcon />
    </Button>
  ) : null;
  if (rule.fixed) {
    return (
      <div role="group" aria-label={label} className="space-y-2 rounded-md border p-3" data-testid="segment-rule">
        <div className="flex items-start gap-2">
          <p className="text-[13px] text-muted-foreground">Written through the API in a way this page cannot edit. It is kept as it is.</p>
          {remove}
        </div>
        <pre className="overflow-x-auto font-mono text-xs">{JSON.stringify(rule.fixed)}</pre>
        {words.map((message) => (
          <Problem key={message}>{message}</Problem>
        ))}
      </div>
    );
  }
  const field = FIELDS[rule.field];
  const observed = (attributes.data?.find(({ key }) => key === rule.key)?.types ?? []) as AttributeType[];
  const types = [...new Set([...observed, rule.type])];
  const needsList = rule.field === 'list' || rule.field === 'subscribedAt';
  const select = 'select-native w-full';
  const listOptions = (
    <>
      {rule.list && !lists.data?.some((list) => list.id === rule.list) ? <option value={rule.list}>{lists.data ? 'A list since deleted' : 'Loading'}</option> : null}
      {(lists.data ?? []).map((list) => (
        <option key={list.id} value={list.id}>
          {list.name}
        </option>
      ))}
    </>
  );
  return (
    <div role="group" aria-label={label} className="space-y-2 rounded-md border p-3" data-testid="segment-rule">
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
        <div className="w-full sm:w-56">
          <select
            className={select}
            aria-label="Field"
            autoFocus={rule.added === true}
            value={rule.field}
            onChange={(event) => onChange({ ...newRule(event.target.value as FieldName), id: rule.id })}
          >
            {FIELD_GROUPS.map((group) => (
              <optgroup key={group} label={group}>
                {(Object.keys(FIELDS) as FieldName[]).filter((name) => FIELDS[name].group === group).map((name) => (
                  <option key={name} value={name}>
                    {FIELDS[name].label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        {rule.field === 'attribute' ? (
          <div className="min-w-32 flex-1 sm:max-w-48">
            <select
              className={cn(select, 'font-mono text-[13px]')}
              aria-label="Attribute"
              value={rule.key}
              onChange={(event) => {
                const known = attributes.data?.find(({ key }) => key === event.target.value)?.types as AttributeType[] | undefined;
                // A number compares with a number only: the rule starts from what contacts hold.
                onChange({ ...withType({ ...rule, key: event.target.value }, known?.includes(rule.type) ? rule.type : (known?.[0] ?? 'string')), touched: rule.touched });
              }}
            >
              <option value="">{attributes.data?.length === 0 ? 'No contact has any yet' : 'Choose one'}</option>
              {rule.key && !attributes.data?.some(({ key }) => key === rule.key) ? <option value={rule.key}>{rule.key}</option> : null}
              {(attributes.data ?? []).map(({ key }) => (
                <option key={key} value={key}>
                  {key}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {rule.field === 'attribute' && types.length > 1 ? (
          <div className="w-36">
            <select className={select} aria-label="Compare" value={rule.type} onChange={(event) => onChange(withType(rule, event.target.value as AttributeType))}>
              {types.map((type) => (
                <option key={type} value={type}>
                  {TYPE_WORDS[type]}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {needsList ? (
          <div className="min-w-32 flex-1 sm:max-w-56">
            <select className={select} aria-label="Which list" value={rule.list} onChange={(event) => onChange({ ...rule, list: event.target.value })}>
              <option value="">Choose a list</option>
              {listOptions}
            </select>
          </div>
        ) : null}
        <div className="min-w-32 flex-1 sm:max-w-52">
          <select className={select} aria-label="Condition" value={rule.operator} onChange={(event) => onChange({ ...withOperator(rule, event.target.value as Operator), touched: rule.touched })}>
            {operatorsOf(rule).map((operator) => (
              <option key={operator} value={operator}>
                {operatorWords({ field: rule.field, operator })}
              </option>
            ))}
          </select>
        </div>
        {rule.field === 'event' ? <EventName rule={rule} onChange={(key) => onChange({ ...rule, key, touched: true })} /> : null}
        <RuleValue rule={rule} onChange={(patch) => onChange({ ...rule, ...patch, touched: true })} />
        {rule.field === 'engagement' ? <OfWhich rule={rule} listOptions={listOptions} onChange={(patch) => onChange({ ...rule, ...patch, touched: true })} /> : null}
        </div>
        {remove}
      </div>
      {rule.field === 'language' && rule.text && !words.length ? <p className="text-[13px] text-muted-foreground">{lines(rule.text).map((code) => languageName(code) ?? code).join(', ')}. “is fr” leaves out fr-CA; “starts with fr” takes both.</p> : null}
      {rule.field === 'engagement' && isTracked(rule.operator) ? (
        <p className="text-[13px] text-muted-foreground" data-testid="judged">
          {judged === undefined ? 'Known only of people who accept individual tracking and received a message that could tell.' : `This rule can judge ${pluralize(judged, 'contact')}. It is false for everyone else.`}
        </p>
      ) : null}
      {rule.field === 'event' ? <Unreported name={rule.key.trim()} /> : null}
      {words.map((message) => (
        <Problem key={message}>{message}</Problem>
      ))}
    </div>
  );
}

/** EM-631: the names reported so far are offered, and another may be written. */
function EventName({ rule, onChange }: { rule: RuleForm; onChange: (name: string) => void }) {
  const names = useEventNames(usePeople().database.id);
  const id = useId();
  return (
    <div className="min-w-32 flex-1 sm:max-w-56">
      <Input list={id} className="font-mono text-[13px]" aria-label="Event" placeholder="order_paid" spellCheck={false} autoComplete="off" maxLength={64} value={rule.key} onChange={(event) => onChange(event.target.value)} />
      <datalist id={id}>
        {(names.data ?? []).map(({ name }) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </div>
  );
}
function Unreported({ name }: { name: string }) {
  const names = useEventNames(usePeople().database.id);
  if (!names.data || !CUSTOM_EVENT_NAME_PATTERN.test(name) || names.data.some((one) => one.name === name)) return null;
  return <p className="text-[13px]">No event of this name was ever reported. Check the spelling, or have your backend report it.</p>;
}

/** EM-064: marketing messages of any list, of one, or one issue or campaign. */
function OfWhich({ rule, listOptions, onChange }: { rule: RuleForm; listOptions: ReactNode; onChange: (patch: Pick<RuleForm, 'list' | 'sending'>) => void }) {
  const sendings = useSendingNames();
  // The server refuses one that has not begun: "received none" of it would hold for everyone.
  const known = sendings.data?.sendings.filter(({ startedAt }) => startedAt !== null);
  const LIST = 'lst_';
  return (
    <div className="flex min-w-32 flex-1 items-center gap-2 text-sm sm:max-w-64">
      of
      <select
        className="select-native w-full min-w-0"
        aria-label="Of which messages"
        value={rule.sending || rule.list}
        onChange={({ target: { value } }) => onChange(value === '' || value.startsWith(LIST) ? { list: value, sending: '' } : { list: '', sending: value })}
      >
        <option value="">any list</option>
        <optgroup label="Of one list">{listOptions}</optgroup>
        {rule.sending && !known?.some(({ id }) => id === rule.sending) ? <option value={rule.sending}>{known ? 'An earlier issue or campaign' : 'Loading'}</option> : null}
        {known && known.length > 0 ? (
          <optgroup label="One issue or campaign, the newest">
            {known.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </optgroup>
        ) : null}
      </select>
    </div>
  );
}

/** The input a condition takes: none, a number of days, a day, one value, or several. */
function RuleValue({ rule, onChange }: { rule: RuleForm; onChange: (patch: Partial<RuleForm>) => void }) {
  const tags = useTags();
  const field = FIELDS[rule.field];
  const { operator } = rule;
  if (rule.field === 'engagement') {
    const days = (
      <>
        <Input className="numeric w-20" type="number" min={1} max={SEGMENT_LIMITS.days} aria-label="Days" value={rule.days} onChange={(event) => onChange({ days: event.target.value })} />
        days
      </>
    );
    // What was opened or clicked goes with the messages; who received what is kept (EM-064).
    if (isTimed(operator)) return <span className="flex h-9 items-center gap-2 text-sm">in the last {days}</span>;
    return (
      <span className="flex h-9 items-center gap-2 text-sm">
        <select className="select-native" aria-label="When" value={rule.days === '' ? 'ever' : 'days'} onChange={(event) => onChange({ days: event.target.value === 'ever' ? '' : '30' })}>
          <option value="ever">at any time</option>
          <option value="days">in the last</option>
        </select>
        {rule.days === '' ? null : days}
      </span>
    );
  }
  if (rule.field === 'event') {
    return (
      <span className="flex min-h-9 flex-wrap items-center gap-2 text-sm">
        at least
        <Input className="numeric w-20" type="number" min={1} max={SEGMENT_LIMITS.times} aria-label="At least so many times" value={rule.text} onChange={(event) => onChange({ text: event.target.value })} />
        {rule.text.trim() === '1' ? 'time' : 'times'} in the last
        <Input className="numeric w-20" type="number" min={1} max={SEGMENT_LIMITS.days} aria-label="Days" value={rule.days} onChange={(event) => onChange({ days: event.target.value })} />
        days
      </span>
    );
  }
  if (isPresence(operator)) return null;
  if (isDays(operator)) {
    return (
      <span className="flex h-9 items-center gap-2 text-sm">
        <Input className="numeric w-20" type="number" min={1} max={SEGMENT_LIMITS.days} aria-label="Days" value={rule.days} onChange={(event) => onChange({ days: event.target.value })} />
        {operator === 'within_last' ? 'days' : 'days ago'}
      </span>
    );
  }
  if (operator === 'before' || operator === 'after') {
    // A day is what a person picks. A time, written through the API, keeps its hour.
    const withTime = rule.text.length > 10;
    return (
      <div className="space-y-1">
        <Input
          className="w-auto"
          type={withTime ? 'datetime-local' : 'date'}
          aria-label={withTime ? 'Date and time' : 'Day'}
          value={withTime ? toLocalInput(rule.text) : rule.text}
          onChange={(event) => onChange({ text: withTime && event.target.value ? new Date(event.target.value).toISOString().replace('.000Z', 'Z') : event.target.value })}
        />
        {withTime ? null : <p className="text-xs text-muted-foreground">From midnight, UTC</p>}
      </div>
    );
  }
  if (field.kind === 'choice') {
    const chosen = lines(rule.text);
    return operator === 'one_of' ? (
      <span className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1">
        {field.options!.map(([value, words]) => (
          <label key={value} className="flex items-center gap-2 text-sm">
            <Checkbox checked={chosen.includes(value)} onCheckedChange={(checked) => onChange({ text: (checked ? [...chosen, value] : chosen.filter((one) => one !== value)).join('\n') })} />
            {words}
          </label>
        ))}
      </span>
    ) : (
      <div className="min-w-32 flex-1 sm:max-w-56">
        <select className="select-native w-full" aria-label="Value" value={rule.text} onChange={(event) => onChange({ text: event.target.value })}>
          {field.options!.map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (rule.field === 'attribute' && rule.type === 'boolean') {
    return (
      <select className="select-native" aria-label="Value" value={rule.text} onChange={(event) => onChange({ text: event.target.value })}>
        <option value="true">Yes (true)</option>
        <option value="false">No (false)</option>
      </select>
    );
  }
  if (operator === 'one_of') {
    const count = lines(rule.text).length;
    return (
      <div className="w-full space-y-1">
        <Textarea className="min-h-0 text-[13px]" rows={3} aria-label="Values, one a line" placeholder="One a line" value={rule.text} onChange={(event) => onChange({ text: event.target.value })} />
        <p className="text-xs text-muted-foreground">{pluralize(count, 'value')}, one a line</p>
      </div>
    );
  }
  const examples: Partial<Record<FieldName, string>> = { address: 'ada@example.com', addressDomain: 'example.com', language: 'fr', timezone: 'Europe/Paris' };
  return (
    <div className="min-w-32 flex-1">
      <Input
        type={rule.field === 'attribute' && rule.type === 'number' ? 'number' : 'text'}
        step="any"
        aria-label="Value"
        maxLength={SEGMENT_LIMITS.valueLength}
        placeholder={operator === 'equals' ? examples[rule.field] : undefined}
        list={rule.field === 'tag' ? 'segment-tags' : undefined}
        value={rule.text}
        onChange={(event) => onChange({ text: event.target.value })}
      />
      {rule.field === 'tag' ? (
        <datalist id="segment-tags">
          {(tags.data ?? []).map(({ tag }) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
      ) : null}
    </div>
  );
}

type Preview = Awaited<ReturnType<typeof emailApi.previewSegment>>;

/** EM-067, EM-064: how many now, the 25 newest, and how many can be judged. */
function PreviewCard({ query, ready, complete, invalid }: { query: { data: Preview | undefined; error: unknown; isFetching: boolean; isPlaceholderData: boolean; refetch: () => unknown }; ready: boolean; complete: boolean; invalid: boolean }) {
  const { data } = query;
  const stale = !ready || query.isFetching || query.isPlaceholderData;
  return (
    <Card className="xl:sticky xl:top-20" data-testid="segment-preview">
      <CardHeader>
        <CardTitle>Who is in it now</CardTitle>
        <div aria-live="polite">
          {!complete || invalid ? (
            <p className="text-sm text-muted-foreground">{invalid ? 'Correct the rule to count again.' : 'Fill in the rules to see who they select.'}</p>
          ) : query.error && !stale ? (
            <Failed error={query.error} retry={query.refetch} />
          ) : data ? (
            <p className={cn('numeric text-2xl font-semibold leading-tight', stale && 'opacity-50')} data-testid="segment-total">
              {pluralize(data.total, 'contact')}
              {stale ? <span className="sr-only">, counting again</span> : null}
            </p>
          ) : (
            <Skeleton className="h-8 w-32" />
          )}
        </div>
        {complete && !invalid && data?.tracking ? (
          <p className="numeric text-[13px] text-muted-foreground">
            {data.tracking.acceptTracking.toLocaleString()} of {data.tracking.contacts.toLocaleString()} accept individual tracking.
          </p>
        ) : null}
      </CardHeader>
      {complete && !invalid && data && data.contacts.length > 0 ? (
        <CardContent className={cn('space-y-2', stale && 'opacity-50')}>
          {data.total > data.contacts.length ? <p className="text-[13px] text-muted-foreground">The {data.contacts.length} newest:</p> : null}
          <ul className="max-h-[28rem] divide-y overflow-y-auto text-sm">
            {data.contacts.map((contact) => (
              <li key={contact.id} className="py-2 first:pt-0">
                {/* In another tab: the rules on this page may not be saved yet. */}
                <ContactLink id={contact.id} newTab className="block truncate font-medium underline-offset-4 hover:underline">
                  {contact.address}
                </ContactLink>
                <span className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
                  {fullName(contact)}
                  {contact.suppression ? <SuppressionBadge reason={contact.suppression} /> : null}
                </span>
              </li>
            ))}
          </ul>
        </CardContent>
      ) : null}
    </Card>
  );
}
