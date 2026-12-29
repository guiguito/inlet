import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PencilIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SUPPORT_LIMITS, TAG_COLORS, type TagColor } from '@inlet/shared/support-core';
import { api, type SupportDatabase, type SupportSavedReply, type SupportTag } from '@/lib/api';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Failed, Field, errorText, focusNext, useAct, useDirty, useEdits, usePlace, useUnsaved, useWayBack, type Unsaved } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { languageName, pluralize } from '@/lib/format';
import { TAG_COLOR, OnlyAdmins, TagDot, canEdit, type SupportPanelProps } from './parts';
import { SavedReplyEditor } from './saved-reply-editor';
import { Acknowledgement, CommonSignature, Delay, OwnSignature } from './settings-by-email';

const useTags = (databaseId: string) => useQuery({ queryKey: ['support-tags', databaseId], queryFn: () => api.listSupportTags(databaseId) });
const useSavedReplies = (databaseId: string) => useQuery({ queryKey: ['support-saved-replies', databaseId], queryFn: () => api.listSupportSavedReplies(databaseId) });

/** Settings, Replies (SU-061, SU-065, SU-083, SU-086, SU-087): one's own name and signature, the saved replies, the tags, and what goes with a reply by email. */
export default function RepliesSettings({ database, role }: SupportPanelProps) {
  const { open } = usePlace();
  const tags = useTags(database.id);
  const replies = useSavedReplies(database.id);
  const shown = useQuery({ queryKey: ['support-shown-name', database.id], queryFn: () => api.getSupportShownName(database.id), enabled: canEdit(role) });
  const [dirty, unsaved] = useUnsaved();
  useWayBack();

  if (open === 'new-reply' ? canEdit(role) : open?.startsWith('srp_')) {
    const failed = tags.error ?? replies.error;
    if (failed && !(tags.data && replies.data)) return <Failed error={failed} retry={() => Promise.all([tags.refetch(), replies.refetch()])} />;
    if (!tags.data || !replies.data) return <Skeleton className="h-64" />;
    const reply = replies.data.find(({ id }) => id === open);
    // One deleted by a colleague leads back to the list.
    if (reply || open === 'new-reply') return <SavedReplyEditor key={open} database={database} role={role} reply={reply ?? null} tags={tags.data} agent={shown.data?.shownName ?? 'Support'} />;
  }
  return (
    <div className="settings space-y-4">
      <AskBeforeLeaving when={dirty} lost="What you changed in these settings is not saved." />
      {canEdit(role) ? (
        shown.error && !shown.data ? (
          <Failed error={shown.error} retry={shown.refetch} />
        ) : shown.data ? (
          <>
            <OwnName database={database} stored={shown.data.shownName} unsaved={unsaved} />
            <OwnSignature database={database} stored={shown.data.signature ?? ''} unsaved={unsaved} />
          </>
        ) : (
          <Skeleton className="h-32" />
        )
      ) : null}
      <CommonSignature database={database} isAdmin={role === 'admin'} unsaved={unsaved} />
      <Card>
        <CardHeader>
          <CardTitle>Saved replies</CardTitle>
          <CardDescription>What your team often answers, in as many languages as you need. Whoever inserts one reads it before it is sent.</CardDescription>
          {canEdit(role) ? <NewReplyLink /> : null}
        </CardHeader>
        <CardContent>
          {replies.error && !replies.data ? (
            <Failed error={replies.error} retry={replies.refetch} />
          ) : !replies.data ? (
            <Skeleton className="h-16" />
          ) : replies.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">No saved replies yet.</p>
          ) : (
            <SavedReplies replies={replies.data} tags={tags.data ?? []} />
          )}
        </CardContent>
      </Card>
      <Tags database={database} editable={canEdit(role)} tags={tags} />
      <Delay database={database} isAdmin={role === 'admin'} unsaved={unsaved} />
      <Acknowledgement database={database} isAdmin={role === 'admin'} unsaved={unsaved} />
      {role === 'creator' ? <p className="text-[13px] text-muted-foreground">Only an Admin can change the common signature, the delay and the acknowledgement.</p> : <OnlyAdmins role={role} />}
    </div>
  );
}

function NewReplyLink() {
  const { go } = usePlace();
  return (
    <Button variant="outline" size="sm" className="mt-2 self-start" onClick={() => go({ open: 'new-reply' })}>
      <PlusIcon />
      New saved reply
    </Button>
  );
}

/** SU-083. A member's address is never shown, and until they choose a name, neither is one. */
function OwnName({ database, stored, unsaved }: { database: SupportDatabase; stored: string; unsaved: Unsaved }) {
  const queryClient = useQueryClient();
  const { draft, edit, reset } = useEdits({ name: stored });
  const save = useAct({
    mutationFn: (name: string) => api.setSupportShownName(database.id, name || null),
    onSuccess: (saved) => {
      queryClient.setQueryData(['support-shown-name', database.id], saved);
      reset();
      toast.success(`People now see ${saved.shownName} on your replies.`);
    },
  });
  const name = draft.name.trim();
  useDirty(unsaved, 'name', name !== stored);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your name</CardTitle>
        <CardDescription>Yours alone, and for this support database. Your address and your account’s name are never shown to people.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(name);
          }}
        >
          <Field label="Your name for the people you answer" hint="Leave it empty to be shown as Support. Replies you have sent keep the name they had.">
            {(id, hint) => (
              <div className="flex gap-2">
                <Input id={id} value={draft.name} maxLength={SUPPORT_LIMITS.shownNameMax} aria-describedby={hint} onChange={(event) => edit({ name: event.target.value })} />
                <Button type="submit" aria-label="Save your name" disabled={save.isPending || name === stored}>
                  Save
                </Button>
              </div>
            )}
          </Field>
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
        </form>
      </CardContent>
    </Card>
  );
}

