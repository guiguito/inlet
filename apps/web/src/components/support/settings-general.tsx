import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError, type SupportDatabase } from '@/lib/api';
import { inboxApi } from '@/lib/support-inbox';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Field, LOST_DELETION, editsOf, errorText, isGone, useAct, useEdits } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving, SETTLED } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { languageName, pluralize } from '@/lib/format';
import { OnlyAdmins, canEdit, useSupportUpdate, type SupportPanelProps } from './parts';

/** SU-019, SU-140: what a switch proposes when it is turned on. */
const SOLVE_AFTER = 7;
const KEEP_MONTHS = 24;
/** SU-124. */
const TARGET_HOURS = 24;

/** A number that may be off, edited as a switch and a text. */
const asDraft = (value: number | null, proposed: number) => ({ on: value !== null, text: String(value ?? proposed) });
const asValue = ({ on, text }: { on: boolean; text: string }) => (on ? Number(text) : null);

/** Settings, General (SU-003, SU-004, SU-019, SU-034, SU-140). */
export default function GeneralSettings({ database, role }: SupportPanelProps) {
  const isAdmin = role === 'admin';
  const { min, max } = database.retentionBounds;
  const name = useEdits({ name: database.name });
  const rename = useSupportUpdate(database, 'Support database renamed.', name.reset);
  const storedFace = { publicName: database.publicName, defaultLanguage: database.defaultLanguage };
  const face = useEdits(storedFace);
  const saveFace = useSupportUpdate(database, 'What people see is saved.', face.reset);
  const tokens = useSupportUpdate(database, (patch) => (patch.userTokensRequired ? 'User tokens are required.' : 'User tokens are no longer required.'), () => setRequiring(false));
  const [requiring, setRequiring] = useState(false);
  const solving = useEdits(asDraft(database.autoSolveDays, SOLVE_AFTER));
  const saveSolving = useSupportUpdate(database, 'Automatic solving is saved.', solving.reset);
  const keeping = useEdits(asDraft(database.retentionMonths, Math.min(max, Math.max(min, KEEP_MONTHS))));
  const [shortening, setShortening] = useState(false);
  const saveKeeping = useSupportUpdate(database, 'Retention is saved.', () => {
    keeping.reset();
    setShortening(false);
  });

  const target = useEdits(asDraft(database.replyTargetHours, TARGET_HOURS));
  const saveTarget = useSupportUpdate(database, 'The reply target is saved.', target.reset);

  const rating = useSupportUpdate(database, (patch) => (patch.ratings ? 'Ratings are on.' : 'Ratings are off.'));

  const newName = name.draft.name.trim();
  const newFace = editsOf({ publicName: face.draft.publicName.trim(), defaultLanguage: face.draft.defaultLanguage.trim() }, storedFace);
  const days = asValue(solving.draft);
  const months = asValue(keeping.draft);
  const hours = asValue(target.draft);
  const dirty = { name: newName !== database.name, face: Object.keys(newFace).length > 0, solving: days !== database.autoSolveDays, keeping: months !== database.retentionMonths, target: hours !== database.replyTargetHours };
  const keepsLess = months !== null && months >= min && months <= max && months < (database.retentionMonths ?? Infinity);

  return (
    <div className="settings space-y-4">
      <AskBeforeLeaving when={Object.values(dirty).some(Boolean)} lost="What you changed in these settings is not saved." />
      <Card>
        <CardHeader>
          <CardTitle>Name</CardTitle>
          <CardDescription>For your team. The identifier never changes, so a connected application keeps working.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              rename.mutate({ name: newName });
            }}
          >
            <Input value={name.draft.name} maxLength={200} aria-label="Name" disabled={!canEdit(role)} onChange={(event) => name.edit({ name: event.target.value })} />
            <Button type="submit" disabled={!canEdit(role) || rename.isPending || newName === '' || !dirty.name}>
              Rename
            </Button>
          </form>
          <Problem>{rename.problem}</Problem>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Name and language for people</CardTitle>
          <CardDescription>What your team is called to the people who write, and the language of a saved reply that has none in theirs. Your app draws its own screens, and decides what they show.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              saveFace.mutate(newFace);
            }}
          >
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Name people see">
                {(id) => <Input id={id} value={face.draft.publicName} maxLength={200} disabled={!isAdmin} onChange={(event) => face.edit({ publicName: event.target.value })} />}
              </Field>
              <Field label="Default language" hint={languageName(face.draft.defaultLanguage) ?? 'A language code, such as en, fr or pt-BR.'}>
                {(id, hint) => (
                  <Input id={id} value={face.draft.defaultLanguage} maxLength={35} spellCheck={false} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => face.edit({ defaultLanguage: event.target.value })} />
                )}
              </Field>
            </div>
            <Problem>{saveFace.problem}</Problem>
            {/* SU-061: an acknowledgement that is on needs its text in the default language. */}
            {saveFace.error instanceof ApiError && saveFace.error.details.some(({ path }) => path === 'acknowledgements') ? (
              <p className="text-[13px]">
                It is written in{' '}
                <Link className="font-medium underline underline-offset-4" to="?tab=settings&panel=replies">
                  Settings, Replies
                </Link>
                .
              </p>
            ) : null}
            <Button type="submit" aria-label="Save what people see" disabled={!isAdmin || saveFace.isPending || !dirty.face || Object.values(newFace).includes('')}>
              Save
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>User tokens</CardTitle>
          <CardDescription>
            A user token is your backend’s word on who is signed in. With it, people find their conversations on every device, and nobody can pass for somebody else. Channels shows how to
            obtain one.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-start gap-3">
            {/* Not disabled while it is saved: the dialog closes meanwhile, and a disabled switch takes no focus back. `useAct` drops a second press. */}
            <Switch id="tokens-required" checked={database.userTokensRequired} disabled={!isAdmin} aria-describedby="tokens-required-hint" onCheckedChange={(on) => (on ? (tokens.reset(), setRequiring(true)) : tokens.mutate({ userTokensRequired: false }))} />
            <div className="space-y-1">
              <Label htmlFor="tokens-required">Refuse whoever has no user token</Label>
              <p id="tokens-required-hint" className="text-[13px] text-muted-foreground">
                It applies at once. A version of your app that sends no token can then neither write nor read answers, and people who are not signed in cannot write to you.
              </p>
            </div>
          </div>
          <Problem>{requiring ? null : tokens.problem}</Problem>
          <ConfirmDialog
            open={requiring}
            onOpenChange={(open) => (tokens.reset(), setRequiring(open))}
            title="Require user tokens?"
            confirmLabel="Require user tokens"
            pendingLabel="Saving"
            pending={tokens.isPending}
            onConfirm={() => tokens.mutate({ userTokensRequired: true })}
            description={
              <>
                <p>Every version of your app that sends no user token is cut off at once: its people can neither write to you nor read your answers until they update it.</p>
                <p>People who are not signed in cannot write to you either. Conversations are kept, and you can turn this off again.</p>
              </>
            }
          >
            <Problem>{tokens.problem}</Problem>
          </ConfirmDialog>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Automatic solving</CardTitle>
          <CardDescription>When your team has answered and the person says nothing more, the conversation can become solved after some days. Nothing is sent to them, and their next message opens it again. A snoozed one is left as it is.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              saveSolving.mutate({ autoSolveDays: days });
            }}
          >
            <div className="flex items-center gap-3">
              <Switch id="auto-solve" checked={solving.draft.on} disabled={!isAdmin} onCheckedChange={(on) => solving.edit({ on })} />
              <Label htmlFor="auto-solve">Solve them after some days</Label>
            </div>
            {solving.draft.on ? (
              <Field label="Days without an answer" hint="1 to 90" className="w-52">
                {(id, hint) => <Input id={id} type="number" inputMode="numeric" min={1} max={90} step={1} value={solving.draft.text} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => solving.edit({ text: event.target.value })} />}
              </Field>
            ) : null}
            <Problem>{saveSolving.problem}</Problem>
            <Button type="submit" aria-label="Save automatic solving" disabled={!isAdmin || saveSolving.isPending || !dirty.solving || (solving.draft.on && solving.draft.text.trim() === '')}>
              Save
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Reply target</CardTitle>
          <CardDescription>
            How long somebody may wait for an answer. A longer wait is marked Late, comes first in To answer and is announced once. Nights and weekends count, and a snoozed conversation is left
            alone. Those that have waited longer already are announced together, in one message.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              saveTarget.mutate({ replyTargetHours: hours });
            }}
          >
            <div className="flex items-center gap-3">
              <Switch id="reply-target" checked={target.draft.on} disabled={!isAdmin} onCheckedChange={(on) => target.edit({ on })} />
              <Label htmlFor="reply-target">Mark conversations Late</Label>
            </div>
            {target.draft.on ? (
              <Field label="Hours somebody may wait" hint="1 to 168" className="w-52">
                {(id, hint) => <Input id={id} type="number" inputMode="numeric" min={1} max={168} step={1} value={target.draft.text} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => target.edit({ text: event.target.value })} />}
              </Field>
            ) : null}
            <Problem>{saveTarget.problem}</Problem>
            {isAdmin ? (
              <Button type="submit" aria-label="Save the reply target" disabled={saveTarget.isPending || !dirty.target || (target.draft.on && target.draft.text.trim() === '')}>
                Save
              </Button>
            ) : null}
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Ratings</CardTitle>
          <CardDescription>
            When your team solves a conversation, the person is asked “Did this solve your problem?”, with Yes, No and a comment if they wish: in your app, and at the foot of the email that solved
            it. A No opens the conversation again. One that is solved by itself asks nothing.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-3">
            {/* Not disabled while it is saved, so that it keeps the focus. `useAct` drops a second press. */}
            <Switch id="ratings" checked={database.ratings} disabled={!isAdmin} onCheckedChange={(on) => rating.mutate({ ratings: on })} />
            <Label htmlFor="ratings">Ask whether it solved their problem</Label>
          </div>
          <Problem>{rating.problem}</Problem>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Retention</CardTitle>
          <CardDescription>How long a conversation is kept once nothing more is written in it. One that waits for your team is never deleted.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (keepsLess) setShortening(true);
              else saveKeeping.mutate({ retentionMonths: months });
            }}
          >
            <div className="flex items-center gap-3">
              <Switch id="retention" checked={keeping.draft.on} disabled={!isAdmin} onCheckedChange={(on) => keeping.edit({ on })} />
              <Label htmlFor="retention">Delete old conversations</Label>
            </div>
            {keeping.draft.on ? (
              <Field label="Months without anything new" hint={`${min} to ${max} on this deployment`} className="w-60">
                {(id, hint) => <Input id={id} type="number" inputMode="numeric" min={min} max={max} step={1} value={keeping.draft.text} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => keeping.edit({ text: event.target.value })} />}
              </Field>
            ) : (
              <p className="text-[13px] text-muted-foreground">Conversations are kept without limit.</p>
            )}
            <Problem>{shortening ? null : saveKeeping.problem}</Problem>
            <Button type="submit" aria-label="Save retention" disabled={!isAdmin || saveKeeping.isPending || !dirty.keeping || (keeping.draft.on && keeping.draft.text.trim() === '')}>
              Save
            </Button>
          </form>
          <ConfirmDialog
            open={shortening}
            onOpenChange={(open) => (saveKeeping.reset(), setShortening(open))}
            title="Keep less?"
            confirmLabel="Shorten and delete"
            pendingLabel="Saving"
            pending={saveKeeping.isPending}
            onConfirm={() => saveKeeping.mutate({ retentionMonths: months })}
            description={
              <>
                <p>
                  Conversations with nothing new for {pluralize(months ?? 0, 'month')} are deleted from the next hour on, for good, with their images. People can no longer read them in the application.
                </p>
                <p>Those that wait for your team stay.</p>
              </>
            }
          >
            <Problem>{saveKeeping.problem}</Problem>
          </ConfirmDialog>
        </CardContent>
      </Card>

      {role === 'creator' ? <p className="text-[13px] text-muted-foreground">You can rename it. Only an Admin can change the rest.</p> : <OnlyAdmins role={role} />}
      {isAdmin ? <DeletePanel database={database} /> : null}
    </div>
  );
}

