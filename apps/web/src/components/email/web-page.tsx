import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ExternalLinkIcon, GlobeIcon } from 'lucide-react';
import { toast } from 'sonner';
import { issueSlugSchema, type Content } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { sameText } from '@/lib/email-blocks';
import { hasStarted, isInDoubt, isOver, type Sending, sendingsApi } from '@/lib/email-sendings';
import { newslettersApi, type Newsletter, type WebPage } from '@/lib/email-newsletters';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { CheckList, ContentEditor, mistakesOf, type Target } from './content-editor';
import { ActProblem, CopyLine, Note, State } from './delivery-parts';
import { Conflict, differences } from './draft';
import { calledLanguage } from './message-words';
import { Failed, Field, focusNext, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';
import { PagesPreview } from './newsletter-preview';
import { BothTimes, useSending, useSendingWritten } from './sending-parts';

/** The page of an issue on the web (EM-466, EM-467, EM-470, EM-472, EM-476): who can open it, at what address, and what it shows. */

type Act = (revision: number) => Promise<Sending>;
/** Whether it is done, of an issue read again. */
type Done = (now: Sending) => boolean;
const HOLDS = 'Readers may hold this address, so it stays as it is.';

export function WebPageCard({ sending, newsletter, content = sending.draft.content, through, blocked = false }: { sending: Sending; newsletter: Newsletter; /** What is on screen, when it is being written. */ content?: Content; /** An act on the draft that is open, after what is typed is saved. Null when that could not be. */ through?: (act: Act, done: Done) => Promise<Sending | null>; blocked?: boolean }) {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const written = useSendingWritten();
  const id = useId();
  const [asking, setAsking] = useState<'publish' | 'address' | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const page = sending.issue!;
  const { slug, address, onWeb, publishedAt, correctedAt, removedAt } = page;
  /** Of one that nobody writes any more: without an answer, or after a colleague's save, the page shows how it is now. */
  const alone = async (act: Act, done: Done): Promise<Sending> => {
    try {
      return await act(sending.revision);
    } catch (error) {
      const now = isInDoubt(error) ? await sendingsApi.read(database.id, sending.id).catch(() => null) : null;
      if (!now || now.revision <= sending.revision) throw error;
      void written(now);
      if (done(now)) return now;
      throw error;
    }
  };
  const change = useAct<Sending | null, { act: Act; done: Done; said: string }>({
    mutationFn: ({ act, done }) => (through ?? alone)(act, done),
    onSuccess: (now, { said }) => {
      if (now === null) return;
      void written(now);
      toast.success(said);
      setAsking(null);
      focusNext(button);
    },
  });
  const title = (
    <CardHeader>
      <CardTitle className="flex items-center gap-2">
        <GlobeIcon aria-hidden="true" className="size-4 text-muted-foreground" />
        Its page on the web
      </CardTitle>
      <CardDescription>{removedAt ? 'It was deleted, and its report is kept.' : slug === null ? 'Of an issue that follows another.' : 'In the archive and the feed of the newsletter. “View in browser”, in a message, opens the edition its reader received, whatever is chosen here.'}</CardDescription>
    </CardHeader>
  );
  if (removedAt || slug === null || address === null) {
    return (
      <Card data-testid="web-page">
        {title}
        <CardContent className="text-sm">
          {removedAt ? <p>It was taken out of the archive on <BothTimes at={removedAt} timezone={page.timezone} />. Its page answers 404.</p> : <p>It has no page of its own: its readers open that of the issue it follows.</p>}
        </CardContent>
      </Card>
    );
  }
  const { archive, reader } = newsletter.pages;
  const closed = !archive ? 'archive' : !reader ? 'reader' : null;
  const begun = hasStarted(sending) || isOver(sending);
  // EM-470: until somebody may hold it, which the server knows of a private one too.
  const free = !page.addressFixed;
  const html = Object.entries(content).filter(([, edition]) => edition.format === 'html').map(([language]) => calledLanguage(language));
  // The page itself, on the host that is open: where a member is signed in. The public address may be of another one.
  const here = `/n/${newsletter.slug}/${slug}`;
  const busy = change.isPending || blocked;
  const accepted = sending.waves.reduce((sum, { figures }) => sum + figures.accepted, 0);
  return (
    <Card data-testid="web-page">
      {title}
      <CardContent className="space-y-4 text-sm">
        <div className="space-y-1.5" role="status">
          {!page.public ? (
            <State tone="paused">Private. Its page answers 404. Whoever receives it opens their own copy from the message.</State>
          ) : onWeb && closed ? (
            <State tone="warn">It is public, and its page answers 404 all the same: the {closed} is off in the settings of the newsletter.</State>
          ) : onWeb ? (
            <State tone="good">Anybody can read it{publishedAt ? <>, since <BothTimes at={publishedAt} timezone={page.timezone} /></> : null}.</State>
          ) : (
            <State tone="waiting">{begun ? (accepted > 0 ? `Nobody can open it${isOver(sending) ? '' : ' yet'}: it ${isOver(sending) ? 'left' : 'leaves'} through the test connection, which delivers to nobody.` : `Nobody can open it${isOver(sending) ? ': none of its messages was accepted' : ' yet: no message of it was accepted so far'}.`) : `Nobody can open it yet. Its page opens with the first message that leaves${closed ? `, once the ${closed} of the newsletter is on` : ''}.`}</State>
          )}
          {correctedAt ? <p>Corrected on <BothTimes at={correctedAt} timezone={page.timezone} />. The page says the day.</p> : null}
          {onWeb && !begun ? <p>What you write here does not change its page. Once the issue is sent, the page shows what was sent.</p> : null}
        </div>
        <div className="max-w-2xl space-y-1.5">
          <CopyLine value={address} label="the address of its page" />
          <p className="text-[13px] text-muted-foreground">{free ? 'You can change the address until the issue is published or sent. Then it stays, since readers may hold it.' : HOLDS}</p>
        </div>
        {html.length > 0 ? (
          <Note tone="plain">
            <p>
              Its {html.join(' and ')} edition is your own HTML. The page shows it without the layout you gave it: its words, pictures, links and tables, in the look of the newsletter. “View in browser” shows it as you wrote it.
            </p>
          </Note>
        ) : null}
        <div className="flex items-start gap-3">
          <Switch id={id} checked={page.public} disabled={!canEdit || busy} aria-describedby={`${id}-hint`} onCheckedChange={(on) => change.mutate({ act: (revision) => sendingsApi.save(database.id, sending.id, { revision, public: on }), done: ({ issue }) => issue?.public === on, said: on ? 'Public.' : 'Private. Its page answers 404.' })} />
          <div className="space-y-1">
            <Label htmlFor={id}>Public</Label>
            <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
              Off, it is in neither the archive nor the feed. It changes at once, before or after it is sent.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <a href={here} target="_blank" rel="noreferrer">
              <ExternalLinkIcon />
              {onWeb && !closed ? 'Open its page' : 'See it as a preview'}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </Button>
          {canEdit && onWeb ? (
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ on: 'page' })}>Correct its page</Link>
            </Button>
          ) : null}
          {canEdit && free ? (
            <Button ref={button} size="sm" variant="outline" disabled={busy} onClick={() => (change.reset(), setAsking('address'))}>
              Change the address
            </Button>
          ) : null}
          {canEdit && !onWeb && page.public && !begun ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => (change.reset(), setAsking('publish'))}>
              Publish it on the web
            </Button>
          ) : null}
        </div>
        {!onWeb || closed ? <p className="text-[13px] text-muted-foreground">Only members of your team who are signed in see the preview, and it is not counted.</p> : null}
        {asking ? null : <ActProblem error={change.error} lost="No answer came. The page shows how it is now: look before you press again." />}
      </CardContent>
      <ConfirmDialog
        open={asking === 'publish'}
        onOpenChange={(open) => !open && !change.isPending && setAsking(null)}
        title="Publish it on the web alone?"
        harmless
        confirmLabel="Publish the page"
        pendingLabel="Publishing"
        pending={change.isPending}
        onConfirm={() => change.mutate({ act: (revision) => newslettersApi.publishOnWeb(database.id, sending.id, revision), done: ({ issue }) => issue?.onWeb === true, said: 'Anybody can read it now. No message left.' })}
        description={
          <>
            <p>Anybody can read it at once, as it is written{sending.state === 'scheduled' ? ' in the scheduled version' : ' now'}, in the archive and the feed. No message leaves, and you can still send it afterwards.</p>
            <p>Its address cannot change any more: {address}</p>
            {closed ? <p className="font-medium text-foreground">The {closed} is off in the settings of the newsletter, so nobody can open it until that is on.</p> : null}
          </>
        }
      >
        <ActProblem error={change.error} lost="No answer came. Close this: the page shows whether it is public." />
      </ConfirmDialog>
      {asking === 'address' ? <AddressDialog slug={slug} before={address.slice(0, address.length - slug.length)} pending={change.isPending} error={change.error} onUse={(next) => change.mutate({ act: (revision) => sendingsApi.save(database.id, sending.id, { revision, slug: next }), done: ({ issue }) => issue?.slug === next, said: 'Its address is changed.' })} onClose={() => setAsking(null)} /> : null}
    </Card>
  );
}

