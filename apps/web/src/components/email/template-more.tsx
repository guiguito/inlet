import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { blocksToMarkdown, markdownToBlocks, type Content, type Edition } from '@inlet/shared/email';
import { messagesApi, type Template, type TemplateVersion } from '@/lib/email-messages';
import { formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyField } from '@/components/copy-field';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { emptyLike } from './content-editor';
import { ActProblem } from './delivery-parts';
import { Changes } from './draft';
import { Preview } from './preview';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { useActorName } from './message-words';
import { lastUsed } from './template';

/** What surrounds a template: its versions (EM-421), and its name, key, format and deletion (EM-420, EM-424). */

export function TemplateVersions({ template }: { template: Template }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const actorName = useActorName();
  const versions = useQuery({ queryKey: peopleKey(database.id, 'versions', template.id), queryFn: () => messagesApi.versions(database.id, template.id) });
  const [chosen, setChosen] = useState<number | null>(null);
  const [against, setAgainst] = useState<'draft' | number>('draft');
  const [restoring, setRestoring] = useState(false);
  const shown = chosen ?? versions.data?.[0]?.number ?? null;
  const changes = useQuery({ queryKey: peopleKey(database.id, 'compare', template.id, shown, against, template.revision), queryFn: () => messagesApi.compare(database.id, template.id, shown!, against), enabled: shown !== null });
  const restore = useAct({
    mutationFn: () => messagesApi.restore(database.id, template.id, shown!),
    onSuccess: async ({ version, created }) => {
      await refresh();
      setRestoring(false);
      setChosen(null);
      toast.success(created ? `Version ${version} is published, with the words of version ${shown}.` : `Version ${version} is the one in use already.`);
    },
  });
  const line = (one: TemplateVersion) => `Version ${one.number}`;
  return (
    <div className="space-y-5" data-testid="versions-page">
      <ViewHeader back={template.name} backTo={{ on: null }} title="Versions" meta={<span>{template.name}. Each publication, as it was sent. None of them can change.</span>} />
      {versions.isLoading ? (
        <Skeleton className="h-64" />
      ) : !versions.data ? (
        <Failed error={versions.error} retry={versions.refetch} />
      ) : versions.data.length === 0 ? (
        <Card>
          <CardContent className="space-y-3 pt-5 text-sm">
            <p>It was never published, so nothing can be sent with it yet.</p>
            <Button size="sm" variant="outline" onClick={() => go({ on: null })}>
              Back to the draft
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[17rem_minmax(0,1fr)]">
          <Card className="overflow-hidden">
            <ol className="divide-y" aria-label="Versions">
              {versions.data.map((one) => (
                <li key={one.number}>
                  <button type="button" aria-pressed={one.number === shown} className="w-full space-y-0.5 px-4 py-3 text-left text-sm hover:bg-muted/60 aria-pressed:bg-accent" onClick={() => setChosen(one.number)}>
                    <span className="flex items-center gap-2 font-medium">
                      {line(one)}
                      {one.published ? <Badge variant="outline">in use</Badge> : null}
                    </span>
                    <span className="numeric block text-[13px] text-muted-foreground">
                      {formatDateTime(one.createdAt)}, {actorName(one.author)}
                      {one.restoredFrom === null ? '' : `, from version ${one.restoredFrom}`}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </Card>
          {shown === null ? null : (
            <div className="min-w-0 space-y-5">
              <Card>
                <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
                  <CardTitle>Version {shown}</CardTitle>
                  {canEdit ? (
                    <Button size="sm" variant="outline" onClick={() => setRestoring(true)}>
                      Restore it
                    </Button>
                  ) : null}
                </CardHeader>
                <CardContent>
                  <Preview key={shown} ask={{ templateId: template.id, version: shown }} />
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex-row flex-wrap items-end justify-between gap-3">
                  <CardTitle>What differs</CardTitle>
                  <Field label="From this version to">
                    {(id) => (
                      <select id={id} className="select-native block" value={against} onChange={(event) => setAgainst(event.target.value === 'draft' ? 'draft' : Number(event.target.value))}>
                        <option value="draft">The draft</option>
                        {versions.data.filter(({ number }) => number !== shown).map((one) => (
                          <option key={one.number} value={one.number}>
                            {line(one)}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                </CardHeader>
                <CardContent>{changes.isLoading ? <Skeleton className="h-24" /> : changes.data ? <Changes changes={changes.data} /> : <Failed error={changes.error} retry={changes.refetch} />}</CardContent>
              </Card>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={restoring}
        onOpenChange={setRestoring}
        title={`Restore version ${shown}?`}
        confirmLabel="Publish it again"
        pendingLabel="Publishing"
        pending={restore.isPending}
        onConfirm={() => restore.mutate()}
        description={
          <>
            <p>Its words are published at once as a new version, with the brand and the sender of now.</p>
            <p>{template.hasUnpublishedChanges ? 'Your draft has changes that are not published: it stays as it is.' : 'The draft becomes the same.'}</p>
          </>
        }
      >
        <ActProblem error={restore.error} />
      </ConfirmDialog>
    </div>
  );
}

// --- Name, key, format, deletion ------------------------------------------------------------

export const FORMATS: { value: Edition['format']; label: string }[] = [
  { value: 'blocks', label: 'Blocks: laid out with your brand' },
  { value: 'html', label: 'HTML: your own, sent as written' },
  { value: 'text', label: 'Text: plain text only' },
];
/** The same words in another format where they can be kept: Markdown is readable text, and text is Markdown. */
function converted(content: Content, format: Edition['format']): Content {
  return Object.fromEntries(
    Object.entries(content).map(([language, edition]) => {
      const heads = { subject: edition.subject, preheader: edition.preheader };
      if (format === 'text' && edition.format === 'blocks') return [language, { format, ...heads, text: blocksToMarkdown(edition.blocks) }];
      if (format === 'blocks' && edition.format === 'text') return [language, { format, ...heads, blocks: markdownToBlocks(edition.text).blocks }];
      return [language, { ...emptyLike({ format }), ...heads } as Edition];
    }),
  );
}

export function TemplateDetails({ template }: { template: Template }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const [form, setForm] = useState({ name: template.name, key: template.key, description: template.description });
  const [saving, setSaving] = useState<'key' | 'format' | null>(null);
  const [deleting, setDeleting] = useState(false);
  const now = Object.values(template.content)[0]?.format ?? 'blocks';
  const [format, setFormat] = useState<Edition['format']>(now);
  const transactional = template.purpose === 'transactional';
  const changed = form.name.trim() !== template.name || form.key.trim() !== template.key || form.description.trim() !== template.description;
  const save = useAct({
    mutationFn: () => messagesApi.saveTemplate(database.id, template.id, { name: form.name.trim(), key: form.key.trim(), description: form.description.trim(), revision: template.revision }),
    onSuccess: async (saved) => {
      setSaving(null);
      setForm({ name: saved.name, key: saved.key, description: saved.description });
      await refresh();
      toast.success('Saved.');
    },
  });
  const convert = useAct({
    mutationFn: () => messagesApi.saveTemplate(database.id, template.id, { content: converted(template.content, format), revision: template.revision }),
    onSuccess: async () => {
      await refresh();
      setSaving(null);
      go({ on: null }, { settled: true });
    },
  });
  const remove = useAct({
    mutationFn: () => messagesApi.deleteTemplate(database.id, template.id, transactional ? template.key : undefined),
    onSuccess: () => {
      toast.success('Template deleted.');
      go({ open: null, on: null }, { replace: true, settled: true });
      void refresh();
    },
  });
  const html = now === 'html' || format === 'html';
  return (
    <div className="max-w-3xl space-y-4" data-testid="details-page">
      <ViewHeader back={template.name} backTo={{ on: null }} title="Details" meta={<span>{lastUsed(template)}</span>} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (form.key.trim() !== template.key && template.publishedVersion !== null) setSaving('key');
          else save.mutate();
        }}
      >
        <Card>
          <CardHeader>
            <CardTitle>Name and key</CardTitle>
            <CardDescription>They are no part of a version: a change holds at once, published or not.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Field label="Name">{(id) => <Input id={id} required maxLength={200} disabled={!canEdit} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />}</Field>
            <Field label="Key" hint={transactional ? 'What your code calls it. Requests that use the old key are refused from the moment you change it.' : 'What a program calls it.'}>
              {(id, hint) => <Input id={id} required maxLength={64} pattern="[a-z0-9][a-z0-9_\-]*" title="Lowercase letters, digits, - and _" spellCheck={false} className="font-mono" aria-describedby={hint} disabled={!canEdit} value={form.key} onChange={(event) => setForm({ ...form, key: event.target.value })} />}
            </Field>
            <Field label="Description">{(id) => <Textarea id={id} rows={2} className="min-h-0" maxLength={1000} disabled={!canEdit} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} />}</Field>
            <CopyField label="ID" value={template.id} />
            {saving === null ? <ActProblem error={save.error} /> : null}
            {canEdit ? (
              <Button type="submit" disabled={!changed || save.isPending}>
                Save
              </Button>
            ) : (
              <p className="text-[13px] text-muted-foreground">A Creator or Admin changes templates.</p>
            )}
          </CardContent>
        </Card>
      </form>
      {canEdit ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Format</CardTitle>
              <CardDescription>
                The same in every language. {html ? 'HTML is sent as written: no layout and no footer are added. ' : ''}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Field label="Written as">
                {(id) => (
                  <select id={id} className="select-native w-full" value={format} onChange={(event) => setFormat(event.target.value as Edition['format'])}>
                    {FORMATS.map((one) => (
                      <option key={one.value} value={one.value}>
                        {one.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Button variant="outline" disabled={format === now} onClick={() => setSaving('format')}>
                Change the format
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Delete this template</CardTitle>
              <CardDescription>{lastUsed(template)}. Its versions go with it.</CardDescription>
            </CardHeader>
            <CardContent>
              <Button variant="destructive-outline" onClick={() => setDeleting(true)}>
                <TrashIcon />
                Delete
              </Button>
            </CardContent>
          </Card>
        </>
      ) : null}
      <ConfirmDialog
        open={saving === 'key'}
        onOpenChange={(open) => !open && setSaving(null)}
        title={`Change the key ${template.key}?`}
        confirmLabel="Change the key"
        pendingLabel="Saving"
        pending={save.isPending}
        onConfirm={() => save.mutate()}
        description={
          <>
            <p>
              From now on it is <span className="font-mono text-foreground">{form.key.trim()}</span>, and requests that name <span className="font-mono text-foreground">{template.key}</span> are refused: their messages are not sent.
            </p>
            <p>{lastUsed(template)}. Requests that use the ID go on working: change your code to it first, and nothing is missed.</p>
          </>
        }
      >
        <ActProblem error={save.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={saving === 'format'}
        onOpenChange={(open) => !open && setSaving(null)}
        title="Change the format of the draft?"
        confirmLabel="Change the format"
        pendingLabel="Saving"
        pending={convert.isPending}
        onConfirm={() => convert.mutate()}
        description={<p>{(now === 'blocks' && format === 'text') || (now === 'text' && format === 'blocks') ? 'The words are kept in every language, and what the new format has no place for shows as text to clean up.' : 'The body is emptied in every language, since it cannot be read as the other. Subjects and preheaders stay.'} What is published stays as it is.</p>}
      >
        <ActProblem error={convert.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${template.name}?`}
        confirmLabel="Delete the template"
        {...(transactional ? { confirmText: template.key } : {})}
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={
          <>
            {transactional ? (
              <p>
                {lastUsed(template)}. Once it is deleted, requests that name <span className="font-mono text-foreground">{template.key}</span> are refused, and the messages they were for are not sent.
              </p>
            ) : (
              <p>What was copied from it stays.</p>
            )}
            <p>Messages sent, or waiting to leave, keep their content, and its report stays. There is no way back.</p>
          </>
        }
      >
        <ActProblem error={remove.error} />
      </ConfirmDialog>
      <AskBeforeLeaving when={canEdit && changed} lost="The name, the key or the description you typed is not saved." />
    </div>
  );
}
