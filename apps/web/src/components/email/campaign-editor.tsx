import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClockIcon, SendIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Content, SendingDraft } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { deliveryApi } from '@/lib/email-delivery';
import { contentOfB, hasStarted, isOver, sendingsApi, type Sending } from '@/lib/email-sendings';
import { formatRelative } from '@/lib/format';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { AudienceCountCard, AudienceField, useAudience } from './audience-field';
import { CampaignActs, CampaignHeader, Why } from './campaign-acts';
import { Beside, CheckList, ContentEditor, type Target } from './content-editor';
import { ActProblem, Note, useSenders } from './delivery-parts';
import { Conflict, differences, SaveStateLine, useDraft } from './draft';
import { GoalField, HoldoutField } from './goal-field';
import { calledLanguage, useActorName } from './message-words';
import { errorText, Field, peopleKey, Toggle, useAct, usePeople, usePlace, useRefresh } from './parts';
import { PlanField } from './plan-field';
import { Preview, ReaderChoice, Switcher, type Reader } from './preview';
import { SendDialog, type SendAct } from './send-dialog';
import { SendTestDialog } from './send-test';
import { KeptInput, NumberInput, sendingKey, useMaySend, usePreviewOf } from './sending-parts';
import { useBrands } from './templates';
import { TestField } from './test-field';

/** A campaign as it is written (EM-600 to EM-606, EM-405): who, what, and how it leaves. It saves itself, and nothing leaves from here but through the dialog. */

type Value = Omit<SendingDraft, 'public'>;
const valueOf = ({ draft: { public: _, ...rest } }: Sending): Value => rest;
type Setter = (patch: Partial<Value> | ((before: Value) => Partial<Value>)) => void;

