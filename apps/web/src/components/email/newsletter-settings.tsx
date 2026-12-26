import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { originSchema } from '@inlet/shared';
import { canonicalLanguage, fillWords, languageDirection, newsletterWordsSchema, WORDS_LANGUAGES, wordsFor, type NewsletterPages, type NewsletterWords } from '@inlet/shared/email';
import { sameText } from '@/lib/email-blocks';
import { isInDoubt } from '@/lib/email-sendings';
import { mergeSettings, newslettersApi, type Newsletter, type NewsletterChange, type View } from '@/lib/email-newsletters';
import { languageName, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ActProblem, DeliveryLink, Note, State } from './delivery-parts';
import { calledLanguage } from './message-words';
import { Closed } from './newsletter';
import { PagesPreview } from './newsletter-preview';
import { isTaken, LanguageSelect, SenderAndBrand, SlugField, slugProblem, TimezoneSelect } from './newsletters';
import { Failed, Field, focusNext, peopleKey, Toggle, useAct, useLists, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { Switcher } from './preview';
import { cityOf, people } from './sending-parts';

/**
 * The settings of a newsletter on one page, beside its pages and a message as readers will see them (EM-486). Its pages change as soon as it is
 * saved, so it never saves itself: what is typed is seen in the preview first.
 */

const FIELDS = ['name', 'slug', 'description', 'senderId', 'brandId', 'timezone', 'defaultLanguage', 'languages', 'words', 'pages', 'asks', 'embedding', 'embedOrigins', 'frequencyCap', 'quietHours'] as const;
type Form = Required<Pick<Newsletter, (typeof FIELDS)[number]>>;
const formOf = (newsletter: Newsletter): Form => Object.fromEntries(FIELDS.map((field) => [field, newsletter[field]])) as Form;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const changeOf = (form: Form, base: Form): NewsletterChange => Object.fromEntries(FIELDS.filter((field) => !sameText(form[field], base[field])).map((field) => [field, form[field]]));

const NAMES: Record<string, string> = {
  name: 'Name', slug: 'Address', description: 'Description', senderId: 'Sender', brandId: 'Brand', timezone: 'Timezone', defaultLanguage: 'Default language', languages: 'Languages', embedding: 'Who may frame the form', embedOrigins: 'The sites that may frame it', frequencyCap: 'Frequency cap', quietHours: 'Quiet hours',
  headline: 'Headline', formButton: 'Button that subscribes', trackingConsent: 'Words of the box', subscribeButton: 'Button at the top', middleCard: 'Card in the middle', endCard: 'Card at the end', shareBar: 'Share bar', ownButton: 'Your own button',
};
/** What a save makes of it: one space for many, and an address of a site as a browser writes it. */
const asKept = (text: string) => (/^https?:\/\//i.test(text.trim()) ? (originSchema.safeParse(text).data ?? text.trim()) : text.replace(/\s+/g, ' ').trim());

/** The path of a field, said to a person. */
function nameOf(path: string): string {
  const [group, second, third] = path.split('.') as [string, string?, string?];
  if (group === 'words') return second ? `${third ? (NAMES[third] ?? 'Words') : 'Words'} in ${calledLanguage(second)}` : 'Words';
  return group === 'pages' || group === 'asks' ? 'The switches of its pages' : (NAMES[group] ?? 'A setting');
}

/** Without what is empty, which Inlet says in its own words: nothing typed and taken away is no change. */
function pruned(words: NewsletterWords): NewsletterWords {
  const kept = Object.entries(words).flatMap(([key, value]) => {
    if (typeof value === 'string') return value === '' ? [] : [[key, value]];
    const inner = Object.entries(value ?? {}).filter(([, text]) => text !== '');
    if (inner.length === 0) return [];
    // It needs both, and the one that is missing is asked for.
    return [[key, key === 'ownButton' ? { label: '', url: '', ...Object.fromEntries(inner) } : Object.fromEntries(inner)]];
  });
  return Object.fromEntries(kept) as NewsletterWords;
}
const ownButtonProblem = ({ ownButton }: NewsletterWords): string | null =>
  !ownButton ? null : ownButton.label.trim() === '' ? 'Give your button a label.' : (newsletterWordsSchema.shape.ownButton.safeParse(ownButton).error?.issues[0]?.message ?? null);

export function SettingsPage({ newsletter }: { newsletter: Newsletter }) {
  const { database, canEdit, isAdmin } = usePeople();
  const { to } = usePlace();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(newsletter);
  const [form, setForm] = useState(() => formOf(newsletter));
  const base = formOf(saved);
  const change = changeOf(form, base);
  const changed = Object.keys(change).length > 0;
  /** As it is on screen when an answer comes, which may be long after the press. */
  const onScreen = useRef(form);
  onScreen.current = form;
  const set = (patch: Partial<Form>) => setForm((before) => ({ ...before, ...patch }));
  const [taken, setTaken] = useState<string | null>(null);
  /** What a colleague saved while this was being changed: what both changed, and theirs. */
  const [meanwhile, setMeanwhile] = useState<{ both: string[]; theirs: Newsletter } | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const notice = useRef<HTMLDivElement>(null);
  /** Beside the form where there is room, and under it on a phone. */
  const shown = useRef<HTMLDivElement>(null);

  const [language, setLanguage] = useState(newsletter.defaultLanguage);
  const [view, setView] = useState<View>('subscribe');
  const shownIn = form.languages.includes(language) ? language : form.defaultLanguage;

  // Read again meanwhile, and nothing is changed here: what a colleague saved is shown.
  useEffect(() => {
    if (newsletter.revision > saved.revision && !changed) {
      setSaved(newsletter);
      setForm(formOf(newsletter));
    }
  }, [newsletter]);

  const kept = (answer: Newsletter) => {
    queryClient.setQueryData(peopleKey(database.id, 'newsletter', answer.id), answer);
    setSaved(answer);
  };
  const save = useAct<Newsletter, Form>({
    mutationFn: async (sent) => {
      try {
        return await newslettersApi.save(database.id, saved.id, { ...change, revision: saved.revision });
      } catch (error) {
        if (!isInDoubt(error)) throw error;
        const now = await newslettersApi.one(database.id, saved.id).catch(() => null);
        if (!now || now.revision <= saved.revision) throw error;
        // Our own save, whose answer was lost, reads as a colleague's: nothing of it is left to save.
        if (sameText(mergeSettings(sent, base, formOf(now), []), formOf(now), asKept)) return now;
        const both: string[] = [];
        setForm(mergeSettings(onScreen.current, base, formOf(now), both));
        kept(now);
        setMeanwhile({ both, theirs: now });
        throw error;
      }
    },
    onMutate: () => (setMeanwhile(null), setJustSaved(false)),
    onSuccess: (answer, sent) => {
      kept(answer);
      // What was typed since the press stays, and is still to be saved.
      setForm(mergeSettings(onScreen.current, sent, formOf(answer), []));
      setTaken(null);
      setJustSaved(true);
      void refresh();
    },
    onError: (error) => {
      setTaken(isTaken(error) ? form.slug : null);
      window.requestAnimationFrame(() => notice.current?.focus());
    },
  });

  // --- What keeps it from being saved -----------------------------------------------------------------
  const [code, setCode] = useState<string | null>(null);
  const badOrigins = form.embedding === 'listed' ? form.embedOrigins.filter((origin) => !originSchema.safeParse(origin).success) : [];
  const buttons = form.languages.map((one) => [one, ownButtonProblem(form.words[one] ?? {})] as const).filter(([, problem]) => problem !== null);
  const problems = [
    ...(form.name.trim() === '' ? ['The newsletter needs a name.'] : []),
    ...(slugProblem(form.slug) ? ['Its address is not one yet.'] : []),
    ...(code !== null && code.trim() !== '' ? [`The language ${code.trim()} is typed and not added: press “Add it”, or empty the field.`] : []),
    ...(form.embedding === 'listed' && form.embedOrigins.length === 0 ? ['Name at least one site that may frame the form, or allow any or none.'] : []),
    ...(badOrigins.length > 0 ? [`${badOrigins[0]} is no address of a site. Write it as https://example.com.`] : []),
    ...buttons.map(([one, problem]) => `Your own button in ${calledLanguage(one)}: ${problem}`),
  ];

  // --- What is shown beside it ------------------------------------------------------------------------
  const { slug: _, embedding: __, embedOrigins: ___, frequencyCap: ____, quietHours: _____, name, words, ...looks } = form;
  const whole = Object.fromEntries(Object.entries(words).map(([one, said]) => {
    const { ownButton, ...rest } = said;
    return [one, ownButton && ownButtonProblem(said) === null ? said : rest];
  }));
  const ask = { what: view, language: shownIn, ...looks, words: whole, ...(name.trim() ? { name: name.trim() } : {}) };

  const lists = useLists();
  const list = lists.data?.find(({ id }) => id === newsletter.listId);
  const disabled = !canEdit;
  const pages = (patch: Partial<NewsletterPages>) => set({ pages: { ...form.pages, ...patch } });
  const toList = (on: string | null) => to({ tab: 'people', panel: 'lists', open: newsletter.listId, on });
  const dirty = changed || (code !== null && code.trim() !== '');

  return (
    <div className="space-y-5" data-testid="newsletter-settings">
      <ViewHeader back={newsletter.name} backTo={{ on: null }} title="Settings" meta={<span>{canEdit ? 'Its pages change as soon as you save. Look at what readers will see first.' : 'A Creator or Admin changes these settings.'}</span>} />
      <Closed newsletter={newsletter} />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(24rem,0.8fr)]">
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed && problems.length === 0) save.mutate(form);
          }}
        >
          <Section title="The newsletter" explains="What it is called, where it is, and whose clocks it leaves by.">
            <Field label="Name" hint={list && Object.keys(list.translations).length > 0 ? 'In the default language. Its name in the others is on its list.' : undefined}>
              {(id, hint) => <Input id={id} dir="auto" maxLength={200} aria-describedby={hint} aria-invalid={form.name.trim() === ''} disabled={disabled} value={form.name} onChange={(event) => set({ name: event.target.value })} />}
            </Field>
            <SlugField
              slug={form.slug}
              onChange={(slug) => set({ slug })}
              before={newsletter.address.slice(0, newsletter.address.length - newsletter.slug.length)}
              taken={taken}
              disabled={disabled}
              hint={
                form.slug !== saved.slug ? (
                  <span className="font-medium text-foreground">/n/{saved.slug} leads to the new address until another newsletter takes it. Links in messages already sent keep working that way.</span>
                ) : saved.formerSlugs.length > 0 ? (
                  <span className="break-words">Also reached at {saved.formerSlugs.map((one) => `/n/${one}`).join(', ')}.</span>
                ) : (
                  'If you change it, the former address leads to the new one.'
                )
              }
            />
            <Field label="Description" hint="Under the headline of the subscribe page, unless you write another one below.">
              {(id, hint) => <Textarea id={id} rows={2} className="min-h-0" dir="auto" maxLength={2000} aria-describedby={hint} disabled={disabled} value={form.description} onChange={(event) => set({ description: event.target.value })} />}
            </Field>
            <Field label="Timezone" hint={form.timezone === saved.timezone ? `Its issues leave by the clocks of ${cityOf(form.timezone)}.` : 'What is scheduled already leaves at the instant it was given. Only new times are read by these clocks.'}>
              {(id) => <TimezoneSelect id={id} value={form.timezone} disabled={disabled} onChange={(timezone) => set({ timezone })} />}
            </Field>
          </Section>

          <Section title="Who it comes from" explains="An issue that is scheduled keeps the sender and the look it had, until you update it.">
            <SenderAndBrand senderId={form.senderId} brandId={form.brandId} disabled={disabled} onChange={set} />
          </Section>

          <Languages form={form} set={set} code={code} onCode={setCode} disabled={disabled} />

          <Section title="Its words" explains="Yours take the place of Inlet’s, which show where you leave a field empty.">
            <Field label="Words in" className="max-w-xs">
              {(id) => <LanguageSelect id={id} value={shownIn} among={form.languages} onChange={setLanguage} />}
            </Field>
            <Words key={shownIn} language={shownIn} listName={list?.translations[shownIn]?.name ?? (form.name || newsletter.name)} listDescription={list?.translations[shownIn]?.description ?? form.description} words={form.words[shownIn] ?? {}} form={form} disabled={disabled}
              onChange={(next) => {
                const { [shownIn]: _, ...others } = form.words;
                const own = pruned(next);
                set({ words: Object.keys(own).length > 0 ? sorted({ ...others, [shownIn]: own }) : others });
              }}
              onView={setView}
            />
          </Section>

          <Section title="Its pages" explains="What anybody can open on the web.">
            <Toggle checked={form.pages.subscribe} disabled={disabled} onChange={(subscribe) => pages({ subscribe })} label="Subscribe page" explains="And the form in a frame or on your own site. Off, all of them answer 404." />
            {form.pages.subscribe ? (
              <Inset>
                <Toggle checked={form.pages.latestIssues} disabled={disabled} onChange={(latestIssues) => pages({ latestIssues })} label="Show the latest issues" explains="The six newest public ones, under the form." />
                <Toggle checked={form.pages.readerCount} disabled={disabled} onChange={(readerCount) => pages({ readerCount })} label="Show the number of readers" explains={`${people(newsletter.readers.subscribed)} now.`} />
              </Inset>
            ) : null}
            <Toggle checked={form.pages.archive} disabled={disabled} onChange={(archive) => pages({ archive })} label="Archive" explains="Public issues on the web, once they are sent or published there. Off, the issues, their images and the feed answer 404." />
            {form.pages.archive ? (
              <Inset>
                <Toggle checked={form.pages.reader} disabled={disabled} onChange={(reader) => pages({ reader })} label="A page for each issue" explains="Off, the subscribe page names the issues, and nothing leads to them." />
                {form.pages.reader ? (
                  <Inset>
                    <Toggle checked={form.pages.subscribeButton} disabled={disabled} onChange={(subscribeButton) => pages({ subscribeButton })} label="A button at the top" explains="It leads to the form." />
                    <Toggle checked={form.pages.middleCard} disabled={disabled} onChange={(middleCard) => pages({ middleCard })} label="A card in the middle" explains="In an issue of some 150 words or more." />
                    <Toggle checked={form.pages.endCard} disabled={disabled} onChange={(endCard) => pages({ endCard })} label="A card at the end" explains="For whoever read to there." />
                    <Toggle checked={form.pages.shareBar} disabled={disabled} onChange={(shareBar) => pages({ shareBar })} label="A bar to share it" explains="Copy the link, X, LinkedIn or email." />
                    <Toggle checked={form.pages.ownButton} disabled={disabled} onChange={(ownButton) => pages({ ownButton })} label="A button of your own" explains={form.pages.ownButton && !form.words[form.defaultLanguage]?.ownButton ? 'It shows once you give it a label and an address, among its words above.' : 'It leads where you choose. A language without one shows that of the default language.'} />
                  </Inset>
                ) : null}
                <Toggle checked={form.pages.feed} disabled={disabled} onChange={(feed) => pages({ feed })} label="Feed" explains="The last 25 public issues, whole, one feed for each language." />
              </Inset>
            ) : null}
            <Toggle checked={form.pages.noindex} disabled={disabled} onChange={(noindex) => pages({ noindex })} label="Ask search engines to leave them out" explains="Most do as they are asked. Whoever has an address still opens it." />
          </Section>

          <Section title="Its form" explains="What it asks beside an address, and where it may stand.">
            <Toggle checked={form.asks.firstName} disabled={disabled} onChange={(firstName) => set({ asks: { ...form.asks, firstName } })} label="Ask for a first name" explains="Nobody has to give one." />
            <Toggle checked={form.asks.language} disabled={disabled} onChange={(on) => set({ asks: { ...form.asks, language: on } })} label="Ask for a language" explains={form.languages.length > 1 ? 'Proposed from the language of the page.' : 'It shows once the newsletter has a second language.'} />
            <Toggle checked={form.asks.trackingConsent} disabled={disabled} onChange={(trackingConsent) => set({ asks: { ...form.asks, trackingConsent } })} label="Ask to be tracked one by one" explains="A box of its own, which starts empty. Its words are kept in the consent of whoever ticks it." />
            <Field label="Who may show it in a frame">
              {(id) => (
                <select id={id} className="select-native w-full" disabled={disabled} value={form.embedding} onChange={(event) => set({ embedding: event.target.value as Form['embedding'] })}>
                  <option value="anywhere">Any site</option>
                  <option value="listed">Only the sites I name</option>
                  <option value="nowhere">No site</option>
                </select>
              )}
            </Field>
            {form.embedding === 'listed' ? (
              <Field label="These sites, one on each line" hint={badOrigins.length > 0 ? <span className="break-all text-destructive">{badOrigins[0]} is no address of a site. Write it as https://example.com.</span> : 'Such as https://example.com, without a path.'}>
                {(id, hint) => <Origins id={id} describedBy={hint} disabled={disabled} origins={form.embedOrigins} onChange={(embedOrigins) => set({ embedOrigins })} />}
              </Field>
            ) : null}
          </Section>

          <Section title="Whoever joins" explains="These belong to its list, and are changed there.">
            <Line
              title="The confirmation message"
              says={newsletter.doubleOptIn ? 'Whoever subscribes receives it, and is a reader once they press Confirm.' : 'Off: whoever subscribes is a reader at once, unless they had left. You have no proof that the address is theirs.'}
              link={toList('confirmation')}
              words={canEdit ? 'Write the confirmation message' : 'Read the confirmation message'}
            />
            <Line title="The welcome message" says={list?.welcomeOn ? 'On: it is sent once, when somebody becomes a reader.' : 'Off. Write it, then switch it on, on the page of the list.'} link={toList('welcome')} words={canEdit ? 'Write the welcome message' : 'Read the welcome message'} />
            <Line title="Who can join, and its name in other languages" says={list ? (list.public ? 'Anyone can join.' : 'Its list is private: only your team adds people.') : 'On the page of its list.'} link={toList(null)} words="Open its list" />
          </Section>

          <Section title="How often" explains="A newsletter has its own rhythm, so both are off when it is created. An issue that is scheduled keeps the choice it had.">
            <Toggle checked={form.frequencyCap} disabled={disabled} onChange={(frequencyCap) => set({ frequencyCap })} label="Its issues follow the frequency cap" explains="They count toward it, and whoever has received enough messages is skipped." />
            <Toggle checked={form.quietHours} disabled={disabled} onChange={(quietHours) => set({ quietHours })} label="Its issues wait for the end of the night" explains="Of each reader, where they are." />
            <p className="text-[13px] text-muted-foreground">
              Both are set for the whole email database in <DeliveryLink panel="limits">Sending limits</DeliveryLink>.
            </p>
          </Section>

          {canEdit ? (
            <div className="sticky bottom-0 z-10 -mx-1 space-y-2 border-t bg-background px-1 py-3" data-testid="settings-state">
              {meanwhile ? (
                <div ref={notice} tabIndex={-1} role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-destructive/50 bg-destructive/8 px-3 py-2.5 text-sm">
                  <div className="min-w-0 flex-1 basis-64 space-y-1">
                    <p className="font-medium">Somebody saved these settings while you were changing them. Yours are not saved yet.</p>
                    <p>{meanwhile.both.length > 0 ? `You both changed: ${[...new Set(meanwhile.both.map(nameOf))].join(', ')}. Yours is on the page; saving puts it in place of theirs.` : 'What they changed is on the page now, beside what you changed. Look, then save.'}</p>
                  </div>
                  <Button type="button" size="sm" variant="outline" onClick={() => (setForm(formOf(meanwhile.theirs)), setMeanwhile(null), setTaken(null))}>
                    Take theirs
                  </Button>
                </div>
              ) : save.error && !taken ? (
                <div ref={notice} tabIndex={-1}>
                  <ActProblem error={save.error} lost="No answer came. What you changed is on this page: check your connection, then save again." />
                </div>
              ) : null}
              {changed || code ? (
                problems.length > 0 ? (
                  <ul className="space-y-0.5 text-[13px] text-destructive" role="status">
                    {problems.map((problem) => (
                      <li key={problem}>{problem}</li>
                    ))}
                  </ul>
                ) : null
              ) : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" disabled={!changed || problems.length > 0 || save.isPending}>
                  {save.isPending ? 'Saving' : 'Save'}
                </Button>
                {dirty ? (
                  <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => (setForm(base), setCode(null), setTaken(null), setMeanwhile(null), save.reset())}>
                    Undo the changes
                  </Button>
                ) : null}
                <Button type="button" variant="outline" className="xl:hidden" onClick={() => shown.current?.focus()}>
                  See it
                </Button>
                <span role="status" className="text-[13px] text-muted-foreground">
                  {dirty ? 'Not saved yet' : justSaved ? <State tone="good">Saved. Its pages show it now.</State> : ''}
                </span>
              </div>
            </div>
          ) : null}
        </form>

        <div ref={shown} tabIndex={-1} aria-label="What readers will see" role="region" className="min-w-0 scroll-mt-20 rounded-lg xl:sticky xl:top-[4.25rem] xl:max-h-[calc(100vh-5.25rem)] xl:overflow-y-auto xl:[--frame-room:max(16rem,calc(100vh-30rem))]">
          <Card>
            <CardHeader>
              <CardTitle>What readers will see</CardTitle>
              <CardDescription>
                In {calledLanguage(shownIn)}, {dirty ? 'with what you changed and did not save' : 'as it is saved'}.
                {view !== 'message' && view !== 'reader' && !form.pages.subscribe ? ' It is off, so nobody can open it.' : view === 'reader' && !(form.pages.archive && form.pages.reader) ? ' It is off, so nobody can open it.' : ''}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <PagesPreview newsletterId={newsletter.id} ask={ask} revision={saved.revision} title={`Preview: ${VIEWS.find(({ value }) => value === view)!.label}`}>
                <Switcher label="What to look at" options={VIEWS} value={view} onChange={setView} />
                {form.languages.length > 1 ? (
                  <Field label="Shown in" className="max-w-xs">
                    {(id) => <LanguageSelect id={id} value={shownIn} among={form.languages} onChange={setLanguage} />}
                  </Field>
                ) : null}
              </PagesPreview>
            </CardContent>
          </Card>
        </div>
      </div>
      <Deletion newsletter={newsletter} isAdmin={isAdmin} />
      <AskBeforeLeaving when={canEdit && dirty} lost={save.isPending ? `What you changed in the settings of ${newsletter.name} is being saved. This page closes by itself once it is. Leave now, and what you typed since is lost.` : `What you changed in the settings of ${newsletter.name} is not saved, and is lost.`} />
    </div>
  );
}

