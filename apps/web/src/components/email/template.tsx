import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HistoryIcon, SendIcon, SettingsIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Content, MessageKind } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { messagesApi, type ExpectedValue, type Purpose, type Template, type Tracking } from '@/lib/email-messages';
import { formatDateTime, formatRelative } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Beside, CheckList, ContentEditor, ExpectedValues, isBlank, valuesProblem, type Target } from './content-editor';
import { ActProblem, Note } from './delivery-parts';
import { AskDraft, Changes, Conflict, differences, SaveStateLine, useDraft } from './draft';
import { examplesOf, Preview, ReaderChoice, Switcher, ValueFields, valuesOf, type Reader, type TypedValues } from './preview';
import { calledLanguage, useActorName } from './message-words';
import { Failed, peopleKey, Toggle, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { SendTestDialog } from './send-test';
import { TemplateDetails, TemplateVersions } from './template-more';

/** One template (EM-405, EM-420, EM-421): its draft, which saves itself, and what publishing it changes. */

export const PURPOSES: Record<Purpose, { label: string; what: string; kind: MessageKind }> = {
  transactional: { label: 'Transactional', what: 'One message to one person, sent by your code or from this page: a receipt, an alert.', kind: 'transactional' },
  campaign: { label: 'Campaign', what: 'A message to many people, once. A campaign that begins with it copies its words.', kind: 'marketing' },
  newsletter: { label: 'Newsletter', what: 'The start of an issue. Newsletters come with a later release of Inlet.', kind: 'marketing' },
  flow: { label: 'Flow', what: 'A step of an automatic series. Flows come with a later release of Inlet.', kind: 'marketing' },
};

export function TemplatePage({ templateId, on }: { templateId: string; on: string | null }) {
  const { database } = usePeople();
  // Forgotten when it is closed: an editor never opens on what was read an hour ago. A read behind it does not touch what is being typed.
  const template = useQuery({ queryKey: peopleKey(database.id, 'template', templateId), queryFn: () => messagesApi.template(database.id, templateId), gcTime: 0 });
  if (template.isLoading) return <Skeleton className="h-96" />;
  if (!template.data) {
    const gone = template.error instanceof ApiError && template.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Templates and media" title={gone ? 'No such template' : 'This template could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={template.error} retry={template.refetch} />}
      </div>
    );
  }
  if (on === 'versions') return <TemplateVersions template={template.data} />;
  if (on === 'details') return <TemplateDetails template={template.data} />;
  return <TemplateEditor key={templateId} first={template.data} />;
}

type Value = { content: Content; values: ExpectedValue[]; tracking: Tracking };
const valueOf = ({ content, values, tracking }: Template): Value => ({ content, values, tracking });