export function CampaignEditor({ sending, onUnsaved }: { /** As it was last read: `useDraft` never puts it in place of what is typed. */ sending: Sending; onUnsaved: (unsaved: boolean) => void }) {
  const { database, canEdit, isAdmin } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const actorName = useActorName();
  const { may, service } = useMaySend(sending);
  // --- What is typed and cannot be kept yet ---------------------------------------------------
  const [unfinished, setUnfinished] = useState<Record<string, string>>({});
  const report = useCallback((field: string, why: string | null) => setUnfinished((before) => {
    if ((before[field] ?? null) === why) return before;
    const { [field]: _, ...rest } = before;
    return why === null ? rest : { ...rest, [field]: why };
  }), []);
  const reasons = Object.values(unfinished);
  // A list that is still to be chosen is a draft like another: only what is typed and not kept would be lost.
  const wouldBeLost = Object.entries(unfinished).filter(([field]) => field !== 'list').map(([, why]) => why);
  // Neither a colleague's save nor the start of the campaign takes a rule half written off the page.
  const hold = wouldBeLost.length > 0;

  /** An exemption from the cap is an Admin's to give, and goes when another rewrites it: theirs is what the server has. */
  const bodyOf = ({ capExempt, ...value }: Value) => ({ ...value, ...(isAdmin ? { capExempt } : {}) });
  const draft = useDraft<Value, Sending>({
    first: sending,
    hold,
    valueOf,
    save: (value, revision) =>
      sendingsApi.save(database.id, sending.id, { ...bodyOf(value), revision }).then((answer) => {
        queryClient.setQueryData(sendingKey(database.id, sending.id), answer);
        void queryClient.invalidateQueries({ queryKey: peopleKey(database.id, 'campaigns') });
        return answer;
      }),
    read: () => sendingsApi.campaign(database.id, sending.id),
  });
  const { value, saved } = draft;
  const set: Setter = (patch) => draft.change((before) => ({ ...before, ...(typeof patch === 'function' ? patch(before) : patch) }));

  const [pressed, setPressed] = useState(false);
  const missing = useRef<HTMLDivElement>(null);
  const unsaved = draft.state !== 'saved';
  useEffect(() => onUnsaved(unsaved || hold), [unsaved, hold]);
  useEffect(() => () => onUnsaved(false), []);

  // --- Acts -------------------------------------------------------------------------------------
  const [asking, setAsking] = useState<SendAct | 'test' | null>(null);
  const ask = async (act: SendAct | 'test') => {
    if (reasons.length > 0 && act !== 'test') {
      setPressed(true);
      window.requestAnimationFrame(() => missing.current?.focus());
      return;
    }
    if (await draft.flush()) setAsking(act);
  };
  const copy = useAct({
    // Through a copy of the campaign, which keeps whom it follows: what follows one that is over is for nobody else.
    mutationFn: async () => {
      const made = await sendingsApi.duplicate(database.id, sending.id);
      const { capExempt: _, ...mine } = value;
      return sendingsApi.save(database.id, made.id, { ...mine, name: `${value.name.slice(0, 193)} (copy)`, revision: made.revision });
    },
    onSuccess: (made) => {
      toast.success(`Kept as ${made.name}.`);
      go({ open: made.id }, { settled: true });
      void refresh();
    },
  });
  // It began, or was sent by somebody else, with something on this page that it does not have.
  const began = hasStarted(sending) || isOver(sending) || (draft.error instanceof ApiError && draft.error.code === 'sending_state_conflict');
  const [copyAsked, setCopyAsked] = useState(false);
  const overtaken = useRef<HTMLDivElement>(null);
  const keepMine = () => {
    if (wouldBeLost.length === 0) return copy.mutate();
    setCopyAsked(true);
    // Pressed from the corner of the screen, far from where the reason is.
    window.requestAnimationFrame(() => overtaken.current?.focus());
  };

  // --- What it says -------------------------------------------------------------------------------
  const [language, setLanguage] = useState(() => (Object.hasOwn(value.content, database.defaultLanguage) ? database.defaultLanguage : (Object.keys(value.content)[0] ?? database.defaultLanguage)));
  const [version, setVersion] = useState<'a' | 'b'>('a');
  const [target, setTarget] = useState<Target | null>(null);
  const [reader, setReader] = useState<Reader>({ kind: 'sample' });
  const [side, setSide] = useState<'preview' | 'beside'>('preview');
  const shown = value.test ? version : 'a';
  const writesB = shown === 'b' && value.test?.what === 'content';
  const contentB = useMemo(() => contentOfB(value.content, value.test), [value.content, value.test]);
  const written = shown === 'b' ? contentB : value.content;
  const kind = value.stream;
  const checks = useQuery({ queryKey: peopleKey(database.id, 'campaign-checks', sending.id, saved.revision), queryFn: () => sendingsApi.preflight(database.id, sending.id, 'draft'), placeholderData: (before) => before });
  const found = checks.data?.checks ?? [];
  const ofVersion = found.map((check) => ({ ...check, findings: check.findings.filter(({ variant }) => (variant === 'b') === writesB) }));
  const preview = usePreviewOf(value, shown, language);
  const versions = value.test ? <Switcher label="Which version" options={[{ value: 'a', label: 'Version A' }, { value: 'b', label: 'Version B' }]} value={shown} onChange={setVersion} /> : null;
  const beside = language !== database.defaultLanguage && written[database.defaultLanguage];

  // --- Who ------------------------------------------------------------------------------------------
  const waitsFor = ['list', 'segment', 'rules', 'tags', 'exclude'].map((field) => unfinished[field]).find(Boolean) ?? null;
  const audience = useAudience(sending.id, { stream: value.stream, listId: value.listId, audience: value.audience, holdoutPercent: value.holdoutPercent }, waitsFor === null);
  const count = waitsFor === null ? (audience.data?.recipients ?? null) : null;
  const heldOut = audience.data?.leftOut.held_out ?? 0;
  const disabled = !canEdit;

  return (
    <div className="space-y-5" data-testid="campaign-page">
      <CampaignHeader
        sending={{ ...sending, name: value.name || saved.name }}
        meta={canEdit ? began && draft.state === 'saved' ? null : <SaveStateLine draft={draft} ended={began ? { why: 'It began to leave while you were writing, so what you typed is on this page only.', label: 'Keep mine as a copy', act: keepMine } : null} /> : null}
        acts={
          <CampaignActs
            sending={sending}
            onAsk={(act) => void ask(act)}
            before={
              canEdit ? (
                <Button size="sm" variant="outline" onClick={() => void ask('test')}>
                  Send a test
                </Button>
              ) : null
            }
          >
            {sending.state === 'draft' && may ? (
              <>
                <Button size="sm" variant="outline" disabled={draft.state === 'conflict'} onClick={() => void ask('schedule')}>
                  <CalendarClockIcon />
                  Schedule
                </Button>
                <Button size="sm" disabled={draft.state === 'conflict'} onClick={() => void ask('send')}>
                  <SendIcon />
                  Send
                </Button>
              </>
            ) : null}
          </CampaignActs>
        }
      />
      {!canEdit ? <p className="text-[13px] text-muted-foreground">A Creator or Admin writes and sends campaigns.</p> : service && !may ? <p className="text-[13px] text-muted-foreground">Only an Admin sends a service campaign. You can write it, and send a test.</p> : null}
      <Why sending={sending} onAsk={(act) => void ask(act)} />
      {pressed && reasons.length > 0 ? (
        <div ref={missing} tabIndex={-1} role="alert" className="scroll-mt-20 rounded-md border border-destructive/50 bg-destructive/8 px-3 py-2.5 text-sm" data-testid="unfinished">
          <p className="font-medium">Finish this first. Nothing was sent.</p>
          <ul className="list-disc pl-5">
            {reasons.map((why) => (
              <li key={why}>{why}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {draft.theirs ? (
        <Conflict
          what={`this campaign (${actorName(draft.theirs.updatedBy)}, ${formatRelative(draft.theirs.updatedAt)})`}
          changes={() => differences(valueOf(draft.theirs!), value)}
          onTheirs={() => draft.adopt(draft.theirs!, true)}
          onOurs={draft.replaceTheirs}
          keepCopy={() => copy.mutate()}
          copying={copy.isPending}
        />
      ) : null}
      {began ? (
        <div ref={overtaken} tabIndex={-1} className="scroll-mt-20" data-testid="began">
          <Note
            tone="bad"
            action={
              <span className="flex flex-wrap gap-2">
                <Button size="sm" disabled={copy.isPending} onClick={keepMine}>
                  Keep mine as a copy
                </Button>
                <Button size="sm" variant="outline" disabled={copy.isPending} onClick={() => draft.adopt(sending, true)}>
                  Drop mine
                </Button>
              </span>
            }
          >
            <p className="font-medium">It began to leave while you were writing.</p>
            <p>What leaves is settled, and what you typed since is on this page only. Keep it as a copy, or drop it and follow the campaign.</p>
            {copyAsked && wouldBeLost.length > 0 ? <p role="alert">{wouldBeLost.join(' ')} The copy could not hold it as it is.</p> : null}
          </Note>
        </div>
      ) : null}
      <ActProblem error={copy.error} lost="No answer came. Look at the list of campaigns before you try again: the copy may be there." />

      <div key={draft.generation} className="space-y-5">
        <Card>
          <CardContent className="max-w-3xl pt-5">
            <Field label="Name" hint="For your team. Links carry it, as utm_campaign, the way it was first written.">
              {(id, hint) => <KeptInput id={id} maxLength={200} aria-describedby={hint} disabled={disabled} value={value.name} valid={(text) => text.trim() !== ''} onValue={(name) => set({ name })} />}
            </Field>
          </CardContent>
        </Card>
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <AudienceField value={value} onChange={set} onUnfinished={report} disabled={disabled} follows={sending.followsId && sending.followsWhat ? { id: sending.followsId, what: sending.followsWhat } : null} mayService={isAdmin} />
          <AudienceCountCard query={audience} waitsFor={waitsFor} />
        </div>

        <section aria-labelledby="says-title" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="says-title" className="text-[15px] font-semibold">
              What it says
            </h3>
            {versions}
          </div>
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
            <div className="min-w-0 space-y-3">
              {shown === 'b' && !writesB ? (
                <Note tone="plain">
                  <p>Version B differs in {value.test?.what === 'subject' ? 'its subject' : 'the name of its sender'} only, which you write under “A test of two versions”. What is here is of both.</p>
                </Note>
              ) : null}
              <ContentEditor
                key={writesB ? 'b' : 'a'}
                content={writesB ? contentB : value.content}
                onChange={(change: (before: Content) => Content) => set((before) => (writesB && before.test?.what === 'content' ? { test: { ...before.test, b: { content: change(before.test.b.content) } } } : { content: change(before.content) }))}
                language={language}
                onLanguage={setLanguage}
                defaultLanguage={database.defaultLanguage}
                kind={kind}
                values={[]}
                checks={ofVersion}
                disabled={disabled}
                target={target}
              />
            </div>
            <div className="min-w-0 space-y-5 xl:sticky xl:top-[4.25rem]">
              <Card>
                <CardContent className="space-y-4 pt-5">
                  {beside ? <Switcher label="Beside the editor" options={[{ value: 'preview', label: 'Preview' }, { value: 'beside', label: `The ${calledLanguage(database.defaultLanguage)} one` }]} value={side} onChange={setSide} /> : null}
                  {side === 'beside' && beside ? (
                    <Beside edition={beside} language={database.defaultLanguage} />
                  ) : (
                    <>
                      <ReaderChoice reader={reader} onChange={setReader} />
                      <Preview {...preview} reader={reader} />
                    </>
                  )}
                </CardContent>
              </Card>
              <Card data-testid="checks-card">
                <CardHeader>
                  <CardTitle>Checks</CardTitle>
                  <CardDescription>{unsaved || checks.isFetching ? 'Of the last save. They follow in a moment.' : 'What would stop it, or make it unwelcome.'}</CardDescription>
                </CardHeader>
                <CardContent>
                  {checks.error && !checks.isFetching ? (
                    <Problem>{errorText(checks.error)}</Problem>
                  ) : (
                    <CheckList
                      checks={found}
                      onGo={(place) => {
                        setLanguage(place.language);
                        setTarget({ ...place });
                      }}
                    />
                  )}
                </CardContent>
              </Card>
            </div>
          </div>
        </section>

        <section aria-labelledby="leaves-title" className="space-y-4">
          <h3 id="leaves-title" className="text-[15px] font-semibold">
            How it leaves, and how you will know
          </h3>
          <div className="settings space-y-5">
            <Setting title="From whom" explains="The sender’s name and address, and the look of the message.">
              <SenderFields value={value} set={set} disabled={disabled} />
            </Setting>
            <Setting title="How many at a time" explains="A mistake seen by 50 people costs less than one seen by 50,000.">
              <PlanField plan={value.plan} onChange={(plan) => set({ plan })} count={count} disabled={disabled} />
            </Setting>
            <Setting title="A test of two versions" explains="Judged by people who reached the goal or clicked, never by openings, which machines produce.">
              <TestField test={value.test} onChange={(test) => set({ test })} content={value.content} count={count} heldOut={heldOut} hasGoal={value.goal !== null} disabled={disabled} />
            </Setting>
            <Setting title="The goal" explains="An event that your backend or your product reports about a person.">
              <GoalField goal={value.goal} onChange={(goal) => set({ goal })} onUnfinished={report} disabled={disabled} />
              <HoldoutField percent={value.holdoutPercent} onChange={(holdoutPercent) => set({ holdoutPercent })} count={count} heldOut={heldOut} goal={value.goal} disabled={disabled} />
            </Setting>
            <Setting title="Links, counting and limits" explains="As your email database has them, unless you change them for this campaign.">
              <MoreFields value={value} set={set} capExempt={isAdmin ? value.capExempt : saved.draft.capExempt} disabled={disabled} />
            </Setting>
          </div>
        </section>
      </div>

      {asking === 'test' ? (
        <SendTestDialog content={written} kind={kind} language={language} reader={reader} values={{}} via={(to) => sendingsApi.test(database.id, sending.id, { ...to, ...(value.test ? { variant: shown } : {}) })} onClose={() => setAsking(null)} />
      ) : asking ? (
        <SendDialog sending={sending} act={asking} onClose={() => setAsking(null)} />
      ) : null}
      <AskBeforeLeaving
        when={canEdit && (unsaved || wouldBeLost.length > 0)}
        save={async () => (await draft.flush()) && wouldBeLost.length === 0}
        title="Leave before it is saved?"
        lost={began ? 'It began to leave while you were writing, so what you typed cannot be saved here. Stay to keep it as a copy, or leave and lose it.' : wouldBeLost.length > 0 ? `${wouldBeLost.join(' ')} What you typed there is lost if you leave now; the rest is saved.` : draft.state === 'conflict' ? 'Somebody else changed it, and what you typed since is not saved. Compare the two first, or lose yours.' : draft.state === 'refused' ? `It could not be saved: ${errorText(draft.error)} What you changed since the last save is lost.` : 'What you typed last is still on its way. This page closes by itself once it is saved.'}
        leave="Leave and lose it"
        stay="Stay here"
      />
    </div>
  );
}

function Setting({ title, explains, children }: { title: string; explains: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{explains}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">{children}</CardContent>
    </Card>
  );
}

const DEFAULT = '';
function SenderFields({ value, set, disabled }: { value: Value; set: Setter; disabled: boolean }) {
  const [senders, brands] = [useSenders(), useBrands()];
  const own = senders.data?.find(({ defaultOf }) => defaultOf.includes(value.stream));
  const sender = value.senderId ? senders.data?.find(({ id }) => id === value.senderId) : own;
  return (
    <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
      <Field label="Sender" hint={sender ? `${sender.fromName} <${sender.fromAddress}>` : undefined}>
        {(id, hint) => (
          <select id={id} className="select-native w-full" aria-describedby={hint} disabled={disabled} value={value.senderId ?? DEFAULT} onChange={(event) => set({ senderId: event.target.value || null })}>
            <option value={DEFAULT}>The usual one{own ? `: ${own.label}` : ''}</option>
            {value.senderId && senders.data && !sender ? <option value={value.senderId}>A sender since deleted</option> : null}
            {(senders.data ?? []).map((one) => (
              <option key={one.id} value={one.id}>
                {one.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Name shown (optional)" hint={sender ? `Left empty: ${sender.fromName}` : undefined}>
        {(id, hint) => <Input id={id} dir="auto" maxLength={500} aria-describedby={hint} disabled={disabled} value={value.senderName ?? ''} onChange={(event) => set({ senderName: event.target.value || null })} />}
      </Field>
      <Field label="Brand">
        {(id) => (
          <select id={id} className="select-native w-full" disabled={disabled} value={value.brandId ?? DEFAULT} onChange={(event) => set({ brandId: event.target.value || null })}>
            <option value={DEFAULT}>That of the sender</option>
            {value.brandId && brands.data && !brands.data.some(({ id: one }) => one === value.brandId) ? <option value={value.brandId}>A brand since deleted</option> : null}
            {(brands.data ?? []).map((one) => (
              <option key={one.id} value={one.id}>
                {one.name}
              </option>
            ))}
          </select>
        )}
      </Field>
    </div>
  );
}

const TRACKING = { off: 'Nothing', total: 'In total, tied to nobody', individual: 'For each person who agreed' } as const;
type Tracking = keyof typeof TRACKING;
const STRENGTH: readonly Tracking[] = ['off', 'total', 'individual'];
export function useLimits() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'limits'), queryFn: () => deliveryApi.limits(database.id) });
}

function MoreFields({ value, set, capExempt, disabled }: { value: Value; set: Setter; capExempt: boolean; disabled: boolean }) {
  const { database, isAdmin } = usePeople();
  const limits = useLimits().data;
  const { links, tracking } = value;
  const now = tracking ?? database.tracking;
  const cap = limits?.frequencyCap;
  const nonEmpty = (text: string) => text.trim() !== '' && text.trim().length <= 100;
  return (
    <>
      <Toggle checked={links.on} disabled={disabled} onChange={(on) => set({ links: { ...links, on } })} label="Add utm parameters to its links" explains="So that your web statistics know where a visit came from. A link that has them already is left alone." />
      {links.on ? (
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-3">
          <Field label="utm_source">{(id) => <KeptInput id={id} disabled={disabled} className="font-mono text-[12.5px]" value={links.source} valid={nonEmpty} onValue={(source) => set({ links: { ...links, source: source.trim() } })} />}</Field>
          <Field label="utm_medium">{(id) => <KeptInput id={id} disabled={disabled} className="font-mono text-[12.5px]" value={links.medium} valid={nonEmpty} onValue={(medium) => set({ links: { ...links, medium: medium.trim() } })} />}</Field>
          <Field label="utm_campaign">{(id) => <Input id={id} disabled={disabled} className="font-mono text-[12.5px]" maxLength={100} placeholder="Made from its name" value={links.campaign ?? ''} onChange={(event) => set({ links: { ...links, campaign: event.target.value.trim() || null } })} />}</Field>
        </div>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
        {(['clicks', 'opens'] as const).map((what) => (
          <Field key={what} label={what === 'clicks' ? 'Clicks are counted' : 'Openings are counted'} hint={what === 'clicks' ? 'A campaign may count less than the email database, and never more.' : undefined}>
            {(id, hint) => (
              <select id={id} className="select-native w-full" aria-describedby={hint} disabled={disabled} value={now[what]} onChange={(event) => set({ tracking: { ...now, [what]: event.target.value as Tracking } })}>
                {STRENGTH.filter((one) => one === now[what] || STRENGTH.indexOf(one) <= STRENGTH.indexOf(database.tracking[what])).map((one) => (
                  <option key={one} value={one}>
                    {TRACKING[one]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ))}
      </div>
      <GuardField guard={value.guard} onChange={(guard) => set({ guard })} disabled={disabled} />
      {value.stream === 'marketing' && (cap || capExempt) ? (
        isAdmin ? (
          <Toggle checked={capExempt} disabled={disabled} onChange={(on) => set({ capExempt: on })} label="Send it whatever the frequency cap" explains={`The cap is ${cap ? `${cap.messages} marketing messages in ${cap.days} days` : 'off now'}. Without this, whoever has received as many is skipped, and you can write to them afterwards.`} />
        ) : (
          <p className="text-[13px] text-muted-foreground">{capExempt ? 'An Admin exempted it from the frequency cap. If you change what it says or who receives it, the cap counts again.' : `Whoever has received ${cap!.messages} marketing messages in ${cap!.days} days is skipped. Only an Admin exempts a campaign.`}</p>
        )
      ) : null}
    </>
  );
}

/** EM-260: a sending may be stricter than its email database, and never looser. */
export function GuardField({ guard, onChange, disabled }: { guard: Value['guard']; onChange: (guard: Value['guard']) => void; disabled: boolean }) {
  const limits = useLimits().data?.guard;
  if (!limits) return null;
  const { bouncePercent, complaintPercent } = limits;
  return (
    <div className="space-y-4">
      <Toggle checked={guard !== null} disabled={disabled} onChange={(on) => onChange(on ? { bouncePercent: bouncePercent / 2, complaintPercent: complaintPercent / 2 } : null)} label="Pause it sooner than the others" explains={`The guard pauses a campaign above ${bouncePercent.toLocaleString()}% bounced for good, or ${complaintPercent.toLocaleString()}% reported as spam.`} />
      {guard ? (
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <Field label="Bounced for good, in %">{(id) => <NumberInput id={id} disabled={disabled} whole={false} min={0.01} max={bouncePercent} value={guard.bouncePercent ?? bouncePercent} onValue={(value) => onChange({ ...guard, bouncePercent: value })} />}</Field>
          <Field label="Reported as spam, in %">{(id) => <NumberInput id={id} disabled={disabled} whole={false} min={0.01} max={complaintPercent} value={guard.complaintPercent ?? complaintPercent} onValue={(value) => onChange({ ...guard, complaintPercent: value })} />}</Field>
        </div>
      ) : null}
    </div>
  );
}
