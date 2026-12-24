import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { BanIcon, FileTextIcon, ImageIcon, MailOpenIcon, SendIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { loadsRemote } from '@/lib/email-frame';
import { messagesApi, type MessageDetail } from '@/lib/email-messages';
import { formatBytes, formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyField } from '@/components/copy-field';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, Note, STREAM_WORDS, useConnections } from './delivery-parts';
import { MessageStateWords } from './message-log';
import { calledLanguage, EVENT_WORDS, inWords, KIND_WORDS, MESSAGE_STATES, useActorName, useTemplates, waitText } from './message-words';
import { Failed, Field, peopleKey, useAct, useLists, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { Heads, MessageView } from './preview';

/** One message (EM-091 to EM-094): where it stands, what happened to it, and what it said, for whoever presses to read it. */

const ON_ITS_WAY = ['pending', 'queued', 'sending', 'accepted'];

export function MessagePage({ messageId }: { messageId: string }) {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const refresh = useRefresh();
  const templates = useTemplates();
  const connections = useConnections();
  const [asking, setAsking] = useState<'cancel' | 'resend' | 'template' | null>(null);
  const message = useQuery({
    queryKey: peopleKey(database.id, 'message', messageId),
    queryFn: () => messagesApi.message(database.id, messageId),
    // Followed while something is still to come.
    refetchInterval: (query) => (query.state.data && ON_ITS_WAY.includes(query.state.data.state) ? 2_000 : false),
  });
  const cancel = useAct({
    mutationFn: () => messagesApi.cancel(database.id, messageId),
    onSuccess: () => {
      setAsking(null);
      toast.success('Canceled. It will not leave.');
    },
    // It may have left meanwhile: what the page says is read again either way.
    onSettled: () => void refresh(),
  });
  if (message.isLoading) return <Skeleton className="h-96" />;
  if (!message.data) {
    const gone = message.error instanceof ApiError && message.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Log" title={gone ? 'No such message' : 'This message could not be read'} />
        {gone ? <EmptyState title="It was deleted with its email database’s retention, or never existed" /> : <Failed error={message.error} retry={message.refetch} />}
      </div>
    );
  }
  const { data } = message;
  // A test may leave for real; anything else that is marked so went to the test connection.
  const simulated = data.test && (!['test', 'diagnostic'].includes(data.sendingKind) || connections.data?.find(({ id }) => id === data.connectionId)?.test === true);
  const explains = simulated && ['accepted', 'delivered', 'bounced'].includes(data.state) ? 'The test connection answered in the place of a mail provider. It delivers nothing: nobody received this.' : MESSAGE_STATES[data.state].explains;
  const cancelable = data.state === 'pending' || data.state === 'queued';
  const kept = data.sendingKind === 'transactional' && data.contentRemovedAt === null && data.storeContent && !data.recipientDeleted;
  const resendable = kept && !cancelable && data.state !== 'sending';
  const template = templates.data?.templates.find(({ id }) => id === data.templateId);
  return (
    <div className="space-y-5" data-testid="message-page">
      <ViewHeader
        back="Log"
        title={data.to ?? (data.recipientDeleted ? 'A deleted contact' : 'No address')}
        meta={
          <>
            <span className="text-foreground" dir="auto">
              {data.subject ?? (data.storeContent ? 'Content deleted' : 'Content not kept')}
            </span>
            {data.critical ? <Badge variant="outline">Critical</Badge> : null}
            {data.sendingKind === 'test' || data.sendingKind === 'diagnostic' ? <Badge variant="outline">Test: no report counts it</Badge> : data.test ? <Badge variant="outline">On the test connection</Badge> : null}
          </>
        }
        actions={
          canEdit ? (
            <>
              {cancelable ? (
                <Button size="sm" variant="destructive-outline" onClick={() => setAsking('cancel')}>
                  <BanIcon />
                  Cancel it
                </Button>
              ) : null}
              {resendable ? (
                <Button size="sm" variant="outline" onClick={() => setAsking('resend')}>
                  <SendIcon />
                  Send again
                </Button>
              ) : null}
              {template ? (
                <Button size="sm" variant="outline" asChild>
                  <Link to={to({ panel: 'templates', open: template.id })}>
                    <FileTextIcon />
                    Open its template
                  </Link>
                </Button>
              ) : kept && data.templateId === null ? (
                <Button size="sm" variant="outline" onClick={() => setAsking('template')}>
                  <FileTextIcon />
                  Save as a template
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      />
      <Card>
        <CardContent className="space-y-2 pt-5 text-sm" role="status">
          <div className="text-base font-medium" data-testid="message-state">
            <MessageStateWords message={{ ...data, waitingFor: null }} />
          </div>
          <p className="max-w-[84ch] text-muted-foreground">{explains}</p>
          {data.waitingFor ? (
            <p className="max-w-[84ch]" data-testid="waiting-for">
              It waits: {waitText(data.waitingFor)}.
            </p>
          ) : null}
          {data.state === 'bounced' && !simulated ? <p>{data.events.some((event) => event.bounceClass === 'hard') ? 'For good: Inlet writes to this address no more.' : 'For now: a later message may arrive.'}</p> : null}
          {data.diagnostic ? (
            <div className="space-y-1">
              <p className="text-[13px] text-muted-foreground">In the provider’s words</p>
              {/* Written outside the team: text, whatever it holds. */}
              <pre tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-rail px-3 py-2 font-mono text-[12.5px]" data-testid="diagnostic">
                {data.diagnostic}
              </pre>
            </div>
          ) : null}
        </CardContent>
      </Card>
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-5">
          <Content message={data} />
        </div>
        <div className="min-w-0 space-y-5">
          <Timeline message={data} />
          <About message={data} />
        </div>
      </div>
      <ConfirmDialog open={asking === 'cancel'} onOpenChange={(open) => !open && setAsking(null)} title="Cancel this message?" confirmLabel="Cancel the message" cancelLabel="Leave it" pendingLabel="Canceling" pending={cancel.isPending} onConfirm={() => cancel.mutate()} description={<p>{data.to ?? 'The person'} will not receive it. There is no way back, but you can write another.</p>}>
        <ActProblem error={cancel.error} />
      </ConfirmDialog>
      {asking === 'resend' ? <Resend message={data} onClose={() => setAsking(null)} /> : null}
      {asking === 'template' ? <SaveAsTemplate messageId={data.id} onClose={() => setAsking(null)} /> : null}
    </div>
  );
}

/** EM-422, of a message whose content came with its request. */
function SaveAsTemplate({ messageId, onClose }: { messageId: string; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const [name, setName] = useState('');
  const save = useAct({
    mutationFn: () => messagesApi.createTemplate(database.id, { name: name.trim(), fromMessageId: messageId }),
    onSuccess: ({ id }) => {
      onClose();
      go({ panel: 'templates', open: id });
      void refresh();
      toast.success('Template created. Nothing is sent before you publish it.');
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save this message as a template</DialogTitle>
          <DialogDescription>What your code wrote is copied, in each language it gave. The values of this person are not: each becomes an expected value, without an example of theirs.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Note>A name or an order number that your code wrote in the text itself is copied with it, and stays in the template once this message is deleted. Look for one before you publish.</Note>
          <Field label="Name" hint="For your team. Its key is made from it, and you can change both.">
            {(id, hint) => <Input id={id} required autoFocus maxLength={200} aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
          </Field>
          <ActProblem error={save.error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || name.trim() === ''}>
              {save.isPending ? 'Creating' : 'Create the template'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** EM-093: a new message that names the first. One whose outcome is unknown may have arrived: that is said, and agreed to. */
function Resend({ message, onClose }: { message: MessageDetail; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  // One dialog, one message, however often its button is pressed after an answer that was lost.
  const key = useRef(crypto.randomUUID());
  const twice = message.state === 'unknown';
  const resend = useAct({
    mutationFn: () => messagesApi.resend(database.id, message.id, key.current, twice),
    onSuccess: ({ id }) => {
      onClose();
      go({ open: id });
      void refresh();
      toast.success('Sent again, as a new message.');
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={twice ? 'Send it again, though it may have arrived?' : 'Send this message again?'}
      confirmLabel={twice ? 'Send it, they may receive it twice' : 'Send it again'}
      pendingLabel="Sending"
      pending={resend.isPending}
      onConfirm={() => resend.mutate()}
      description={
        <>
          {twice ? <p className="text-destructive">Nobody knows whether the first one left. If it did, {message.to ?? 'the person'} receives it twice.</p> : null}
          <p>The same content goes to {message.to ?? 'the same address'}, as a new message. {['delivered', 'accepted'].includes(message.state) ? 'They received the first one, or are about to.' : ''}</p>
        </>
      }
    >
      <ActProblem error={resend.error} />
    </ConfirmDialog>
  );
}

function Timeline({ message }: { message: MessageDetail }) {
  const entries: { at: string; what: ReactNode; more?: string | null }[] = [
    { at: message.createdAt, what: 'Written' },
    ...message.events.map((event) => ({
      at: event.occurredAt,
      what: (
        <>
          {EVENT_WORDS[event.type] ?? inWords(event.type)}
          {event.bounceClass ? (event.bounceClass === 'hard' ? ', for good' : event.bounceClass === 'soft' ? ', for now' : `, ${event.bounceClass}`) : ''}
          {event.count > 1 ? `, ${event.count.toLocaleString()} times` : ''}
          {event.machine ? ', by a machine' : ''}
        </>
      ),
      more: event.diagnostic,
    })),
    ...(['skipped', 'canceled', 'unknown'].includes(message.state) || (message.state === 'failed' && !message.events.some(({ type }) => type === 'failed')) ? [{ at: message.stateAt, what: MESSAGE_STATES[message.state].words }] : []),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return (
    <Card data-testid="message-timeline">
      <CardHeader>
        <CardTitle>What happened</CardTitle>
        <CardDescription>
          {message.attempts === 0 ? 'Not handed to the provider yet.' : `Handed to the provider ${message.attempts === 1 ? 'once' : `${message.attempts} times`}.`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-3 border-l pl-4 text-sm">
          {entries.map((entry, index) => (
            <li key={index} className="space-y-0.5">
              <p>{entry.what}</p>
              <time dateTime={entry.at} className="numeric block text-[13px] text-muted-foreground">
                {new Date(entry.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })}
              </time>
              {entry.more ? <p className="break-words font-mono text-xs text-muted-foreground">{entry.more}</p> : null}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function About({ message }: { message: MessageDetail }) {
  const { to } = usePlace();
  const actorName = useActorName();
  const templates = useTemplates();
  const lists = useLists();
  const connections = useConnections();
  const link = 'font-medium underline-offset-4 hover:underline';
  const template = templates.data?.templates.find(({ id }) => id === message.templateId);
  const list = message.sendingKind === 'confirmation' ? lists.data?.find(({ id }) => id === message.sendingId) : undefined;
  const connection = connections.data?.find(({ id }) => id === message.connectionId);
  const rows: [string, ReactNode][] = [
    [
      'Sent for',
      template ? (
        <Link className={link} to={to({ panel: 'templates', open: template.id })}>
          {template.name}, version {message.templateVersion}
        </Link>
      ) : list ? (
        <Link className={link} to={to({ tab: 'people', panel: 'lists', open: list.id })}>
          Confirming {list.name}
        </Link>
      ) : message.templateId ? (
        `A deleted template, version ${message.templateVersion}`
      ) : message.sendingKind === 'transactional' ? (
        'Content given with the request'
      ) : (
        (KIND_WORDS[message.sendingKind] ?? message.sendingKind)
      ),
    ],
    [
      'Contact',
      message.contactId ? (
        <Link className={link} to={to({ tab: 'people', panel: 'contacts', open: message.contactId })} data-testid="message-contact">
          Open the contact
        </Link>
      ) : message.recipientDeleted ? (
        'Deleted since'
      ) : (
        'Not a contact'
      ),
    ],
    ['Name', message.recipientName],
    ['Language', message.language ? calledLanguage(message.language) : null],
    ['Stream', STREAM_WORDS[message.stream].name],
    [
      'Connection',
      connection ? (
        <Link className={link} to={to({ tab: 'delivery', panel: 'connections', open: connection.id })}>
          {connection.name}
        </Link>
      ) : null,
    ],
    ['Labels', message.labels.length > 0 ? message.labels.join(', ') : null],
    ['Leaves on', message.scheduledAt ? formatDateTime(message.scheduledAt) : null],
    ['Asked by', message.causedBy ? actorName(message.causedBy) : null],
    [
      'Sends again',
      message.resendOf ? (
        <Link className={link} to={to({ open: message.resendOf })}>
          The first message
        </Link>
      ) : null,
    ],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>About it</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          {rows
            .filter(([, value]) => value)
            .map(([name, value]) => (
              <div key={name} className="contents">
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="break-words">{value}</dd>
              </div>
            ))}
        </dl>
        {message.attachments.length > 0 ? (
          <div className="space-y-1 text-sm">
            <p className="text-muted-foreground">Attachments</p>
            <ul>
              {message.attachments.map((file, index) => (
                <li key={index} className="break-words">
                  {file.filename} <span className="numeric text-muted-foreground">{formatBytes(file.bytes)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <CopyField label="Message ID" value={message.id} />
        {message.providerMessageId ? <CopyField label="Provider’s ID" value={message.providerMessageId} /> : null}
      </CardContent>
    </Card>
  );
}

/** EM-092, EM-094: read on a press, shown in a frame that runs nothing, and that loads nothing until asked. */
function Content({ message }: { message: MessageDetail }) {
  const { database } = usePeople();
  const [open, setOpen] = useState(false);
  const [remote, setRemote] = useState(false);
  const kept = message.storeContent && message.contentRemovedAt === null;
  const content = useQuery({ queryKey: peopleKey(database.id, 'message-content', message.id), queryFn: () => messagesApi.messageContent(database.id, message.id), enabled: open && kept, staleTime: 60_000, gcTime: 0 });
  const shown = content.data?.content;
  const removedAt = message.contentRemovedAt ?? content.data?.removedAt ?? null;
  return (
    <Card data-testid="message-content">
      <CardHeader>
        <CardTitle>What it said</CardTitle>
        <CardDescription>
          {!message.storeContent
            ? 'Its request asked not to keep it, as for a message that holds a secret. It cannot be read, nor sent again.'
            : removedAt
              ? `Its content was deleted on ${formatDateTime(removedAt)}. What happened to it stays.`
              : 'This is somebody’s mail. Open it only if you need to.'}
        </CardDescription>
      </CardHeader>
      {kept && !removedAt ? (
        <CardContent className="space-y-4">
          {!open ? (
            <Button variant="outline" onClick={() => setOpen(true)}>
              <MailOpenIcon />
              Open the message
            </Button>
          ) : content.isLoading ? (
            <Skeleton className="h-96" />
          ) : content.error ? (
            <Failed error={content.error} retry={content.refetch} />
          ) : shown ? (
            <>
              <Heads message={shown} />
              {!remote && shown.html !== null && loadsRemote(shown.html) ? (
                <Note
                  tone="plain"
                  action={
                    <Button size="sm" variant="outline" onClick={() => setRemote(true)}>
                      <ImageIcon />
                      Load the pictures
                    </Button>
                  }
                >
                  <p>Its pictures are on other servers and are not loaded. Loading them tells those servers that somebody looked, and may count as an opening.</p>
                </Note>
              ) : null}
              <MessageView message={shown} remote={remote} title="The message as it was sent" />
              <p className="text-[13px] text-muted-foreground">Links do not open from here, and those that confirm or unsubscribe in the person’s place lead nowhere.</p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">There is nothing left of it.</p>
          )}
        </CardContent>
      ) : null}
    </Card>
  );
}