const VIEWS = [{ value: 'subscribe', label: 'Subscribe page' }, { value: 'reader', label: 'An issue' }, { value: 'embed', label: 'Embed' }, { value: 'message', label: 'Message' }] as const satisfies readonly { value: View; label: string }[];
const sorted = <T,>(words: Record<string, T>) => Object.fromEntries(Object.entries(words).sort(([a], [b]) => (a < b ? -1 : 1)));

function Section({ title, explains, children }: { title: string; explains: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{explains}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">{children}</CardContent>
    </Card>
  );
}
const Inset = ({ children }: { children: ReactNode }) => <div className="ml-4 space-y-5 border-l pl-4">{children}</div>;
function Line({ title, says, link, words }: { title: string; says: string; link: string; words: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <div className="min-w-0 flex-1 basis-56 space-y-0.5">
        <p className="font-medium">{title}</p>
        <p className="text-[13px] text-muted-foreground">{says}</p>
      </div>
      <Button size="sm" variant="outline" asChild>
        <Link to={link}>{words}</Link>
      </Button>
    </div>
  );
}

/** What is typed is kept as it is typed; a line is a site once it holds something. */
function Origins({ id, origins, onChange, describedBy, disabled }: { id: string; origins: string[]; onChange: (origins: string[]) => void; describedBy: string | undefined; disabled: boolean }) {
  const [typed, setTyped] = useState(origins.join('\n'));
  const read = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
  const text = same(read(typed), origins) ? typed : origins.join('\n');
  return <Textarea id={id} rows={3} spellCheck={false} className="font-mono text-[12.5px]" aria-describedby={describedBy} disabled={disabled} value={text} onChange={(event) => (setTyped(event.target.value), onChange(read(event.target.value)))} />;
}

