import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { SendIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Content } from '@inlet/shared/email';
import type { EmailList } from '@/lib/email';
import { messagesApi, type Confirmation, type ListMessage } from '@/lib/email-messages';
import { formatDateTime } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Beside, CheckList, ContentEditor, type Target } from './content-editor';
import { ActProblem, Note } from './delivery-parts';
import { AskDraft, Conflict, differences, SaveStateLine, useDraft } from './draft';
import { HeldNote } from './held';
import { calledLanguage } from './message-words';
import { Preview, ReaderChoice, Switcher, type Reader } from './preview';
import { Failed, peopleKey, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { SendTestDialog } from './send-test';
import { ChecksCard } from './template';

const WHICH = {
  confirmation: { title: 'Confirmation message', the: 'the confirmation message', lost: 'With these mistakes, nobody could confirm.' },
  welcome: { title: 'Welcome message', the: 'the welcome message', lost: 'With these mistakes, it could not be sent.' },
} as const satisfies Record<ListMessage, object>;

/** The message that asks people to confirm that they want to be on a list, or the one that welcomes them (EM-464, EM-465, EM-454), in the editor of templates. */
export default function ConfirmationPage({ list, which }: { list: EmailList; which: ListMessage }) {
  const { database } = usePeople();
  const message = useQuery({ queryKey: peopleKey(database.id, which, list.id), queryFn: () => messagesApi.listMessage(database.id, list.id, which), gcTime: 0 });
  if (message.isLoading) return <Skeleton className="h-96" />;
  if (!message.data) {
    return (
      <div className="space-y-5">
        <ViewHeader back={list.name} backTo={{ on: null }} title={WHICH[which].title} />
        <Failed error={message.error} retry={message.refetch} />
      </div>
    );
  }
  return <Editor list={list} which={which} first={message.data} />;
}

const LINK = /\{\{\s*confirm_url\s*\}\}/;

function Editor({ list, which, first }: { list: EmailList; which: ListMessage; first: Confirmation }) {
  const asks = which === 'confirmation';
  const { title, the, lost } = WHICH[which];
  /** What the compiler and the checks take it for: a welcome is marketing, under its list. */
  const kind = asks ? ('confirmation' as const) : ('marketing' as const);
  const { database, canEdit, isAdmin } = usePeople();
  const { to } = usePlace();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const held = (answer: Confirmation) => {
    queryClient.setQueryData(peopleKey(database.id, which, list.id), answer);
    return answer;
  };
  const draft = useDraft<Content, Confirmation>({
    first,
    valueOf: ({ content }) => content,
    save: (content, revision) => messagesApi.saveListMessage(database.id, list.id, which, { content, revision }).then(held),
    read: () => messagesApi.listMessage(database.id, list.id, which),
  });
  const { value: content, saved } = draft;
  const [language, setLanguage] = useState(() => (Object.hasOwn(first.content, database.defaultLanguage) ? database.defaultLanguage : Object.keys(first.content)[0]!));
  const [target, setTarget] = useState<Target | null>(null);
  const [side, setSide] = useState<'preview' | 'beside'>('preview');
  const [reader, setReader] = useState<Reader>({ kind: 'sample' });
  const [asking, setAsking] = useState<'publish' | 'test' | 'inlet' | null>(null);
  const ask = useMemo(() => ({ content, kind, language, listId: list.id }), [content, kind, language, list.id]);

  const publish = useAct({
    mutationFn: () => messagesApi.publishListMessage(database.id, list.id, which, saved.revision),
    onSuccess: (answer) => {
      draft.adopt(held(answer), false);
      setAsking(null);
      void refresh();
      toast.success(asks || list.welcomeOn ? `Whoever joins ${list.name} receives this from now on.` : 'Published. Nobody receives it until you switch it on, on the page of the list.');
    },
  });
  const back = useAct({
    mutationFn: () => messagesApi.saveListMessage(database.id, list.id, which, { content: null, revision: saved.revision }),
    onSuccess: (answer) => {
      draft.adopt(held(answer), true);
      setLanguage(database.defaultLanguage);
      setAsking(null);
    },
  });
  const unsaved = draft.state !== 'saved';
  const nobody = !asks ? [] : Object.entries(content).filter(([, edition]) => !LINK.test(JSON.stringify(edition)));
  const words = saved.publishedAt === null ? 'People receive Inlet’s own words. Yours have never been published.' : saved.hasUnpublishedChanges || unsaved ? `Published ${formatDateTime(saved.publishedAt)}, with changes since` : `Published ${formatDateTime(saved.publishedAt)}`;
  const theirDefault = content[database.defaultLanguage];

  return (
    <div className="space-y-5" data-testid="confirmation-page">
      <ViewHeader
        back={list.name}
        backTo={{ on: null }}
        title={title}
        meta={
          <>
            <span>{!saved.ownWords && !unsaved ? 'Inlet’s own words, in 18 languages. Change one, and they are yours.' : words}</span>
            {canEdit ? <SaveStateLine draft={draft} /> : null}
          </>
        }
        actions={
          canEdit ? (
            <>
              {saved.ownWords ? (
                <Button variant="outline" size="sm" onClick={() => void draft.flush().then((done) => done && setAsking('inlet'))}>
                  Use Inlet’s words
                </Button>
              ) : null}
              <Button variant="outline" size="sm" onClick={() => setAsking('test')}>
                <SendIcon />
                Send a test
              </Button>
              <Button size="sm" disabled={draft.state === 'conflict' || (!unsaved && !saved.hasUnpublishedChanges && !saved.updateAvailable)} onClick={() => void draft.flush().then((done) => done && setAsking('publish'))}>
                Publish
              </Button>
            </>
          ) : undefined
        }
      />
      {draft.theirs ? <Conflict what="this message" changes={() => differences({ content: draft.theirs!.content }, { content })} onTheirs={() => draft.adopt(draft.theirs!, true)} onOurs={draft.replaceTheirs} /> : null}
      <HeldNote listId={list.id} />
      {asks ? null : (
        <Note tone="plain">
          <p className="font-medium">{list.welcomeOn ? 'It is on.' : 'It is off: nobody receives it.'}</p>
          <p>It is sent once, when somebody becomes a subscriber by themselves: once confirmed, where the list asks for that. An import, a batch or a bulk action sends none unless a person asks for it. {list.welcomeOn ? 'You switch it off' : 'You switch it on'} on the page of the list.</p>
        </Note>
      )}
      {list.doubleOptIn || !asks ? null : (
        <Note tone="plain">
          <p>
            {list.name} does not ask for a confirmation: people are subscribed at once. This message goes only to somebody who had left and is asked to come back, or to those you ask in a bulk action.
          </p>
        </Note>
      )}
      {saved.updateAvailable && !unsaved ? (
        <Note tone="plain">
          <p>The brand or the sender has changed since it was published. Publish again to take the change up.</p>
        </Note>
      ) : null}
      {nobody.length > 0 ? (
        <Note tone="bad">
          <p>
            Without a link to <code className="font-mono text-[12.5px]">{'{{confirm_url}}'}</code> nobody can confirm. It is missing in {nobody.map(([code]) => calledLanguage(code)).slice(0, 5).join(', ')}.
          </p>
        </Note>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <ContentEditor
          key={draft.generation}
          content={content}
          onChange={draft.change}
          language={Object.hasOwn(content, language) ? language : database.defaultLanguage}
          onLanguage={setLanguage}
          defaultLanguage={database.defaultLanguage}
          kind={kind}
          values={[]}
          checks={saved.checks}
          disabled={!canEdit}
          target={target}
        />
        <div className="min-w-0 space-y-5 xl:sticky xl:top-[4.25rem]">
          <Card>
            <CardContent className="space-y-4 pt-5">
              {language !== database.defaultLanguage && theirDefault ? <Switcher label="Beside the editor" options={[{ value: 'preview', label: 'Preview' }, { value: 'beside', label: `The ${calledLanguage(database.defaultLanguage)} one` }]} value={side} onChange={setSide} /> : null}
              {side === 'beside' && language !== database.defaultLanguage && theirDefault ? (
                <Beside edition={theirDefault} language={database.defaultLanguage} />
              ) : (
                <>
                  <ReaderChoice reader={reader} onChange={setReader} />
                  <Preview ask={ask} reader={reader} />
                </>
              )}
            </CardContent>
          </Card>
          <ChecksCard checks={saved.checks} stale={unsaved} content={content} kind={kind} onGo={(place) => (setLanguage(place.language), setTarget({ ...place }))} />
          {canEdit && !database.keySending ? (
            <p className="text-[13px] text-muted-foreground">
              A key or an agent can write this draft, and only a person can publish it while{' '}
              <Link className="font-medium underline underline-offset-4" to={to({ tab: 'settings', panel: 'keys', open: null, on: null })}>
                key sending
              </Link>{' '}
              is off{isAdmin ? '' : ', which an Admin decides'}.
            </p>
          ) : null}
        </div>
      </div>
      <Dialog open={asking === 'publish'} onOpenChange={(open) => !open && setAsking(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{saved.sendable ? `Publish ${the}?` : 'It cannot be published yet'}</DialogTitle>
            <DialogDescription>
              {saved.sendable
                ? `${asks || list.welcomeOn ? 'From now on' : 'Once it is switched on'}, whoever joins ${list.name} receives ${saved.ownWords ? 'your words' : 'Inlet’s own words'}, with the brand and the sender of the list as they are now. Messages already sent keep theirs${asks ? ', and their links go on working' : ''}.`
                : `${lost} Your draft is kept, and people go on receiving what is published.`}
            </DialogDescription>
          </DialogHeader>
          {saved.sendable ? null : <CheckList checks={saved.checks.filter(({ status }) => status === 'failure')} />}
          <ActProblem error={publish.error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAsking(null)}>
              {saved.sendable ? 'Cancel' : 'Back to the draft'}
            </Button>
            {saved.sendable ? (
              <Button disabled={publish.isPending} onClick={() => publish.mutate()}>
                Publish
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={asking === 'inlet'}
        onOpenChange={(open) => !open && setAsking(null)}
        title="Go back to Inlet’s words?"
        confirmLabel="Use Inlet’s words"
        pendingLabel="Changing"
        pending={back.isPending}
        onConfirm={() => back.mutate()}
        description={<p>Your draft is lost, in every language. What is published stays until you publish again.</p>}
      >
        <ActProblem error={back.error} />
      </ConfirmDialog>
      {asking === 'test' ? <SendTestDialog content={content} kind={kind} language={language} reader={reader} values={{}} onClose={() => setAsking(null)} /> : null}
      <AskDraft draft={draft} when={canEdit && unsaved} />
    </div>
  );
}
