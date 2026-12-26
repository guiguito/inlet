import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { PlusIcon, XIcon } from 'lucide-react';
import { domainToAscii, readSegment, type Audience, type SendingDraft } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { isIssue, nounOf, sendingsApi, type AudienceAsk, type FollowUp } from '@/lib/email-sendings';
import { languageName, pluralize } from '@/lib/format';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { calledLanguage } from './message-words';
import { Choice, ContactLink, errorText, Field, focusNext, peopleKey, tagsDraft, TagsField, usePeople, useLists, useSegments, useTags } from './parts';
import { useSettled } from './preview';
import { SegmentRules } from './segment-editor';
import { definitionOf, formOfDefinition, newGroup, type SegmentForm } from './segment-form';
import { LeftOut, people, SendingLink, useImportNames } from './sending-parts';

/** Who an issue or a campaign is for (EM-601 to EM-603, EM-470): the readers of its newsletter, a list, or everyone for a service one, narrowed, and without some. */

type Value = Pick<SendingDraft, 'stream' | 'listId' | 'audience'>;
/** Says what is typed and not kept yet, so that nothing is sent meanwhile; null once it is. */
export type Unfinished = (field: string, why: string | null) => void;
export function useUnfinished(report: Unfinished, field: string, why: string | null) {
  const last = useRef(report);
  last.current = report;
  useEffect(() => {
    last.current(field, why);
    return () => last.current(field, null);
  }, [field, why]);
}

export const FOLLOWS: Record<FollowUp, string> = {
  capped: 'those who had received enough messages, and were skipped',
  joined_since: 'those who joined since it began',
  not_released: 'those it was stopped before',
  not_received: 'those whose message failed, or was never answered for',
};