function TemplateEditor({ first }: { first: Template }) {
  const { database, canEdit } = usePeople();
  const { go, to } = usePlace();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const actorName = useActorName();
  const { kind } = PURPOSES[first.purpose];
  const transactional = first.purpose === 'transactional';
  const draft = useDraft<Value, Template>({
    first,
    valueOf,
    save: (value, revision) => {
      const problem = valuesProblem(value.values);
      // Said here in the words of the page: the server would answer a program.
      if (problem) return Promise.reject(new ApiError(400, 'validation_failed', problem));
      return messagesApi.saveTemplate(database.id, first.id, { content: value.content, ...(transactional ? { values: value.values, tracking: value.tracking } : {}), revision }).then((answer) => {
        queryClient.setQueryData(peopleKey(database.id, 'template', first.id), answer);
        void queryClient.invalidateQueries({ queryKey: peopleKey(database.id, 'templates') });
        return answer;
      });
    },
    read: () => messagesApi.template(database.id, first.id),
  });
  const { value, saved } = draft;
  const [language, setLanguage] = useState(() => (Object.hasOwn(first.content, database.defaultLanguage) ? database.defaultLanguage : (Object.keys(first.content)[0] ?? database.defaultLanguage)));
  const [target, setTarget] = useState<Target | null>(null);
  const [side, setSide] = useState<'preview' | 'beside'>('preview');
  const [reader, setReader] = useState<Reader>({ kind: 'sample' });
  const [typed, setTyped] = useState<TypedValues>({});
  const [publishing, setPublishing] = useState(false);
  const [testing, setTesting] = useState(false);

  const examples = examplesOf(value.values);
  const { values: given } = valuesOf(value.values.map((one) => ({ ...one, required: false })), { ...examples, ...typed });
  const ask = useMemo(() => ({ content: value.content, kind, language, ...(transactional ? { values: given } : {}) }), [value.content, kind, language, JSON.stringify(given)]);

  const copy = useAct({
    mutationFn: () => messagesApi.createTemplate(database.id, { ...value, ...(transactional ? {} : { values: [] }), name: `${saved.name} (copy)`, description: saved.description, purpose: saved.purpose }),
    onSuccess: async (made) => {
      toast.success(`Kept as ${made.name}.`);
      go({ open: made.id }, { settled: true });
      void refresh();
    },
  });
  const takeUp = useAct({
    mutationFn: () => messagesApi.restore(database.id, saved.id, saved.publishedVersion!),
    onSuccess: ({ template, version }) => {
      draft.adopt(template, false);
      void refresh();
      toast.success(`Version ${version} is published, with the look and the sender of now.`);
    },
  });
  const goTo = (place: Target) => {
    setLanguage(place.language);
    setTarget({ ...place });
  };
  const unsaved = draft.state !== 'saved';

  return (
    <div className="space-y-5" data-testid="template-page">
      <ViewHeader
        back="Templates and media"
        title={saved.name}
        meta={
          <>
            <Badge variant="outline">{PURPOSES[saved.purpose].label}</Badge>
            <span className="break-all font-mono text-xs">{saved.key}</span>
            <PublishedState template={{ ...saved, hasUnpublishedChanges: saved.hasUnpublishedChanges || unsaved }} />
            {canEdit ? <SaveStateLine draft={draft} /> : null}
          </>
        }
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ on: 'versions' })}>
                <HistoryIcon />
                Versions
              </Link>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <Link to={to({ on: 'details' })}>
                <SettingsIcon />
                Details
              </Link>
            </Button>
            {canEdit ? (
              <>
                <Button variant="outline" size="sm" onClick={() => setTesting(true)}>
                  <SendIcon />
                  Send a test
                </Button>
                <Button size="sm" disabled={draft.state === 'conflict'} onClick={() => void draft.flush().then((done) => done && setPublishing(true))}>
                  Publish
                </Button>
              </>
            ) : null}
          </>
        }
      />
      {draft.theirs ? (
        <Conflict
          what={`this template (${actorName(draft.theirs.updatedBy)}, ${formatRelative(draft.theirs.updatedAt)})`}
          changes={() => differences({ ...valueOf(draft.theirs!) }, { ...value })}
          onTheirs={() => draft.adopt(draft.theirs!, true)}
          onOurs={draft.replaceTheirs}
          keepCopy={() => copy.mutate()}
          copying={copy.isPending}
        />
      ) : null}
      {copy.error ? <ActProblem error={copy.error} /> : null}
      {saved.updateAvailable ? (
        <Note
          tone="plain"
          action={
            canEdit ? (
              <Button size="sm" variant="outline" disabled={takeUp.isPending} onClick={() => takeUp.mutate()}>
                Take it up
              </Button>
            ) : undefined
          }
        >
          <p className="font-medium">The brand or the sender has changed since version {saved.publishedVersion}.</p>
          <p>Messages still leave as they were published. Taking the change up publishes the same words again, and leaves your draft alone.</p>
          {takeUp.error ? <ActProblem error={takeUp.error} /> : null}
        </Note>
      ) : null}
      {canEdit ? null : <p className="text-[13px] text-muted-foreground">A Creator or Admin edits templates.</p>}
      {/* One under the other, the preview follows what is written, before what is set once. */}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2 xl:grid-rows-[auto_1fr]">
        <div className="min-w-0">
          <ContentEditor
            key={draft.generation}
            content={value.content}
            onChange={(change) => draft.change((before) => ({ ...before, content: change(before.content) }))}
            language={language}
            onLanguage={setLanguage}
            defaultLanguage={database.defaultLanguage}
            kind={kind}
            values={value.values}
            checks={saved.checks}
            disabled={!canEdit}
            target={target}
          />
        </div>
        <div className="min-w-0 space-y-5 xl:sticky xl:top-[4.25rem] xl:col-start-2 xl:row-span-2 xl:row-start-1">
          <Card>
            <CardContent className="space-y-4 pt-5">
              {language !== database.defaultLanguage && value.content[database.defaultLanguage] ? (
                <Switcher
                  label="Beside the editor"
                  options={[
                    { value: 'preview', label: 'Preview' },
                    { value: 'beside', label: `The ${calledLanguage(database.defaultLanguage)} one` },
                  ]}
                  value={side}
                  onChange={setSide}
                />
              ) : null}
              {side === 'beside' && language !== database.defaultLanguage && value.content[database.defaultLanguage] ? (
                <Beside edition={value.content[database.defaultLanguage]!} language={database.defaultLanguage} />
              ) : (
                <>
                  <ReaderChoice reader={reader} onChange={setReader} />
                  <Preview ask={ask} reader={reader} />
                  {value.values.length > 0 ? (
                    <details className="rounded-md border px-3 py-2 text-sm">
                      <summary className="font-medium">Try other values</summary>
                      <div className="mt-3">
                        <ValueFields expected={value.values} typed={{ ...examples, ...typed }} onChange={setTyped} />
                      </div>
                    </details>
                  ) : null}
                </>
              )}
            </CardContent>
          </Card>
          <ChecksCard checks={saved.checks} stale={unsaved} content={value.content} kind={kind} values={transactional ? value.values.map(({ key }) => key) : undefined} onGo={goTo} />
        </div>
        {transactional ? (
          <div className="min-w-0 space-y-5">
            <ExpectedValues values={value.values} content={value.content} disabled={!canEdit} onChange={(values) => draft.change((before) => ({ ...before, values }))} />
            <Card>
              <CardHeader>
                <CardTitle>What is counted</CardTitle>
                <CardDescription>A transactional message counts nothing unless you ask. What you ask for is counted in total, tied to nobody, from the next publication on.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <Toggle checked={value.tracking.clicks} onChange={(clicks) => draft.change((before) => ({ ...before, tracking: { ...before.tracking, clicks } }))} label="Count clicks" explains="Its links go through your link address first. One whose address holds a tag is left as it is." />
                <Toggle checked={value.tracking.opens} onChange={(opens) => draft.change((before) => ({ ...before, tracking: { ...before.tracking, opens } }))} label="Count openings" explains="Little to go by: Apple and Google load the pictures of messages nobody has read." />
              </CardContent>
            </Card>
          </div>
        ) : null}
      </div>
      {publishing ? <PublishDialog template={saved} onClose={() => setPublishing(false)} onPublished={(template) => draft.adopt(template, false)} /> : null}
      {testing ? <SendTestDialog content={value.content} kind={kind} language={language} reader={reader} values={given} onClose={() => setTesting(false)} /> : null}
      <AskDraft draft={draft} when={canEdit && unsaved} />
    </div>
  );
}