function SavedReplies({ replies, tags }: { replies: SupportSavedReply[]; tags: SupportTag[] }) {
  const { to } = usePlace();
  const words = new Intl.ListFormat('en');
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Shortcut</TableHead>
          <TableHead>Languages</TableHead>
          <TableHead className="hidden sm:table-cell">Tags</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {replies.map((reply) => (
          <TableRow key={reply.id}>
            <TableCell>
              <Link to={to({ open: reply.id })} className="font-medium underline-offset-4 hover:underline">
                {reply.name}
              </Link>
            </TableCell>
            <TableCell className="font-mono text-xs">{reply.shortcut}</TableCell>
            <TableCell className="text-muted-foreground">{words.format(Object.keys(reply.texts).map((code) => languageName(code) ?? code))}</TableCell>
            <TableCell className="hidden text-muted-foreground sm:table-cell">{tags.filter(({ id }) => reply.tagIds.includes(id)).map(({ name }) => name).join(', ')}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function Tags({ database, editable, tags }: { database: SupportDatabase; editable: boolean; tags: ReturnType<typeof useTags> }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<SupportTag | 'new' | null>(null);
  const [deleting, setDeleting] = useState<SupportTag | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: ['support-tags', database.id] }), queryClient.invalidateQueries({ queryKey: ['support-saved-replies', database.id] })]);
  const remove = useAct({
    mutationFn: (tag: SupportTag) => api.deleteSupportTag(database.id, tag.id),
    onSuccess: async (_, tag) => {
      await refresh();
      setDeleting(null);
      focusNext(add);
      toast.success(`The tag ${tag.name} is deleted.`);
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tags</CardTitle>
        <CardDescription>To sort conversations. People never see them. Putting a new name on a conversation creates the tag too.</CardDescription>
        {editable ? (
          <Button ref={add} variant="outline" size="sm" className="mt-2 self-start" onClick={() => setEditing('new')}>
            <PlusIcon />
            New tag
          </Button>
        ) : null}
      </CardHeader>
      <CardContent>
        {tags.error && !tags.data ? (
          <Failed error={tags.error} retry={tags.refetch} />
        ) : !tags.data ? (
          <Skeleton className="h-16" />
        ) : tags.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No tags yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Conversations</TableHead>
                {editable ? (
                  <TableHead className="w-20">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {tags.data.map((tag) => (
                <TableRow key={tag.id}>
                  <TableCell>
                    <span className="flex items-center gap-2 font-medium">
                      <TagDot color={tag.color} />
                      <span className="break-words">{tag.name}</span>
                    </span>
                  </TableCell>
                  <TableCell className="numeric text-right">{tag.conversations.toLocaleString()}</TableCell>
                  {editable ? (
                    <TableCell className="whitespace-nowrap text-right">
                      <Button variant="ghost" size="icon-sm" aria-label={`Edit the tag ${tag.name}`} onClick={() => setEditing(tag)}>
                        <PencilIcon />
                      </Button>
                      <Button variant="ghost" size="icon-sm" aria-label={`Delete the tag ${tag.name}`} onClick={() => setDeleting(tag)}>
                        <TrashIcon />
                      </Button>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      {editing ? <TagDialog database={database} tag={editing === 'new' ? null : editing} next={TAG_COLORS[(tags.data?.length ?? 0) % TAG_COLORS.length]!} onClose={() => setEditing(null)} onSaved={refresh} /> : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={() => (remove.reset(), setDeleting(null))}
        title={`Delete the tag ${deleting?.name ?? ''}?`}
        pending={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
        description={
          <p>
            It is taken from <strong className="numeric text-foreground">{pluralize(deleting?.conversations ?? 0, 'conversation')}</strong>, those in Filtered included, and from every saved reply that applies it. It cannot be
            brought back.
          </p>
        }
      >
        <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
      </ConfirmDialog>
    </Card>
  );
}

function TagDialog({ database, tag, next, onClose, onSaved }: { database: SupportDatabase; tag: SupportTag | null; next: TagColor; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const [name, setName] = useState(tag?.name ?? '');
  const [color, setColor] = useState<TagColor>(tag?.color ?? next);
  const save = useAct({
    mutationFn: () => api.saveSupportTag(database.id, { name: name.trim(), color }, tag?.id),
    onSuccess: async () => {
      await onSaved();
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>{tag ? `Edit ${tag.name}` : 'New tag'}</DialogTitle>
            <DialogDescription>{tag ? 'It changes everywhere at once.' : 'Its name is unique, whatever its case.'}</DialogDescription>
          </DialogHeader>
          <Field label="Name">{(id) => <Input id={id} value={name} autoFocus required maxLength={SUPPORT_LIMITS.tagNameMax} onChange={(event) => setName(event.target.value)} />}</Field>
          <div className="space-y-2">
            <p className="text-sm font-medium">Colour</p>
            <RadioGroup aria-label="Colour" className="grid grid-cols-2 gap-2 sm:grid-cols-4" value={color} onValueChange={(value) => setColor(value as TagColor)}>
              {TAG_COLORS.map((one) => (
                <div key={one} className="flex items-center gap-2">
                  <RadioGroupItem id={`tag-${one}`} value={one} />
                  <Label htmlFor={`tag-${one}`} className="flex items-center gap-1.5">
                    <TagDot color={one} />
                    {TAG_COLOR[one].word}
                  </Label>
                </div>
              ))}
            </RadioGroup>
          </div>
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || name.trim() === ''}>
              {tag ? 'Save' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