function AddressDialog({ slug, before, pending, error, onUse, onClose }: { slug: string; before: string; pending: boolean; error: unknown; onUse: (slug: string) => void; onClose: () => void }) {
  const [typed, setTyped] = useState(slug);
  const read = issueSlugSchema.safeParse(typed.trim());
  const taken = error instanceof ApiError && error.code === 'name_conflict';
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change the address of its page</DialogTitle>
          <DialogDescription>You can until the issue is published or sent. Nobody holds the present one yet.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (read.success) onUse(read.data);
          }}
        >
          <Field label="Address of its page" hint={read.success ? <span className="break-all">{before}{read.data}</span> : <span className="text-destructive">{read.error.issues[0]!.message}</span>}>
            {(id, hint) => <Input id={id} className="font-mono" autoComplete="off" spellCheck={false} maxLength={64} aria-describedby={hint} aria-invalid={!read.success} value={typed} onChange={(event) => setTyped(event.target.value)} />}
          </Field>
          {taken ? <p role="alert" className="text-[13px] text-destructive">Another issue of this newsletter has this address. Choose another one.</p> : <ActProblem error={error} lost="No answer came. Close this: the page shows the address it has." />}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !read.success || typed.trim() === slug}>
              Use this address
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- Correcting it (EM-472) -----------------------------------------------------------------------------