// --- Languages --------------------------------------------------------------------------------------------

const ANOTHER = 'another';
function Languages({ form, set, code, onCode, disabled }: { form: Form; set: (patch: Partial<Form>) => void; code: string | null; onCode: (code: string | null) => void; disabled: boolean }) {
  const select = useRef<HTMLSelectElement>(null);
  const { languages, defaultLanguage, words } = form;
  const free = WORDS_LANGUAGES.filter((one) => !languages.includes(one)).toSorted((a, b) => calledLanguage(a).localeCompare(calledLanguage(b)));
  const kept = Object.keys(words).filter((one) => !languages.includes(one));
  const typed = code?.trim() ? (languageName(code) ? canonicalLanguage(code.trim()) : null) : null;
  const add = (one: string) => languages.includes(one) || set({ languages: [...languages, one] });
  return (
    <Section title="Languages" explains="Its pages and Inlet’s words in its messages. You write each issue in the languages you want.">
      <Field label="Default language" hint={form.languages.length > 1 ? 'Whoever reads another that an issue is not written in gets this one, so an issue needs it.' : 'Every issue is written in it.'}>
        {(id, hint) => (
          <LanguageSelect id={id} describedBy={hint} disabled={disabled} value={defaultLanguage} among={[...languages, ...WORDS_LANGUAGES]} onChange={(next) => set({ defaultLanguage: next, languages: [next, ...languages.filter((one) => one !== next)] })} />
        )}
      </Field>
      <div className="space-y-3" data-testid="languages">
        {languages.length > 1 ? (
          <ul className="divide-y rounded-md border text-sm" aria-label="Other languages">
            {languages.filter((one) => one !== defaultLanguage).map((one) => (
              <li key={one} className="flex min-h-10 items-center justify-between gap-2 py-1 pl-3 pr-1.5">
                <span className="min-w-0 break-words">
                  {calledLanguage(one)}
                  {(WORDS_LANGUAGES as string[]).includes(one.split('-')[0]!) ? null : <span className="text-muted-foreground">, which Inlet does not speak: its own words are in English there</span>}
                </span>
                {disabled ? null : (
                  <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${calledLanguage(one)}`} onClick={() => (set({ languages: languages.filter((other) => other !== one) }), focusNext(select))}>
                    <TrashIcon />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
        {kept.length > 0 ? (
          <p role="status" className="text-[13px] text-muted-foreground">
            {kept.map(calledLanguage).join(', ')}: no longer a language of its pages. {kept.length === 1 ? 'Its words are kept, and come' : 'Their words are kept, and come'} back if you add it again.
          </p>
        ) : null}
        {disabled ? null : (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Add a language" className="w-full sm:w-56">
              {(id) => (
                <select ref={select} id={id} className="select-native w-full" value={code === null ? '' : ANOTHER} onChange={({ target: { value } }) => (value === ANOTHER ? onCode('') : (onCode(null), value && add(value)))}>
                  <option value="">Choose one</option>
                  {free.map((one) => (
                    <option key={one} value={one}>
                      {calledLanguage(one)}
                    </option>
                  ))}
                  <option value={ANOTHER}>Another, by its code</option>
                </select>
              )}
            </Field>
            {code === null ? null : (
              <>
                <Field label="Its code" className="w-32">
                  {(id) => <Input id={id} autoFocus maxLength={35} spellCheck={false} autoComplete="off" placeholder="pt-BR" value={code} onChange={(event) => onCode(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && (event.preventDefault(), typed && (add(typed), onCode(null), focusNext(select)))} />}
                </Field>
                <Button type="button" variant="outline" disabled={!typed} onClick={() => typed && (add(typed), onCode(null), focusNext(select))}>
                  Add it
                </Button>
                {typed ? <span className="pb-2 text-[13px] text-muted-foreground">{calledLanguage(typed)}</span> : null}
              </>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}

// --- Words (EM-454) ---------------------------------------------------------------------------------------------

type Card = NonNullable<NewsletterWords['middleCard']>;
function Words({ language, listName, listDescription, words, form, onChange, onView, disabled }: { language: string; listName: string; listDescription: string; words: NewsletterWords; form: Form; onChange: (words: NewsletterWords) => void; onView: (view: View) => void; disabled: boolean }) {
  const { subscribePage: s, readerPage: r } = wordsFor(language).words;
  const headline = fillWords(s.headline, { list: listName });
  // Kept here with what is empty, so that a space typed at the end stays, and a button with one of its two halves.
  const text = (label: string, value: string, placeholder: string, max: number, set: (value: string) => void, options: { hint?: string; rows?: number } = {}) => (
    <Field label={label} hint={options.hint}>
      {(id, hint) => {
        const shared = { id, dir: value ? ('auto' as const) : languageDirection(language), lang: language, maxLength: max, placeholder, disabled, value, 'aria-describedby': hint };
        return options.rows ? <Textarea {...shared} rows={options.rows} className="min-h-0" onChange={(event) => set(event.target.value)} /> : <Input {...shared} onChange={(event) => set(event.target.value)} />;
      }}
    </Field>
  );
  const card = (which: 'middleCard' | 'endCard', where: string) => {
    const said: Card = words[which] ?? {};
    const set = (patch: Partial<Card>) => onChange({ ...words, [which]: { ...said, ...patch } });
    return (
      <Group title={`The card ${where}`} open={Boolean(words[which])} onOpen={() => onView('reader')}>
        {text(`Title of the card ${where}`, said.title ?? '', headline, 200, (title) => set({ title }))}
        {text(`Text of the card ${where}`, said.text ?? '', r.cardText, 1000, (value) => set({ text: value }), { rows: 2 })}
        {text(`Button of the card ${where}`, said.button ?? '', s.button, 80, (button) => set({ button }))}
      </Group>
    );
  };
  const own = words.ownButton;
  return (
    <div className="space-y-5">
      {text('Headline', words.headline ?? '', headline, 200, (value) => onChange({ ...words, headline: value }))}
      {text('Description in this language', words.description ?? '', listDescription, 2000, (description) => onChange({ ...words, description }), { rows: 2, ...(listDescription ? {} : { hint: 'Left empty, there is none.' }) })}
      {text('Label of the button that subscribes', words.formButton ?? '', s.button, 80, (formButton) => onChange({ ...words, formButton }))}
      {form.asks.trackingConsent ? text('Words of the box about tracking', words.trackingConsent ?? '', s.trackingConsent.replace('{sender}', form.name), 1000, (trackingConsent) => onChange({ ...words, trackingConsent }), { rows: 2, hint: 'Kept in the consent of whoever ticks it. Say what is recorded, and by whom.' }) : null}
      <Group title="The button and the bar of an issue" open={Boolean(words.subscribeButton || words.shareBar)} onOpen={() => onView('reader')}>
        {text('Button at the top', words.subscribeButton ?? '', s.button, 80, (subscribeButton) => onChange({ ...words, subscribeButton }))}
        {text('Above the bar to share', words.shareBar ?? '', r.share, 200, (shareBar) => onChange({ ...words, shareBar }))}
      </Group>
      {card('middleCard', 'in the middle')}
      {card('endCard', 'at the end')}
      <Group title="Your own button" open={Boolean(own) || form.pages.ownButton} onOpen={() => onView('reader')}>
        {text('Label of your button', own?.label ?? '', '', 80, (label) => onChange({ ...words, ownButton: { label, url: own?.url ?? '' } }))}
        <Field label="Where it leads" hint={form.pages.ownButton ? undefined : 'It is off: switch it on among its pages, below.'}>
          {(id, hint) => <Input id={id} type="url" dir="ltr" maxLength={2000} placeholder="https://example.com" aria-describedby={hint} disabled={disabled} value={own?.url ?? ''} onChange={(event) => onChange({ ...words, ownButton: { label: own?.label ?? '', url: event.target.value.trim() } })} />}
        </Field>
        {own ? <Problem>{ownButtonProblem(words)}</Problem> : null}
      </Group>
    </div>
  );
}
function Group({ title, open, onOpen, children }: { title: string; open: boolean; onOpen: () => void; children: ReactNode }) {
  // As it is when the language is chosen: it does not close under whoever empties a field.
  const [first] = useState(open);
  return (
    <details open={first} className="rounded-md border px-3 py-2.5 text-sm" onToggle={(event) => event.currentTarget.open && !first && onOpen()}>
      <summary className="font-medium">{title}</summary>
      <div className="mt-3 space-y-4">{children}</div>
    </details>
  );
}

// --- Deleting it (EM-037, EM-460) -----------------------------------------------------------------------------

function Deletion({ newsletter, isAdmin }: { newsletter: Newsletter; isAdmin: boolean }) {
  const [asking, setAsking] = useState(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-5 text-sm">
      <p className="min-w-0 max-w-[72ch] flex-1 basis-72 text-muted-foreground">{isAdmin ? 'Deleting a newsletter closes its pages, and deletes its list, its issues and their reports.' : 'Only an Admin deletes a newsletter.'}</p>
      {isAdmin ? (
        <Button type="button" size="sm" variant="destructive-outline" onClick={() => setAsking(true)}>
          <TrashIcon />
          Delete the newsletter
        </Button>
      ) : null}
      {asking ? <DeleteDialog newsletter={newsletter} onClose={() => setAsking(false)} /> : null}
    </div>
  );
}

function DeleteDialog({ newsletter, onClose }: { newsletter: Newsletter; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  // As it is now: the page may have been open for an hour.
  const impact = useQuery({ queryKey: peopleKey(database.id, 'newsletter-impact', newsletter.id), queryFn: () => newslettersApi.impact(database.id, newsletter.id), refetchOnMount: 'always', gcTime: 0 });
  const remove = useAct({
    mutationFn: () => newslettersApi.remove(database.id, newsletter.id, impact.data!.name),
    onSuccess: () => {
      toast.success('The newsletter is deleted.');
      go({ open: null, on: null }, { replace: true, settled: true });
      void refresh();
    },
    onError: () => void impact.refetch(),
  });
  const { data } = impact;
  const uses = data?.usedBy ?? 0;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !remove.isPending && onClose()}
      title={`Delete ${data?.name ?? newsletter.name}?`}
      confirmLabel="Delete the newsletter"
      {...(data && uses === 0 ? { confirmText: data.name } : {})}
      blocked={!data || uses > 0}
      pending={remove.isPending}
      onConfirm={() => remove.mutate()}
      description={
        !data ? (
          <p>Counting what goes with it.</p>
        ) : uses > 0 ? (
          <p className="text-destructive">
            {pluralize(uses, 'issue or campaign', 'issues or campaigns')} of it {uses === 1 ? 'is' : 'are'} scheduled or under way. Stop {uses === 1 ? 'it' : 'them'}, or make {uses === 1 ? 'it a draft' : 'them drafts'} again, before you delete the newsletter.
          </p>
        ) : (
          <>
            <p>
              Its subscribe page, its archive, the pages of its issues and its feed answer 404 at once, and its address is free for another newsletter.
            </p>
            <p>
              Its list goes with it: the subscriptions of {people(data.readers.subscribed)}{data.readers.pending > 0 ? `, and of ${data.readers.pending.toLocaleString()} waiting to confirm` : ''}{data.readers.unsubscribed > 0 ? `. Who left it, ${people(data.readers.unsubscribed)}, is not remembered` : ''}. The contacts stay.
            </p>
            <p>
              {data.issues === 0 ? 'It has no issue.' : `${pluralize(data.issues, 'issue')} ${data.issues === 1 ? 'goes' : 'go'} too${data.reports > 0 ? `, with ${pluralize(data.reports, 'report')}` : ''}. The messages that were sent stay in the log.`}
            </p>
          </>
        )
      }
    >
      {impact.error ? <Failed error={impact.error} retry={impact.refetch} /> : null}
      <ActProblem error={remove.error} lost="No answer came. Look at the newsletters: it may be gone." />
    </ConfirmDialog>
  );
}
