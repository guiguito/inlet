import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { messagesApi, type MediaDetail } from '@/lib/email-messages';
import { formatBytes, formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, CopyLine } from './delivery-parts';
import { AltField, Picture, PUBLIC_WARNING } from './media-parts';
import { Failed, Field, peopleKey, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';

/** One file of the library (EM-432): what it is called, where it is used, and what deleting it takes away. */
export function MediaPage({ mediaId }: { mediaId: string }) {
  const { database } = usePeople();
  const file = useQuery({ queryKey: peopleKey(database.id, 'file', mediaId), queryFn: () => messagesApi.file(database.id, mediaId) });
  if (file.isLoading) return <Skeleton className="h-96" />;
  if (!file.data) {
    const gone = file.error instanceof ApiError && file.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Templates and media" title={gone ? 'No such file' : 'This file could not be read'} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={file.error} retry={file.refetch} />}
      </div>
    );
  }
  return <FilePage key={file.data.id} file={file.data} />;
}

function FilePage({ file }: { file: MediaDetail }) {
  const { database, canEdit } = usePeople();
  const { go, to } = usePlace();
  const refresh = useRefresh();
  const [name, setName] = useState(file.filename);
  const [alt, setAlt] = useState(file.alternativeText);
  const [deleting, setDeleting] = useState(false);
  const changed = name.trim() !== file.filename || alt.trim() !== file.alternativeText;
  const save = useAct({
    mutationFn: () => messagesApi.changeFile(database.id, file.id, { filename: name.trim(), alternativeText: alt.trim() }),
    onSuccess: async (saved) => {
      setName(saved.filename);
      setAlt(saved.alternativeText);
      await refresh();
      toast.success('Saved.');
    },
  });
  const remove = useAct({
    mutationFn: () => messagesApi.deleteFile(database.id, file.id, file.sent ? file.filename : undefined),
    onSuccess: () => {
      toast.success('File deleted.');
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    },
  });
  const link = (use: MediaDetail['usedIn'][number]) => (use.kind === 'list' ? to({ tab: 'people', panel: 'lists', open: use.id, on: 'confirmation' }) : use.kind === 'campaign' || use.kind === 'issue' ? to({ panel: use.kind === 'issue' ? 'newsletters' : 'campaigns', open: use.id, on: null }) : to({ open: use.id, on: null }));
  return (
    <div className="space-y-5" data-testid="media-page">
      <ViewHeader
        back="Templates and media"
        title={file.filename}
        meta={
          <span className="numeric">
            {file.width} × {file.height}, {formatBytes(file.bytes)}. Added {formatDateTime(file.createdAt)}
          </span>
        }
        actions={
          canEdit ? (
            <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
              <TrashIcon />
              Delete
            </Button>
          ) : undefined
        }
      />
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
        <Picture src={file.url} alt={file.alternativeText} className="h-80 w-full" />
        <div className="min-w-0 space-y-5">
          <Card>
            <CardContent className="pt-5">
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  save.mutate();
                }}
              >
                <Field label="Name">{(id) => <Input id={id} required maxLength={200} disabled={!canEdit} value={name} onChange={(event) => setName(event.target.value)} />}</Field>
                <AltField value={alt} onChange={setAlt} disabled={!canEdit} />
                <p className="text-[13px] text-muted-foreground">It is proposed where the picture is added next. A message that shows it already keeps the text written there.</p>
                <ActProblem error={save.error} />
                {canEdit ? (
                  <Button type="submit" disabled={!changed || save.isPending}>
                    Save
                  </Button>
                ) : null}
                <AskBeforeLeaving when={canEdit && changed} lost="The name or the alternative text you typed is not saved." />
              </form>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Its address</CardTitle>
              <CardDescription>{PUBLIC_WARNING}</CardDescription>
            </CardHeader>
            <CardContent>
              <CopyLine label="the address of the file" value={file.url} />
            </CardContent>
          </Card>
          <Card data-testid="media-uses">
            <CardHeader>
              <CardTitle>Where it is used</CardTitle>
              <CardDescription>{file.sent ? 'Messages already sent show it.' : 'No message sent from a template shows it. One whose content came with its request is not searched.'}</CardDescription>
            </CardHeader>
            <CardContent>
              {file.usedIn.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nowhere now.</p>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {file.usedIn.map((use, index) => (
                    <li key={index} className="break-words">
                      <Link className="font-medium underline-offset-4 hover:underline" to={link(use)}>
                        {use.name}
                      </Link>{' '}
                      <span className="text-muted-foreground">
                        {use.kind === 'list' ? 'confirmation message, ' : ''}
                        {use.where}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${file.filename}?`}
        confirmLabel="Delete the file"
        {...(file.sent ? { confirmText: file.filename } : {})}
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={
          <>
            {file.warning ? <p className="text-destructive">{file.warning}</p> : <p>Its address stops working at once. Somebody’s mail program may keep a copy.</p>}
            {file.usedIn.length > 0 ? <p>It is used in {[...new Set(file.usedIn.map((use) => use.name))].join(', ')}, where nothing will show in its place.</p> : null}
          </>
        }
      >
        <ActProblem error={remove.error} />
      </ConfirmDialog>
    </div>
  );
}