/** Public as soon as it is pressed, so it never saves itself. It begins with what the page says now, corrections included. */
export function CorrectionPage({ issueId, newsletter }: { issueId: string; newsletter: Newsletter }) {
  const { database, canEdit } = usePeople();
  const sending = useSending(issueId);
  // As it is when this opens: it is not replaced under whoever is writing.
  const page = useQuery({ queryKey: ['email-web-page', database.id, issueId], queryFn: () => newslettersApi.webPage(database.id, issueId), gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false });
  if (page.isLoading || sending.isLoading) return <Skeleton className="h-96" />;
  if (!page.data || !sending.data || !canEdit) {
    return (
      <div className="space-y-5">
        <ViewHeader back={sending.data?.name ?? 'The issue'} backTo={{ on: null }} title="Correct its page" />
        {!canEdit ? <p className="text-sm">A Creator or Admin corrects the page of an issue.</p> : <Failed error={page.error ?? sending.error} retry={page.refetch} />}
      </div>
    );
  }
  return <Correction sending={sending.data} newsletter={newsletter} first={page.data} />;
}

type Correcting = Pick<WebPage, 'title' | 'content'>;
const correcting = ({ title, content }: WebPage): Correcting => ({ title, content });
const same = (a: Correcting, b: Correcting) => sameText([a.title, a.content], [b.title, b.content]);

