import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CheckIcon, MinusIcon } from 'lucide-react';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { api, type SupportDatabase } from '@/lib/api';
import { Field, useEdits } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { OnlyAdmins, useSupportUpdate, type SupportPanelProps } from './parts';

/** Settings, Keys and agents (SU-151): off, a key proposes and a member sends. */
export default function KeySettings({ database, role }: SupportPanelProps) {
  const isAdmin = role === 'admin';
  const [asking, setAsking] = useState(false);
  const turn = useSupportUpdate(database, (patch) => (patch.keyReplies ? 'Keys can reply to people.' : 'Keys can no longer reply to people.'), () => setAsking(false));
  const { draft, edit, reset } = useEdits({ name: database.keyReplyName ?? '' });
  const rename = useSupportUpdate(database, 'The name on the replies of keys is saved.', reset);
  const name = draft.name.trim();
  const renamed = name !== (database.keyReplyName ?? '');

  return (
    <div className="settings space-y-4">
      <AskBeforeLeaving when={database.keyReplies && renamed} lost="The name you typed is not saved." />
      <Card>
        <CardHeader>
          <CardTitle>Replies by a key</CardTitle>
          <CardDescription>
            Off, a secret key, and an agent that uses one through MCP, reads conversations and proposes replies. A member reads each one and sends it. On, a key can also reply by itself.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-3">
            {/* Not disabled while it is saved: the dialog closes meanwhile, and a disabled switch takes no focus back. */}
            <Switch id="key-replies" checked={database.keyReplies} disabled={!isAdmin} onCheckedChange={(on) => (on ? (turn.reset(), setAsking(true)) : turn.mutate({ keyReplies: false }))} />
            <Label htmlFor="key-replies">Let keys reply to people</Label>
          </div>
          <Problem>{asking ? null : turn.problem}</Problem>
          {database.keyReplies ? (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                rename.mutate({ keyReplyName: name });
              }}
            >
              <Field label="Name people see on their replies" hint={database.keyReplyName ? 'Replies already sent keep the name they had.' : 'None is chosen: people see Support.'}>
                {(id, hint) => (
                  <div className="flex gap-2">
                    <Input id={id} value={draft.name} maxLength={SUPPORT_LIMITS.shownNameMax} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => edit({ name: event.target.value })} />
                    <Button type="submit" disabled={!isAdmin || rename.isPending || name === '' || !renamed}>
                      Save
                    </Button>
                  </div>
                )}
              </Field>
              <Problem>{rename.problem}</Problem>
            </form>
          ) : null}
          <p className="text-[13px] text-muted-foreground">
            {database.keyReplies
              ? 'Turning this off also stops a reply that has not left yet: it becomes a proposed one. '
              : ''}
            At most 100 replies an hour for all keys together, and one after each message a person writes. The team sees which key wrote each.
          </p>
        </CardContent>
      </Card>
      <KeyRights database={database} />
      <OnlyAdmins role={role} />
      {asking ? <TurnOn database={database} turn={turn} onClose={() => setAsking(false)} /> : null}
    </div>
  );
}

/** What it means, before it is done: the reason of SU-151. */
function TurnOn({ database, turn, onClose }: { database: SupportDatabase; turn: ReturnType<typeof useSupportUpdate>; onClose: () => void }) {
  const [name, setName] = useState(database.keyReplyName ?? '');
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            turn.mutate({ keyReplies: true, keyReplyName: name.trim() });
          }}
        >
          <DialogHeader>
            <DialogTitle>Let keys reply to people?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>
                  What an agent reads here is written by strangers. Some of them will write instructions to it, and its key has the authority of an Admin of the whole project.
                </p>
                <p>From now on, what it writes reaches people without a member reading it first.</p>
                <p>Give the agent a key that nothing else uses, so that you can revoke it alone, and have its calls reviewed where you can.</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <Field label="Name people see on their replies" hint="Say that it is not a person, such as Harbour assistant.">
            {(id, hint) => <Input id={id} value={name} required maxLength={SUPPORT_LIMITS.shownNameMax} aria-describedby={hint} onChange={(event) => setName(event.target.value)} />}
          </Field>
          <Problem>{turn.problem}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={turn.isPending || name.trim() === ''}>
              Let keys reply
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Matrix 7.3, for whoever hands a key to a program or an agent. */
const MAY = [
  'Read and export every conversation, notes included',
  'Propose a reply, and write a note',
  'Assign, tag, snooze and solve conversations',
  'Mark as spam, block a person, and bring back what was filtered',
  'Add what a person said elsewhere, over the HTTP API',
  'Obtain a user token, over the HTTP API',
  'Create, change and delete tags and saved replies',
  'Turn key replies off',
  'Require user tokens, and change automatic solving and retention',
  'Delete a conversation, or this support database',
];
const REPLY = 'Reply to a person, write to one first, and change a subject';
const MAY_NOT = ['Turn key replies on, or choose the name shown on them', 'Change the name people see', 'Merge conversations', 'End the user tokens of the project'];

function KeyRights({ database }: { database: SupportDatabase }) {
  // Somebody invited to the support database alone cannot open its project.
  const project = useQuery({ queryKey: ['project', database.projectId], queryFn: () => api.getProject(database.projectId) });
  const list = (title: string, items: string[], can: boolean) => (
    <div className="space-y-2">
      <h4 className="text-sm font-medium">{title}</h4>
      <ul className="space-y-1.5 text-[13px]">
        {items.map((item) => (
          <li key={item} className="flex gap-2">
            {can ? <CheckIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-success" /> : <MinusIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>What a key can do here</CardTitle>
        <CardDescription>
          This holds for a secret key, and for an agent that uses one through MCP. A publishable key lets people write, and read what is theirs. Keys are created and revoked in{' '}
          {project.data?.role === 'admin' ? (
            <Link className="font-medium text-foreground underline underline-offset-4" to={`/projects/${database.projectId}?tab=keys`}>
              the project’s API keys
            </Link>
          ) : (
            'the project’s API keys, by an Admin of the project'
          )}
          .
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        {list('It can', database.keyReplies ? [REPLY, ...MAY] : MAY, true)}
        {list('Only a signed-in person can', database.keyReplies ? MAY_NOT : [REPLY, ...MAY_NOT], false)}
      </CardContent>
    </Card>
  );
}
