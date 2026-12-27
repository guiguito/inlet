import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { newsletterSlugSchema, WORDS_LANGUAGES } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { newslettersApi, type Newsletter } from '@/lib/email-newsletters';
import { languageName } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { CalendarLink } from './calendar';
import { ActProblem, useSenders } from './delivery-parts';
import { Failed, Field, peopleKey, useAct, useLists, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { useSettled } from './preview';
import { cityOf, readerZone } from './sending-parts';
import { useBrands } from './templates';

/** The newsletters of an email database, and how one begins (EM-460). */

export function useNewsletters() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'newsletters'), queryFn: () => newslettersApi.all(database.id) });
}

export function NewslettersPanel() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const newsletters = useNewsletters();
  const create = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-newsletter' })}>
        <PlusIcon />
        New newsletter
      </Link>
    </Button>
  ) : undefined;
  const rows = newsletters.data ?? [];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-[15px] font-semibold">Newsletters</h2>
          <p className="max-w-[72ch] text-sm text-muted-foreground">Something people subscribe to and read, by email and on the web, one issue after another.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <CalendarLink />
          {rows.length > 0 ? create : null}
        </div>
      </div>
      {newsletters.isLoading ? (
        <Skeleton className="h-64" />
      ) : !newsletters.data ? (
        <Failed error={newsletters.error} retry={newsletters.refetch} />
      ) : rows.length === 0 ? (
        <EmptyState title="No newsletter yet" description={canEdit ? 'Create one, and share its subscribe page. Nothing is sent before you write an issue, see how many people receive it, and press.' : 'A Creator or Admin creates newsletters.'} action={create} />
      ) : (
        <Card>
          <Table>
            <caption className="sr-only">Newsletters, by name</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Readers</TableHead>
                <TableHead className="text-right">Waiting to confirm</TableHead>
                <TableHead className="text-right">Issues</TableHead>
                <TableHead>Languages</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((one) => (
                <TableRow key={one.id} data-testid="newsletter-row">
                  <TableCell className="min-w-52 max-w-md">
                    <Link className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline" to={to({ open: one.id })}>
                      {one.name}
                    </Link>
                    <span className="block truncate font-mono text-xs text-muted-foreground">/n/{one.slug}</span>
                  </TableCell>
                  <TableCell className="numeric text-right">{one.readers.subscribed.toLocaleString()}</TableCell>
                  <TableCell className="numeric text-right">{one.readers.pending.toLocaleString()}</TableCell>
                  <TableCell className="numeric text-right">{one.issues.toLocaleString()}</TableCell>
                  <TableCell className="min-w-32 max-w-56">{languagesText(one.languages)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
const languagesText = (codes: string[]) => `${codes.slice(0, 3).map((code) => languageName(code) ?? code).join(', ')}${codes.length > 3 ? ` and ${codes.length - 3} more` : ''}`;

// --- Fields that a new one and its settings share -----------------------------------------------------

/** What is wrong with an address as it is typed, or null. */
export const slugProblem = (slug: string): string | null => {
  const read = newsletterSlugSchema.safeParse(slug);
  return read.success ? null : read.error.issues[0]!.message;
};
/** Another newsletter has it, of this email database or of another one of the deployment. */
export const isTaken = (error: unknown): boolean => error instanceof ApiError && error.code === 'name_conflict' && error.details.some(({ path }) => path === 'slug');

/** EM-460: the address of its pages. `taken`: the one that was refused, for which a free one is offered. */
export function SlugField({ slug, onChange, before, taken, hint, disabled = false }: { slug: string; onChange: (slug: string) => void; /** What stands before it: the address of the deployment, or of the link domain. */ before: string; taken: string | null; hint: ReactNode; disabled?: boolean }) {
  const { database } = usePeople();
  const field = useRef<HTMLInputElement>(null);
  const problem = slug === '' ? null : slugProblem(slug);
  const refused = taken !== null && taken === slug;
  const free = useQuery({ queryKey: ['email-free-slug', database.id, taken], queryFn: () => newslettersApi.freeSlug(database.id, taken!), enabled: refused, gcTime: 0 });
  return (
    <div className="space-y-2" data-testid="slug-field">
      <Field label="Address of its pages" hint={problem ? <span className="text-destructive">{problem}</span> : hint}>
        {(id, hintId) => (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="hidden max-w-[50%] shrink truncate font-mono text-[12.5px] text-muted-foreground sm:block" title={before}>
              {before}
            </span>
            <Input ref={field} id={id} className="min-w-0 flex-1 font-mono text-[12.5px]" maxLength={64} autoComplete="off" spellCheck={false} aria-describedby={hintId} aria-invalid={problem !== null || refused} disabled={disabled} value={slug} onChange={(event) => onChange(event.target.value)} />
          </div>
        )}
      </Field>
      {refused ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
          <p className="text-destructive">Another newsletter has this address. Nothing was saved.</p>
          {free.data ? (
            <Button type="button" size="sm" variant="outline" className="max-w-full" onClick={() => (onChange(free.data), field.current?.focus())}>
              <span className="truncate">Use {free.data}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function TimezoneSelect({ id, value, onChange, disabled = false }: { id: string; value: string; onChange: (timezone: string) => void; disabled?: boolean }) {
  const zones = useMemo(() => [...new Set([value, readerZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].sort(), [value]);
  return (
    <select id={id} className="select-native w-full" disabled={disabled} value={value} onChange={(event) => onChange(event.target.value)}>
      {zones.map((zone) => (
        <option key={zone} value={zone}>
          {zone.replaceAll('_', ' ')}
        </option>
      ))}
    </select>
  );
}

export function SenderAndBrand({ senderId, brandId, onChange, disabled = false }: Pick<Newsletter, 'senderId' | 'brandId'> & { onChange: (patch: Partial<Pick<Newsletter, 'senderId' | 'brandId'>>) => void; disabled?: boolean }) {
  const [senders, brands] = [useSenders(), useBrands()];
  const usual = senders.data?.find(({ defaultOf }) => defaultOf.includes('marketing'));
  const gone = (id: string | null, known: { id: string }[] | undefined, words: string) => (id && known && !known.some((one) => one.id === id) ? <option value={id}>{words}</option> : null);
  const sender = senderId ? senders.data?.find(({ id }) => id === senderId) : usual;
  return (
    <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
      <Field label="Sender" hint={sender ? <span className="break-words">{sender.fromName} &lt;{sender.fromAddress}&gt;</span> : undefined}>
        {(id, hint) => (
          <select id={id} className="select-native w-full" aria-describedby={hint} disabled={disabled} value={senderId ?? ''} onChange={(event) => onChange({ senderId: event.target.value || null })}>
            <option value="">The usual one{usual ? `: ${usual.label}` : ''}</option>
            {gone(senderId, senders.data, 'A sender since deleted')}
            {(senders.data ?? []).map((one) => (
              <option key={one.id} value={one.id}>
                {one.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Brand" hint="The look of its issues and its pages. The message that asks to confirm keeps that of the sender.">
        {(id, hint) => (
          <select id={id} className="select-native w-full" aria-describedby={hint} disabled={disabled} value={brandId ?? ''} onChange={(event) => onChange({ brandId: event.target.value || null })}>
            <option value="">That of the sender</option>
            {gone(brandId, brands.data, 'A brand since deleted')}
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

// --- A new one ------------------------------------------------------------------------------------------

/** Nothing is made until it is asked for (EM-405). Its subscribe page is open as soon as it is, which is said before. */
export function NewNewsletter() {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const lists = useLists();
  const [name, setName] = useState('');
  /** Null: made of the name. */
  const [typedSlug, setTypedSlug] = useState<string | null>(null);
  const [taken, setTaken] = useState<string | null>(null);
  const [rest, setRest] = useState({ description: '', timezone: database.timezone, defaultLanguage: database.defaultLanguage, senderId: null as string | null, brandId: null as string | null });
  const settled = useSettled(name.trim(), 300);
  const proposed = useQuery({ queryKey: ['email-free-slug', database.id, 'name', settled], queryFn: () => newslettersApi.freeSlug(database.id, settled), enabled: canEdit && settled !== '', gcTime: 0, placeholderData: (before) => before });
  const slug = typedSlug ?? (name.trim() ? (proposed.data ?? '') : '');
  const create = useAct({
    // An address that nobody typed is made by the server, which keeps it free of a newsletter made meanwhile.
    mutationFn: () => newslettersApi.create(database.id, { ...rest, name: name.trim(), ...(typedSlug === null ? {} : { slug: typedSlug }) }),
    onSuccess: (made) => {
      go({ open: made.id }, { replace: true, settled: true });
      toast.success('Created. Its subscribe page is open.');
      void refresh();
    },
    onError: (error) => setTaken(isTaken(error) ? slug : null),
  });
  const missing = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (taken) missing.current?.querySelector('input')?.focus();
  }, [taken]);
  if (!canEdit) return <EmptyState title="A Creator or Admin creates newsletters" />;
  const twin = lists.data?.some((list) => list.name.trim().toLowerCase() === name.trim().toLowerCase() && list.newsletterId === null);
  return (
    <div className="space-y-5">
      <ViewHeader back="Newsletters" title="New newsletter" />
      <Card>
        <CardContent className="pt-5">
          <form
            className="max-w-3xl space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim() && (typedSlug === null || slugProblem(typedSlug) === null)) create.mutate();
            }}
          >
            <Field label="Name" hint="Readers see it on its pages, in its messages and where they unsubscribe.">
              {(id, hint) => <Input id={id} required dir="auto" maxLength={200} autoComplete="off" aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
            </Field>
            {twin ? <p role="note" className="text-[13px]">You have a list of this name. A newsletter has a list of its own, which begins empty: to bring people over, export them and import them to it.</p> : null}
            <div ref={missing}>
              <SlugField slug={slug} before="/n/" taken={taken} onChange={(next) => setTypedSlug(next === '' ? null : next)} hint="Made of the name. You can change it later: the former address then leads to the new one." />
            </div>
            <Field label="Description (optional)" hint="On the subscribe page, under the headline.">
              {(id, hint) => <Textarea id={id} rows={2} className="min-h-0" dir="auto" maxLength={2000} aria-describedby={hint} value={rest.description} onChange={(event) => setRest({ ...rest, description: event.target.value })} />}
            </Field>
            <SenderAndBrand senderId={rest.senderId} brandId={rest.brandId} onChange={(patch) => setRest({ ...rest, ...patch })} />
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <Field label="Timezone" hint={`Its issues leave by the clocks of ${cityOf(rest.timezone)}.`}>{(id) => <TimezoneSelect id={id} value={rest.timezone} onChange={(timezone) => setRest({ ...rest, timezone })} />}</Field>
              <Field label="Default language" hint="Whoever reads another that you do not write gets this one. Add others in its settings.">
                {(id, hint) => <LanguageSelect id={id} describedBy={hint} value={rest.defaultLanguage} onChange={(defaultLanguage) => setRest({ ...rest, defaultLanguage })} />}
              </Field>
            </div>
            <p className="max-w-[72ch] text-sm text-muted-foreground">It comes with a list of its own, whose readers confirm their address, and with a subscribe page that anybody can open at once. Nothing is sent.</p>
            {taken ? null : <ActProblem error={create.error} lost="No answer came. Look at the newsletters before you try again: it may be there." />}
            <Button type="submit" disabled={create.isPending || name.trim() === '' || (typedSlug !== null && slugProblem(typedSlug) !== null)}>
              Create the newsletter
            </Button>
            <AskBeforeLeaving when={(name.trim() !== '' || rest.description.trim() !== '') && !create.isPending && !create.isSuccess} lost="The newsletter is not created yet, and what you typed is lost." />
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

/** The languages Inlet speaks, and whichever one is there already. */
export function LanguageSelect({ id, value, onChange, describedBy, disabled = false, among }: { id: string; value: string; onChange: (code: string) => void; describedBy?: string | undefined; disabled?: boolean; among?: readonly string[] }) {
  const codes = useMemo(() => [...new Set([value, ...(among ?? WORDS_LANGUAGES)])].map((code) => ({ code, name: languageName(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name)), [value, among]);
  return (
    <select id={id} className="select-native w-full" aria-describedby={describedBy} disabled={disabled} value={value} onChange={(event) => onChange(event.target.value)}>
      {codes.map(({ code, name }) => (
        <option key={code} value={code}>
          {name}
        </option>
      ))}
    </select>
  );
}