const SERVICE = 'none';
export function AudienceField({ value, onChange, onUnfinished, disabled, follows, mayService, readersOf, inArchive = false }: { value: Value; onChange: (patch: Partial<Value>) => void; onUnfinished: Unfinished; disabled: boolean; follows: { id: string; what: FollowUp } | null; mayService: boolean; /** The newsletter of an issue, whose readers it goes to. */ readersOf?: string | undefined; inArchive?: boolean }) {
  const lists = useLists();
  const segments = useSegments();
  const { audience, stream, listId } = value;
  const [narrowed, setNarrowed] = useState<'all' | 'segment' | 'rules'>(audience.rules ? 'rules' : audience.segmentId ? 'segment' : 'all');
  const [tags, setTags] = useState(() => tagsDraft(audience.tags));
  const set = (patch: Partial<Audience>) => onChange({ audience: { ...audience, ...patch } });
  const without = ({ segmentId: _, rules: __, ...rest }: Audience): Audience => rest;
  useUnfinished(onUnfinished, 'list', readersOf === undefined && stream === 'marketing' && listId === null ? 'Choose the list that receives it.' : null);
  useUnfinished(onUnfinished, 'segment', narrowed === 'segment' && !audience.segmentId ? 'Choose a segment, or send it to everybody.' : null);
  useUnfinished(onUnfinished, 'tags', tags.typed.trim() ? 'A tag is typed and not added: press Enter after it.' : null);
  const gone = (what: string, id: string | null | undefined, known: { id: string }[] | undefined) => (id && known && !known.some((one) => one.id === id) ? <option value={id}>A {what} since deleted</option> : null);
  return (
    <Card data-testid="audience-field">
      <CardHeader>
        <CardTitle>Who receives it</CardTitle>
        {follows ? (
          <CardDescription>
            It follows <SendingLink id={follows.id}>another {nounOf(follows.id).one}</SendingLink>, and is only for {FOLLOWS[follows.what]}.
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent>
        <fieldset disabled={disabled} className="min-w-0 space-y-5">
          {readersOf === undefined ? null : <p className="break-words text-sm">The readers of {readersOf}, as they are when it leaves.{inArchive ? ' Whoever subscribes later reads it in the archive.' : ''}</p>}
          {readersOf !== undefined ? null : <RadioGroup aria-label="What kind of message" value={stream} disabled={disabled} onValueChange={(next) => onChange(next === 'service' ? { stream: 'service', listId: null } : { stream: 'marketing' })} className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
            <Choice value="marketing" label="Marketing" explains="For the subscribers of a list. They can leave it from the message." />
            <Choice value="service" label="Service" explains={`About how people use the product: an outage, a change of terms. It reaches people whatever their lists${mayService ? '' : ', and only an Admin sends it'}.`} />
          </RadioGroup>}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {stream === 'marketing' && readersOf === undefined ? (
              <Field label="List">
                {(id) => (
                  <select id={id} className="select-native w-full" value={listId ?? SERVICE} onChange={(event) => onChange({ listId: event.target.value })}>
                    {listId === null ? <option value={SERVICE}>Choose a list</option> : null}
                    {gone('list', listId, lists.data)}
                    {(lists.data ?? []).map((list) => (
                      <option key={list.id} value={list.id}>
                        {list.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ) : null}
            <Field label="Narrowed by">
              {(id) => (
                <select
                  id={id}
                  className="select-native w-full"
                  value={narrowed}
                  onChange={(event) => {
                    const next = event.target.value as typeof narrowed;
                    setNarrowed(next);
                    if (next === 'all') onChange({ audience: without(audience) });
                  }}
                >
                  <option value="all">Nothing: {readersOf !== undefined ? 'every reader' : `everybody ${stream === 'marketing' ? 'on the list' : 'you can write to'}`}</option>
                  <option value="segment">A saved segment</option>
                  <option value="rules">Rules written here</option>
                </select>
              )}
            </Field>
            {narrowed === 'segment' ? (
              <Field label="Segment">
                {(id) => (
                  <select id={id} className="select-native w-full" value={audience.segmentId ?? ''} onChange={(event) => onChange({ audience: { ...without(audience), segmentId: event.target.value } })}>
                    {audience.segmentId ? null : <option value="">{segments.data?.length === 0 ? 'There is no segment yet' : 'Choose a segment'}</option>}
                    {gone('segment', audience.segmentId, segments.data)}
                    {(segments.data ?? []).map((segment) => (
                      <option key={segment.id} value={segment.id}>
                        {segment.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ) : null}
          </div>
          {narrowed === 'rules' ? <Rules rules={audience.rules} onRules={(rules) => onChange({ audience: { ...without(audience), rules } })} onUnfinished={onUnfinished} /> : null}
          <TagsField
            label="Only people with one of these tags (optional)"
            draft={tags}
            onChange={(next) => {
              setTags(next);
              if (next.tags !== tags.tags) set({ tags: next.tags });
            }}
          />
          <Exclusions exclude={audience.exclude} onChange={(exclude) => set({ exclude })} onUnfinished={onUnfinished} disabled={disabled} />
        </fieldset>
      </CardContent>
    </Card>
  );
}

function Rules({ rules, onRules, onUnfinished }: { rules: Audience['rules']; onRules: (rules: NonNullable<Audience['rules']>) => void; onUnfinished: Unfinished }) {
  const [form, setForm] = useState<SegmentForm>(() => (rules ? formOfDefinition(rules) : { match: 'all', groups: [newGroup()] }));
  const read = useMemo(() => readSegment(JSON.parse(JSON.stringify(definitionOf(form)))), [form]);
  useUnfinished(onUnfinished, 'rules', read.ok ? null : 'Finish the rules of who receives it.');
  // A rule nobody has filled in yet is not a mistake.
  const problems = read.ok ? [] : read.problems.filter(({ path }) => {
    const place = /^groups\.(\d+)\.rules\.(\d+)/.exec(path);
    return !place || form.groups[Number(place[1])]?.rules[Number(place[2])]?.touched;
  });
  return (
    <div className="space-y-4">
      <SegmentRules
        form={form}
        onChange={(next) => {
          setForm(next);
          const understood = readSegment(JSON.parse(JSON.stringify(definitionOf(next))));
          if (understood.ok) onRules(definitionOf(next) as NonNullable<Audience['rules']>);
        }}
        problems={problems}
      />
    </div>
  );
}

// --- Without some -----------------------------------------------------------------------------

type Kind = keyof Audience['exclude'];
const KINDS: Record<Kind, { choose: string; says: string }> = {
  lists: { choose: 'The subscribers of a list', says: 'Subscribers of' },
  segments: { choose: 'The people of a segment', says: 'People in the segment' },
  tags: { choose: 'Whoever has a tag', says: 'People tagged' },
  sendings: { choose: 'Whoever received a campaign', says: 'Whoever received' },
  imports: { choose: 'Whoever came from an import', says: 'Whoever came from the import' },
  domains: { choose: 'The addresses of a domain', says: 'Addresses at' },
};

/** ponytail: the newest 200 to choose from, which the field says; a search if somebody needs an older one. */
const MOST = 200;
/** The campaigns that may be named, the newest first. */
export function useCampaignNames(enabled = true) {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'campaign-names'), queryFn: () => sendingsApi.campaigns(database.id, { limit: MOST }).then(({ campaigns }) => campaigns), enabled });
}

function Exclusions({ exclude, onChange, onUnfinished, disabled }: { exclude: Audience['exclude']; onChange: (exclude: Audience['exclude']) => void; onUnfinished: Unfinished; disabled: boolean }) {
  const { database } = usePeople();
  const [kind, setKind] = useState<Kind | ''>('');
  const [chosen, setChosen] = useState('');
  const add = useRef<HTMLSelectElement>(null);
  const [lists, segments, tags] = [useLists(), useSegments(), useTags()];
  const campaigns = useCampaignNames(kind === 'sendings' || exclude.sendings.length > 0);
  const imports = useQuery({ queryKey: peopleKey(database.id, 'imports', 'first'), queryFn: () => emailApi.imports(database.id, undefined, MOST), enabled: kind === 'imports' });
  const importName = useImportNames(exclude.imports);
  const nameOf = (of: Kind, value: string): string => {
    const named = (known: { id: string; name: string }[] | undefined, gone: string) => known?.find(({ id }) => id === value)?.name ?? (known ? gone : value);
    if (of === 'lists') return named(lists.data, 'a list since deleted');
    if (of === 'segments') return named(segments.data, 'a segment since deleted');
    if (of === 'sendings') return named(campaigns.data, isIssue(value) ? 'an earlier issue' : 'an earlier campaign');
    return of === 'imports' ? importName(value) : value;
  };
  const options: { value: string; label: string }[] =
    kind === 'lists' ? (lists.data ?? []).map(({ id, name }) => ({ value: id, label: name }))
    : kind === 'segments' ? (segments.data ?? []).map(({ id, name }) => ({ value: id, label: name }))
    : kind === 'sendings' ? (campaigns.data ?? []).filter(({ startedAt }) => startedAt !== null).map(({ id, name }) => ({ value: id, label: name }))
    : kind === 'imports' ? (imports.data?.imports ?? []).filter((one) => one.kind === 'contacts').map(({ id, filename, records }) => ({ value: id, label: `${filename ?? id}, ${pluralize(records, 'line')}` }))
    : kind === 'tags' ? (tags.data ?? []).map(({ tag }) => ({ value: tag, label: tag }))
    : [];
  // Chosen on screen and not in the draft: it would be written to.
  useUnfinished(onUnfinished, 'exclude', kind ? `${KINDS[kind].choose}${chosen.trim() ? `: ${kind === 'domains' ? chosen.trim() : options.find((one) => one.value === chosen)?.label}` : ''}: not left out yet. Press “Leave them out”, or choose “Nobody else”.` : null);
  const more = (kind === 'imports' && Boolean(imports.data?.nextCursor)) || (kind === 'sendings' && (campaigns.data?.length ?? 0) >= MOST);
  const value = kind === 'domains' ? domainToAscii(chosen.trim()) : chosen;
  const lines = (Object.keys(KINDS) as Kind[]).flatMap((of) => exclude[of].map((one) => ({ of, one })));
  const take = () => {
    if (!kind || !value) return;
    if (!exclude[kind].includes(value)) onChange({ ...exclude, [kind]: [...exclude[kind], value] });
    setKind('');
    setChosen('');
    focusNext(add);
  };
  return (
    <div className="space-y-3">
      {lines.length > 0 ? (
        <ul className="divide-y rounded-md border text-sm" aria-label="Left out">
          {lines.map(({ of, one }) => (
            <li key={`${of} ${one}`} className="flex items-center justify-between gap-2 py-1 pl-3 pr-1.5">
              <span className="min-w-0 break-words">
                <span className="text-muted-foreground">Without {KINDS[of].says.toLowerCase()}</span> {of === 'sendings' ? <SendingLink id={one}>{nameOf(of, one)}</SendingLink> : nameOf(of, one)}
              </span>
              {disabled ? null : (
                <Button type="button" size="icon-sm" variant="ghost" aria-label={`Do not leave out: ${KINDS[of].says.toLowerCase()} ${nameOf(of, one)}`} onClick={() => (onChange({ ...exclude, [of]: exclude[of].filter((other) => other !== one) }), focusNext(add))}>
                  <XIcon />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {disabled ? null : (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Leave out" className="w-full min-[420px]:w-64">
            {(id) => (
              <select ref={add} id={id} className="select-native w-full" value={kind} onChange={(event) => (setKind(event.target.value as Kind | ''), setChosen(''))}>
                <option value="">Nobody else</option>
                {(Object.keys(KINDS) as Kind[]).map((one) => (
                  <option key={one} value={one}>
                    {KINDS[one].choose}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {kind ? (
            <>
              <Field label={kind === 'domains' ? 'Domain' : 'Which one'} hint={more ? `The newest ${MOST}.` : undefined} className="min-w-40 flex-1">
                {(id, hint) =>
                  kind === 'domains' ? (
                    <Input id={id} autoFocus placeholder="example.com" spellCheck={false} autoComplete="off" value={chosen} onChange={(event) => setChosen(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && (event.preventDefault(), take())} />
                  ) : (
                    <select id={id} autoFocus className="select-native w-full" aria-describedby={hint} value={chosen} onChange={(event) => setChosen(event.target.value)}>
                      <option value="">{options.length === 0 ? 'There is none' : 'Choose one'}</option>
                      {options.map((one) => (
                        <option key={one.value} value={one.value}>
                          {one.label}
                        </option>
                      ))}
                    </select>
                  )
                }
              </Field>
              <Button type="button" variant="outline" disabled={!value} onClick={take}>
                <PlusIcon />
                Leave them out
              </Button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

// --- How many (EM-601) ---------------------------------------------------------------------------

export function useAudience(campaignId: string, ask: AudienceAsk, ready: boolean) {
  const { database } = usePeople();
  const now = JSON.stringify(ask);
  const settled = useSettled(now);
  const query = useQuery({
    queryKey: peopleKey(database.id, 'audience', campaignId, settled),
    queryFn: ({ signal }) => sendingsApi.audience(database.id, campaignId, JSON.parse(settled) as AudienceAsk, signal),
    enabled: ready && settled === now,
    placeholderData: keepPreviousData,
    retry: false,
  });
  return { ...query, stale: !ready || settled !== now || query.isPlaceholderData || query.isFetching };
}

/** The number as it is built, who is left out and why, and what the others read. */
export type Counted = Pick<ReturnType<typeof useAudience>, 'data' | 'error' | 'stale' | 'isFetching'> & { refetch: () => unknown };
export function AudienceCountCard({ query, waitsFor }: { query: Counted; /** What is missing before it can be counted. */ waitsFor: string | null }) {
  const { data, error, stale, refetch } = query;
  return (
    <Card data-testid="audience-count" aria-busy={stale}>
      <CardHeader>
        <CardTitle>How many</CardTitle>
        <CardDescription>If it left now. They are counted again when you send.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {waitsFor ? (
          <p className="text-muted-foreground">{waitsFor}</p>
        ) : error && !query.isFetching ? (
          <div className="space-y-2">
            <Problem>{errorText(error)}</Problem>
            {error instanceof ApiError && error.status < 500 ? null : (
              <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
                Try again
              </Button>
            )}
          </div>
        ) : !data ? (
          <p className="text-muted-foreground">Counting</p>
        ) : (
          <>
            <p role="status" className={`numeric text-[22px] font-semibold leading-none tracking-tight ${stale ? 'text-muted-foreground' : ''}`}>
              {people(data.recipients)}
            </p>
            {data.recipients === 0 ? <p>Nobody would receive it, so it cannot be sent.</p> : null}
            <LeftOut leftOut={data.leftOut} />
            {tellsLanguages(data.languages) ? (
              <div>
                <h4 className="text-[13px] font-medium">What they read</h4>
                <Languages languages={data.languages} heldOut={data.leftOut.held_out ?? 0} />
              </div>
            ) : null}
            {data.contacts.length > 0 ? (
              <details className="text-[13px]">
                <summary className="font-medium">{data.contacts.length < data.recipients ? `The ${data.contacts.length} newest of them` : 'Who they are'}</summary>
                <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
                  {data.contacts.map((contact) => (
                    <li key={contact.id} className="break-all">
                      <ContactLink id={contact.id} newTab className="underline-offset-4 hover:underline">
                        {contact.address}
                      </ContactLink>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
/** Nothing to say of one language that everybody reads. */
export const tellsLanguages = (languages: { language: string; edition: string }[]) => languages.length > 1 || languages.some(({ language, edition }) => language !== edition);
/** Readers by language, and the edition each receives when it is not their own. */
export function Languages({ languages, heldOut }: { languages: { language: string; people: number; edition: string }[]; heldOut: number }) {
  const shown = [...languages].sort((a, b) => b.people - a.people);
  return (
    <ul className="numeric space-y-0.5 text-[13px]">
      {shown.slice(0, 8).map(({ language, people: count, edition }) => (
        <li key={`${language} ${edition}`}>
          {(language && languageName(language)) || 'No language known'}: {people(count)}
          {edition !== language ? <span className="text-muted-foreground">, who receive the {calledLanguage(edition)} one</span> : null}
        </li>
      ))}
      {shown.length > 8 ? <li>and {shown.length - 8} more languages</li> : null}
      {heldOut > 0 ? <li className="text-muted-foreground">With those held out.</li> : null}
    </ul>
  );
}
