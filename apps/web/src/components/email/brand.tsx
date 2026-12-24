import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { BRAND_LINKS, DEFAULT_BRAND, type Block, type BrandColors, type BrandLinkKind, type Content } from '@inlet/shared/email';
import { sameValue } from '@/lib/email-blocks';
import { messagesApi, type BrandDraft, type BrandView } from '@/lib/email-messages';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { languageName } from '@/lib/format';
import { ActProblem, DeliveryLink } from './delivery-parts';
import { PickMedia } from './media-parts';
import { Preview } from './preview';
import { Failed, Field, focusNext, peopleKey, Toggle, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { useBrands } from './templates';

/** A brand (EM-425): every field of it, with a message beside them that wears what is on the page and is not saved yet. */

const FIELDS: (keyof BrandDraft)[] = ['name', 'logoMediaId', 'iconMediaId', 'light', 'dark', 'typeface', 'headerAlign', 'cornerRadius', 'links', 'footerText', 'sentWithInlet'];
const draftOf = (brand: BrandView | null, name: string): BrandDraft => {
  const { logo, icon, ...defaults } = DEFAULT_BRAND;
  const from: BrandDraft = brand ?? { ...defaults, name, logoMediaId: null, iconMediaId: null };
  return Object.fromEntries(FIELDS.map((field) => [field, from[field]])) as BrandDraft;
};

/** What a brand touches: each colour, the type, a corner, a link and the footer. */
const SAMPLE: Block[] = [
  { type: 'heading', level: 1, text: 'A message in this brand' },
  { type: 'text', text: 'Hello {{first_name}}, this is how a paragraph reads, with a [link](https://example.com) in it.' },
  { type: 'button', label: 'A button', href: 'https://example.com' },
  { type: 'callout', blocks: [{ type: 'text', text: 'A callout, for what is worth noticing.' }] },
  { type: 'quote', text: 'A quote, with its line beside it.' },
];

export function BrandPage({ brandId }: { brandId: string | null }) {
  const { canEdit } = usePeople();
  const brands = useBrands();
  if (brandId === null) return canEdit ? <BrandForm brand={null} /> : <EmptyState title="A Creator or Admin writes brands" />;
  if (brands.isLoading) return <Skeleton className="h-96" />;
  const brand = brands.data?.find((one) => one.id === brandId);
  if (!brand) {
    return (
      <div className="space-y-5">
        <ViewHeader back="Templates and media" title={brands.data ? 'No such brand' : 'This brand could not be read'} />
        {brands.data ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={brands.error} retry={brands.refetch} />}
      </div>
    );
  }
  return <BrandForm key={brand.id} brand={brand} />;
}

function BrandForm({ brand }: { brand: BrandView | null }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const [before, setBefore] = useState(() => draftOf(brand, database.name));
  const [form, setForm] = useState(before);
  const [deleting, setDeleting] = useState(false);
  const [pictures, setPictures] = useState<Record<string, string>>({});
  const [footers, setFooters] = useState(() => Object.entries(before.footerText).map(([language, text]) => ({ language, text })));
  const add = useRef<HTMLButtonElement>(null);
  const set = (patch: Partial<BrandDraft>) => setForm({ ...form, ...patch });
  const whole: BrandDraft = { ...form, footerText: Object.fromEntries(footers.filter(({ language, text }) => languageName(language) && text.trim()).map(({ language, text }) => [language.trim(), text])) };
  // Only what this person changed is sent.
  const change = Object.fromEntries(FIELDS.filter((field) => !sameValue(whole[field], before[field])).map((field) => [field, whole[field]])) as Partial<BrandDraft>;
  const unnamed = footers.some(({ language, text }) => text.trim() !== '' && languageName(language) === null);
  const changed = Object.keys(change).length > 0 || unnamed;
  const save = useAct({
    mutationFn: () => (brand ? messagesApi.changeBrand(database.id, brand.id, change) : messagesApi.createBrand(database.id, whole)),
    onSuccess: async (saved) => {
      const held = draftOf(saved, '');
      setBefore(held);
      setForm(held);
      setFooters(Object.entries(held.footerText).map(([language, text]) => ({ language, text })));
      queryClient.setQueryData<BrandView[]>(peopleKey(database.id, 'brands', 'whole'), (all) => (all ? [...all.filter(({ id }) => id !== saved.id), saved] : all));
      toast.success(brand ? 'Brand saved. What is published keeps the look it had.' : 'Brand created. Choose it on a sender.');
      if (!brand) go({ open: saved.id }, { replace: true, settled: true });
      await refresh();
    },
  });
  const remove = useAct({
    mutationFn: () => messagesApi.deleteBrand(database.id, brand!.id),
    onSuccess: () => {
      toast.success('Brand deleted.');
      go({ open: null }, { replace: true, settled: true });
      void refresh();
    },
  });

  // What cannot be shown yet, such as half a colour, keeps the last look that could.
  const last = useRef(whole);
  const presentable = [whole.light, whole.dark].every((colours) => Object.values(colours).every((colour) => /^#[0-9a-f]{6}$/i.test(colour))) && whole.name.trim() !== '' && whole.links.every(({ url }) => /^https?:\/\/[^\s/]+/.test(url));
  if (presentable) last.current = whole;
  const shown = JSON.stringify(last.current);
  const content: Content = useMemo(() => ({ [database.defaultLanguage]: { format: 'blocks', subject: 'How your messages look', preheader: '', blocks: SAMPLE } }), [database.defaultLanguage]);
  const ask = useMemo(() => ({ content, kind: 'marketing' as const, brand: JSON.parse(shown) as BrandDraft }), [content, shown]);

  const colour = (theme: 'light' | 'dark', name: keyof BrandColors, label: string) => (
    <Field key={name} label={label}>
      {(id) => (
        <div className="flex gap-1.5">
          <input type="color" aria-label={`${label}, ${theme} theme, by eye`} className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-input bg-card p-1" value={/^#[0-9a-f]{6}$/i.test(form[theme][name]) ? form[theme][name].toLowerCase() : '#000000'} onChange={(event) => set({ [theme]: { ...form[theme], [name]: event.target.value.toUpperCase() } })} />
          <Input id={id} className="font-mono text-[12.5px]" required pattern="#[0-9A-Fa-f]{6}" title="A colour such as #1A2B3C" maxLength={7} spellCheck={false} value={form[theme][name]} onChange={(event) => set({ [theme]: { ...form[theme], [name]: event.target.value } })} />
        </div>
      )}
    </Field>
  );
  const picture = (field: 'logoMediaId' | 'iconMediaId', label: string, explains: string) => {
    const id = form[field];
    const url = id === null ? null : (pictures[id] ?? (field === 'logoMediaId' ? brand?.logo?.url : brand?.icon) ?? null);
    return (
      <div className="space-y-2">
        <p className="text-sm font-medium">{label}</p>
        <div className="flex flex-wrap items-center gap-2">
          {url ? <img src={url} alt="" className="h-10 max-w-40 rounded-sm border bg-white object-contain p-1" /> : <span className="text-[13px] text-muted-foreground">{id === null ? 'None' : 'Chosen'}</span>}
          {canEdit ? (
            <>
              <PickMedia onPick={(media) => (setPictures({ ...pictures, [media.id]: media.url }), set({ [field]: media.id }))}>{id === null ? `Choose the ${label.toLowerCase()}` : 'Choose another'}</PickMedia>
              {id === null ? null : (
                <Button type="button" size="sm" variant="ghost" onClick={() => set({ [field]: null })}>
                  Remove
                </Button>
              )}
            </>
          ) : null}
        </div>
        <p className="text-[13px] text-muted-foreground">{explains}</p>
      </div>
    );
  };
  const choice = <T extends string>(label: string, field: 'typeface' | 'headerAlign' | 'cornerRadius', options: [T, string][]) => (
    <Field label={label}>
      {(id) => (
        <select id={id} className="select-native w-full" value={form[field]} onChange={(event) => set({ [field]: event.target.value })}>
          {options.map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
        </select>
      )}
    </Field>
  );

  return (
    <div className="space-y-5" data-testid="brand-page">
      <ViewHeader
        back="Templates and media"
        title={brand ? brand.name : 'New brand'}
        meta={
          brand ? (
            brand.usedBySenders.length === 0 ? (
              <span>
                No sender uses it yet. Choose it on <DeliveryLink panel="domains">a sender</DeliveryLink>.
              </span>
            ) : (
              <span>
                Used by{' '}
                {brand.usedBySenders.map(({ id, label }, index) => (
                  <span key={id}>
                    {index > 0 ? ', ' : ''}
                    <DeliveryLink panel="domains" open={id}>
                      {label}
                    </DeliveryLink>
                  </span>
                ))}
              </span>
            )
          ) : undefined
        }
        actions={
          canEdit && brand ? (
            <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
              <TrashIcon />
              Delete
            </Button>
          ) : undefined
        }
      />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <fieldset disabled={!canEdit} className="min-w-0 space-y-5">
            <Card>
              <CardHeader>
                <CardTitle>Name and pictures</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <Field label="Name" hint="Shown at the top of messages when there is no logo.">
                  {(id, hint) => <Input id={id} required maxLength={120} aria-describedby={hint} value={form.name} onChange={(event) => set({ name: event.target.value })} />}
                </Field>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {picture('logoMediaId', 'Logo', 'Shown 40 pixels high. Take one that reads on a dark ground too.')}
                  {picture('iconMediaId', 'Icon', 'For the browser tab of pages. Messages have no place for it.')}
                </div>
                {choice('Logo or name', 'headerAlign', [['start', 'At the start of the line'], ['center', 'Centred']])}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Colours</CardTitle>
                <CardDescription>Text that could not be read on its ground is shown in black or white instead.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                {(['light', 'dark'] as const).map((theme) => (
                  <fieldset key={theme} className="space-y-3">
                    <legend className="text-sm font-medium">{theme === 'light' ? 'Light' : 'Dark, for whoever reads in the dark'}</legend>
                    <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">{[colour(theme, 'accent', 'Accent'), colour(theme, 'background', 'Background'), colour(theme, 'surface', 'Surface'), colour(theme, 'text', 'Text')]}</div>
                  </fieldset>
                ))}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {choice('Type', 'typeface', [['sans', 'Sans serif'], ['serif', 'Serif'], ['mono', 'Monospaced']])}
                  {choice('Corners', 'cornerRadius', [['sharp', 'Sharp'], ['soft', 'Soft'], ['round', 'Round']])}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Footer</CardTitle>
                <CardDescription>Under every message, with the postal address of the sender and, in marketing, the link to leave.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <fieldset className="space-y-2.5">
                  <legend className="text-sm font-medium">Links</legend>
                  {form.links.map((link, index) => (
                    <div key={index} className="flex gap-2" data-testid="brand-link">
                      <select className="select-native w-36 shrink-0" aria-label={`Kind of link ${index + 1}`} value={link.kind} onChange={(event) => set({ links: form.links.map((one, at) => (at === index ? { ...one, kind: event.target.value as BrandLinkKind } : one)) })}>
                        {(Object.entries(BRAND_LINKS) as [BrandLinkKind, string | null][]).map(([kind, words]) => (
                          <option key={kind} value={kind}>
                            {words ?? 'Website'}
                          </option>
                        ))}
                      </select>
                      <Input aria-label={`Address of link ${index + 1}`} type="url" required placeholder="https://" value={link.url} onChange={(event) => set({ links: form.links.map((one, at) => (at === index ? { ...one, url: event.target.value } : one)) })} />
                      <Button type="button" size="icon" variant="ghost" aria-label={`Remove link ${index + 1}`} onClick={() => (set({ links: form.links.filter((_, at) => at !== index) }), focusNext(add))}>
                        <TrashIcon />
                      </Button>
                    </div>
                  ))}
                  {form.links.length < 12 ? (
                    <Button ref={add} type="button" size="sm" variant="outline" onClick={() => set({ links: [...form.links, { kind: 'website', url: '' }] })}>
                      <PlusIcon />
                      Add a link
                    </Button>
                  ) : null}
                </fieldset>
                <fieldset className="space-y-3">
                  <legend className="text-sm font-medium">Text</legend>
                  {footers.map((footer, index) => (
                    <div key={index} className="space-y-2.5 rounded-md border p-3" data-testid="brand-footer">
                      <div className="flex items-end gap-2">
                        <Field label="Language code" className="flex-1" hint={languageName(footer.language) ?? 'Such as en, fr or de.'}>
                          {(id, hint) => <Input id={id} maxLength={35} required={footer.text.trim() !== ''} spellCheck={false} aria-describedby={hint} aria-invalid={footer.language !== '' && languageName(footer.language) === null} value={footer.language} onChange={(event) => setFooters(footers.map((one, at) => (at === index ? { ...one, language: event.target.value } : one)))} />}
                        </Field>
                        <Button type="button" size="icon" variant="ghost" className="mb-6" aria-label={`Remove the text in ${languageName(footer.language) ?? 'this language'}`} onClick={() => setFooters(footers.filter((_, at) => at !== index))}>
                          <TrashIcon />
                        </Button>
                      </div>
                      <Field label="Text">{(id) => <Textarea id={id} rows={2} className="min-h-0" dir="auto" maxLength={1000} value={footer.text} onChange={(event) => setFooters(footers.map((one, at) => (at === index ? { ...one, text: event.target.value } : one)))} />}</Field>
                    </div>
                  ))}
                  <Button type="button" size="sm" variant="outline" onClick={() => setFooters([...footers, { language: footers.length === 0 ? database.defaultLanguage : '', text: '' }])}>
                    <PlusIcon />
                    {footers.length === 0 ? 'Add a text' : 'Add another language'}
                  </Button>
                </fieldset>
                <Toggle checked={form.sentWithInlet} onChange={(sentWithInlet) => set({ sentWithInlet })} label="Say that messages are sent with Inlet" explains="A line at the end of the footer. Off unless you want it." />
              </CardContent>
            </Card>
            <ActProblem error={save.error} />
            {canEdit ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" disabled={save.isPending || (brand !== null && !changed)}>
                  {brand ? 'Save the brand' : 'Create the brand'}
                </Button>
                {brand && changed ? <span className="text-[13px] text-muted-foreground">Not saved yet</span> : null}
              </div>
            ) : (
              <p className="text-[13px] text-muted-foreground">A Creator or Admin changes brands.</p>
            )}
          </fieldset>
          <AskBeforeLeaving when={canEdit && changed && !save.isPending} lost={brand ? `What you changed in ${brand.name} is lost.` : 'The brand is not created yet.'} />
        </form>
        <Card className="xl:sticky xl:top-[4.25rem]">
          <CardHeader>
            <CardTitle>How messages look</CardTitle>
            <CardDescription>With what is on this page, saved or not.</CardDescription>
          </CardHeader>
          <CardContent>
            <Preview ask={ask} />
          </CardContent>
        </Card>
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${brand?.name ?? ''}?`}
        confirmLabel="Delete the brand"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={
          <>
            <p>{brand && brand.usedBySenders.length > 0 ? `${brand.usedBySenders.map(({ label }) => label).join(', ')} ${brand.usedBySenders.length === 1 ? 'goes' : 'go'} back to the plain look: black on white, with the name of this email database.` : 'No sender uses it.'}</p>
            <p>What was published with it keeps its look. Its pictures stay in the library.</p>
          </>
        }
      >
        <ActProblem error={remove.error} />
      </ConfirmDialog>
    </div>
  );
}