function Correction({ sending, newsletter, first }: { sending: Sending; newsletter: Newsletter; first: WebPage }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const written = useSendingWritten();
  const [base, setBase] = useState(first);
  const [value, setValue] = useState(() => correcting(first));
  const [theirs, setTheirs] = useState<WebPage | null>(null);
  const [generation, setGeneration] = useState(0);
  const { defaultLanguage } = newsletter;
  const [language, setLanguage] = useState(() => (Object.hasOwn(first.content, defaultLanguage) ? defaultLanguage : Object.keys(first.content)[0]!));
  const changed = !same(value, base);
  /** As it is on screen when an answer comes. */
  const onScreen = useRef(value);
  onScreen.current = value;
  const here = useRef(true);
  useEffect(() => ((here.current = true), () => void (here.current = false)), []);
  const leaving = useRef(false);
  /** What was typed while the page was being corrected. */
  const [since, setSince] = useState(false);
  const save = useAct<Sending, { revision: number; sent: Correcting }>({
    onMutate: () => setSince(false),
    mutationFn: async ({ revision, sent }) => {
      const correction = { title: sent.title.trim(), content: sent.content };
      try {
        return await newslettersApi.correct(database.id, sending.id, { revision, ...correction });
      } catch (error) {
        if (!isInDoubt(error)) throw error;
        const stale = error instanceof ApiError && error.code === 'stale_revision';
        // A lost answer may be that of a correction that was made.
        const now = await newslettersApi.webPage(database.id, sending.id).catch(() => null);
        if (now && same(correcting(now), correction)) return sendingsApi.read(database.id, sending.id);
        if (now && stale && same(correcting(now), base)) {
          // The issue was saved, or sent on, and nobody touched its page.
          setBase(now);
          return newslettersApi.correct(database.id, sending.id, { revision: now.revision, ...correction });
        }
        if (now && stale) setTheirs(now);
        throw error;
      }
    },
    onSuccess: (now, { sent }) => {
      void written(now);
      // Left meanwhile, for another page.
      if (!here.current) return;
      const whole = same(onScreen.current, sent);
      if (whole) toast.success('The page is corrected. What was sent stays as it was.');
      // Asked about leaving meanwhile, one goes on by itself to where one was going, as nothing is left to lose.
      if (whole && !leaving.current) return go({ on: null }, { settled: true });
      setBase({ ...base, ...sent, revision: now.revision });
      setSince(!whole);
    },
  });
  /** An edition needs a subject, which the page shows nowhere in the default language: the title, where a draft has none yet. */
  const own = sending.draft.content[defaultLanguage];
  const ofIssue: Correcting = { title: sending.name, content: own && own.subject.trim() === '' ? { ...sending.draft.content, [defaultLanguage]: { ...own, subject: sending.name } } : sending.draft.content };
  const differs = !same(ofIssue, value);
  /** What stood here before the words of the issue took its place. */
  const [aside, setAside] = useState<Correcting | null>(null);
  // EM-407: where the mistakes are, as the preview or the correction itself was refused for them.
  const [unshown, setUnshown] = useState<unknown>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const refused = mistakesOf(save.error);
  const checks = refused.length > 0 ? refused : mistakesOf(unshown);
  const put = (next: Correcting) => (setValue(next), setGeneration(generation + 1), setLanguage(Object.hasOwn(next.content, language) ? language : (Object.keys(next.content)[0] ?? defaultLanguage)));
  return (
    <div className="space-y-5" data-testid="correction">
      <ViewHeader
        back={sending.name}
        backTo={{ on: null }}
        title="Correct its page"
        meta={<span>The page, the archive and the feed change at once, and the page says the day. The messages that were sent stay as they were.</span>}
      />
      {theirs ? (
        <Conflict
          what="this page"
          changes={() => differences(correcting(theirs), value)}
          onTheirs={() => (setBase(theirs), put(correcting(theirs)), setTheirs(null), save.reset())}
          onOurs={() => (setBase(theirs), setTheirs(null), save.mutate({ revision: theirs.revision, sent: value }))}
        />
      ) : null}
      <div key={generation} className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(24rem,0.8fr)]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardContent className="space-y-4 pt-5">
              <Field label="Title of the page" hint={Object.keys(value.content).length > 1 ? `In ${calledLanguage(defaultLanguage)}. Each other language has a title of its own.` : undefined}>
                {(id, hint) => <Input id={id} dir="auto" maxLength={200} aria-describedby={hint} value={value.title} onChange={(event) => setValue({ ...value, title: event.target.value })} />}
              </Field>
              {aside && !differs ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
                  <p className="min-w-0 flex-1 basis-60 text-muted-foreground">These are the words of the issue. What was here before is not lost.</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => (put(aside), setAside(null))}>
                    Put back what was here
                  </Button>
                </div>
              ) : differs ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
                  <p className="min-w-0 flex-1 basis-60 text-muted-foreground">The issue itself says something else than what is here.</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => (setAside(value), put(ofIssue))}>
                    Take the words of the issue
                  </Button>
                </div>
              ) : null}
            </CardContent>
          </Card>
          <ContentEditor content={value.content} onChange={(next) => (setValue((before) => ({ ...before, content: next(before.content) })), refused.length > 0 && save.reset())} language={language} onLanguage={setLanguage} defaultLanguage={defaultLanguage} kind="marketing" values={[]} checks={checks} disabled={false} target={target} page />
          <div className="sticky bottom-0 z-10 -mx-1 space-y-2 border-t bg-background px-1 py-3">
            {refused.length > 0 ? <CheckList checks={refused} onGo={(place) => (setLanguage(place.language), setTarget({ ...place }))} /> : null}
            {theirs || refused.length > 0 ? null : <ActProblem error={save.error} lost="No answer came, so the page may be corrected already. Check your connection, then press again: that changes nothing twice." />}
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={!changed || value.title.trim() === '' || save.isPending || theirs !== null} onClick={() => save.mutate({ revision: base.revision, sent: value })}>
                {save.isPending ? 'One moment' : 'Correct the page'}
              </Button>
              <span role="status" data-testid="correction-state" className="text-[13px] text-muted-foreground">{value.title.trim() === '' ? 'The page needs a title.' : save.isPending ? '' : !changed ? 'Nothing is changed' : since ? 'The page is corrected. What you typed since is not public yet.' : 'Not public yet'}</span>
            </div>
          </div>
        </div>
        <div className="min-w-0 xl:sticky xl:top-[4.25rem] xl:max-h-[calc(100vh-5.25rem)] xl:overflow-y-auto xl:[--frame-room:max(16rem,calc(100vh-22rem))]">
          <Card>
            <CardHeader>
              <CardTitle>What readers will see</CardTitle>
              <CardDescription>{changed ? 'The page as it will be once you correct it.' : 'The page as it is now.'}</CardDescription>
            </CardHeader>
            <CardContent>
              <PagesPreview newsletterId={newsletter.id} ask={{ what: 'reader', language, issueId: sending.id, ...(changed ? { correction: { title: value.title.trim() || base.title, content: value.content } } : {}) }} revision={base.revision} title="Preview of its page" onRefused={setUnshown} onGo={(place) => (setLanguage(place.language), setTarget({ ...place }))} />
            </CardContent>
          </Card>
        </div>
      </div>
      <AskBeforeLeaving when={changed} lost={save.isPending ? 'The page is being corrected with what you typed before you pressed. Stay to see that it is: what you typed since is lost.' : 'The page is not corrected yet, and what you typed is lost.'} leaving={leaving} />
    </div>
  );
}