export function PublishedState({ template }: { template: Pick<Template, 'publishedVersion' | 'hasUnpublishedChanges'> }) {
  return <span>{template.publishedVersion === null ? 'Never published' : template.hasUnpublishedChanges ? `Version ${template.publishedVersion} published, with changes since` : `Version ${template.publishedVersion} published`}</span>;
}

/** EM-440: of the content after each save, and of the way it would leave when asked. */
export function ChecksCard({ checks, stale, content, kind, values, onGo }: { checks: Template['checks']; stale: boolean; content: Content; kind: MessageKind; values?: string[] | undefined; onGo: (target: Target) => void }) {
  const { database } = usePeople();
  const whole = useAct({ mutationFn: () => messagesApi.preflight(database.id, { content, kind, ...(values ? { values } : {}) }) });
  return (
    <Card data-testid="checks-card">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Checks</CardTitle>
          <CardDescription>{stale ? 'Of the last save. They follow once this one is saved.' : 'What would stop it, or make it unwelcome.'}</CardDescription>
        </div>
        <Button size="sm" variant="outline" disabled={whole.isPending} onClick={() => whole.mutate()}>
          Check the way it leaves
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {Object.values(content).every(isBlank) ? <p className="text-sm text-muted-foreground">Nothing is written yet.</p> : <CheckList checks={whole.data && !stale ? whole.data.checks : checks} onGo={onGo} />}
        <ActProblem error={whole.error} />
      </CardContent>
    </Card>
  );
}