/** SU-004: what goes, what the export leaves out, and what people lose. */
function DeletePanel({ database }: { database: SupportDatabase }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const impact = useQuery({ queryKey: ['support-deletion-impact', database.id], queryFn: () => api.supportDeletionImpact(database.id), enabled: open, gcTime: 0 });
  // Somebody invited to the support database alone cannot open its project.
  const project = useQuery({ queryKey: ['project', database.projectId], queryFn: () => api.getProject(database.projectId) });
  const remove = useAct({
    mutationFn: () => api.deleteSupportDatabase(database.id, database.name),
    onSuccess: () => done(),
    onError: async (error) => {
      if (await isGone(error, () => api.getSupportDatabase(database.id))) await done();
    },
  });
  const done = async () => {
    await queryClient.invalidateQueries({ queryKey: ['support-databases', database.projectId] });
    toast.success('Support database deleted.');
    await navigate(project.data ? `/projects/${database.projectId}` : '/', { replace: true, state: SETTLED });
  };
  const exported = (format: 'csv' | 'json', words: string) => (
    <a className="font-medium text-foreground underline underline-offset-4" href={inboxApi.exportHref(database.id, format)} download>
      {words}
    </a>
  );
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this support database</CardTitle>
        <CardDescription>Its conversations go with it, and people can no longer read theirs in the application.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => remove.isBusy() || (remove.reset(), setOpen(next))}
          title={`Delete ${database.name}?`}
          confirmText={database.name}
          blocked={!impact.data}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          description={
            impact.data ? (
              <>
                <p>
                  This deletes <strong className="numeric text-foreground">{pluralize(impact.data.conversations, 'conversation')}</strong> and{' '}
                  <strong className="numeric text-foreground">{pluralize(impact.data.attachments, 'attachment')}</strong>.
                  {impact.data.waitingForTeam > 0 ? <strong className="numeric text-foreground"> {pluralize(impact.data.waitingForTeam, 'waits', 'wait')} for your team.</strong> : null}
                </p>
                <p>{impact.data.notice}</p>
                {impact.data.addresses.length > 0 ? (
                  <p className="break-words text-foreground">Its support {impact.data.addresses.length === 1 ? 'address, to which a mailbox' : 'addresses, to which mailboxes'} may forward: {new Intl.ListFormat('en').format(impact.data.addresses)}.</p>
                ) : null}
                <p>
                  Before deleting, export the conversations {exported('json', 'as JSON')}, with every message, or {exported('csv', 'as CSV')}, one row each. Neither has what is in Filtered.
                </p>
              </>
            ) : impact.error ? (
              <p>{errorText(impact.error, 'What would be deleted could not be read.')}</p>
            ) : (
              <p>Working out what would be deleted.</p>
            )
          }
        >
          <Problem>{remove.error ? errorText(remove.error, LOST_DELETION) : null}</Problem>
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}