/** EM-421, EM-453: publishing says what it changes, and for whom. */
function PublishDialog({ template, onPublished, onClose }: { template: Template; onPublished: (template: Template) => void; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const before = template.publishedVersion;
  const changes = useQuery({ queryKey: peopleKey(database.id, 'compare', template.id, before, template.revision), queryFn: () => messagesApi.compare(database.id, template.id, before!, 'draft'), enabled: before !== null });
  const publish = useAct({
    mutationFn: () => messagesApi.publishTemplate(database.id, template.id, template.revision),
    onSuccess: ({ template: published, version, created }) => {
      onPublished(published);
      void refresh();
      toast.success(created ? `Version ${version} is published.` : `Version ${version} holds the same already.`);
      onClose();
    },
  });
  const failures = template.checks.filter(({ status }) => status === 'failure');
  return (
    <Dialog open onOpenChange={(open) => !open && !publish.isPending && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{template.sendable ? `Publish ${template.name}?` : 'It cannot be published yet'}</DialogTitle>
          <DialogDescription>
            {!template.sendable
              ? 'A message with these mistakes would not be sent. Your draft is kept.'
              : template.purpose === 'transactional'
                ? `From now on, requests that name ${template.key} send this. Messages already sent or waiting keep what they had.`
                : 'What is copied from this template from now on is this version.'}
          </DialogDescription>
        </DialogHeader>
        {template.sendable ? (
          <div className="max-h-[50vh] space-y-3 overflow-y-auto">
            <h3 className="text-sm font-medium">{before === null ? 'This is its first version.' : `What changes since version ${before}`}</h3>
            {before === null ? null : changes.isLoading ? <Skeleton className="h-24" /> : changes.data ? <Changes changes={changes.data} none="Not a word. It takes up the brand and the sender of now." /> : <Failed error={changes.error} retry={changes.refetch} />}
          </div>
        ) : (
          <CheckList checks={failures} />
        )}
        {publish.error instanceof ApiError && publish.error.code === 'stale_revision' ? (
          <p role="alert" className="text-[13px] text-destructive">
            Somebody saved this template a moment ago. Close this, look at what they changed, then publish.
          </p>
        ) : (
          <ActProblem error={publish.error} />
        )}
        <DialogFooter>
          <Button variant="outline" disabled={publish.isPending} onClick={onClose}>
            {template.sendable ? 'Cancel' : 'Back to the draft'}
          </Button>
          {template.sendable ? (
            <Button disabled={publish.isPending} onClick={() => publish.mutate()}>
              {publish.isPending ? 'Publishing' : 'Publish'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const lastUsed = (template: Pick<Template, 'lastUsedAt'>) => (template.lastUsedAt === null ? 'Never used' : `Last used ${formatDateTime(template.lastUsedAt)}`);
