import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Edition } from '@inlet/shared/email';
import { messagesApi, type Purpose } from '@/lib/email-messages';
import { formatRelative, pluralize } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { emptyLike } from './content-editor';
import { ActProblem } from './delivery-parts';
import { MediaCaption, MediaGrid, Picture, UploadButton } from './media-parts';
import { calledLanguage, useTemplates } from './message-words';
import { Choice, Failed, Field, peopleKey, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { PURPOSES, PublishedState } from './template';
import { FORMATS } from './template-more';

/** Templates, brands and the media library in one place (hub 8.1): what a message is made of. */

export function useBrands() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'brands', 'whole'), queryFn: () => messagesApi.brands(database.id) });
}

export function TemplatesPanel() {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  const templates = useTemplates();
  const brands = useBrands();
  const create = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-template' })}>
        <PlusIcon />
        New template
      </Link>
    </Button>
  ) : undefined;
  return (
    <div className="space-y-6">
      <section className="space-y-4" aria-labelledby="templates-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 id="templates-title" className="text-[15px] font-semibold">
              Templates
            </h2>
            <p className="max-w-[72ch] text-sm text-muted-foreground">The words of a message, in every language you write to. Your code names a template by its key, and what you publish here is what it sends.</p>
          </div>
          {create}
        </div>
        {templates.isLoading ? (
          <Skeleton className="h-48" />
        ) : !templates.data ? (
          <Failed error={templates.error} retry={templates.refetch} />
        ) : templates.data.templates.length === 0 ? (
          <EmptyState title="No templates" description={canEdit ? 'Begin with a receipt, an alert or a blank page.' : 'A Creator or Admin writes them.'} action={create} />
        ) : (
          <Card>
            <Table>
              <caption className="sr-only">Templates</caption>
              <TableHeader>
                <TableRow>
                  <TableHead>Template</TableHead>
                  <TableHead>For</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Languages</TableHead>
                  <TableHead>Last used</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {templates.data.templates.map((template) => (
                  <TableRow key={template.id} data-testid="template-row">
                    <TableCell className="min-w-52 max-w-md">
                      <Link className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline" to={to({ open: template.id })}>
                        {template.name}
                      </Link>
                      <p className="truncate font-mono text-xs text-muted-foreground">{template.key}</p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{PURPOSES[template.purpose].label}</TableCell>
                    <TableCell className="min-w-40">
                      <PublishedState template={template} />
                    </TableCell>
                    <TableCell className="min-w-32 max-w-64">{template.languages.length > 3 ? pluralize(template.languages.length, 'language') : template.languages.map(calledLanguage).join(', ')}</TableCell>
                    <TableCell className="whitespace-nowrap">{template.purpose !== 'transactional' ? '—' : template.lastUsedAt ? formatRelative(template.lastUsedAt) : 'Never'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </section>

      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card>
          <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5">
              <CardTitle>Brands</CardTitle>
              <CardDescription>The logo, colours and footer around the words. A sender uses one.</CardDescription>
            </div>
            {canEdit ? (
              <Button size="sm" variant="outline" asChild>
                <Link to={to({ open: 'new-brand' })}>
                  <PlusIcon />
                  New brand
                </Link>
              </Button>
            ) : null}
          </CardHeader>
          <CardContent>
            {brands.isLoading ? (
              <Skeleton className="h-16" />
            ) : !brands.data ? (
              <Failed error={brands.error} retry={brands.refetch} />
            ) : brands.data.length === 0 ? (
              <p className="text-sm text-muted-foreground">None yet. Messages show the name of this email database in black on white.</p>
            ) : (
              <ul className="divide-y">
                {brands.data.map((brand) => (
                  <li key={brand.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0" data-testid="brand-row">
                    <span aria-hidden="true" className="flex shrink-0 overflow-hidden rounded-md border">
                      {[brand.light.accent, brand.light.surface, brand.dark.accent, brand.dark.surface].map((colour, index) => (
                        <span key={index} className="h-7 w-3" style={{ backgroundColor: colour }} />
                      ))}
                    </span>
                    <div className="min-w-0 flex-1">
                      <Link className="block truncate text-sm font-medium underline-offset-4 hover:underline" to={to({ open: brand.id })}>
                        {brand.name}
                      </Link>
                      <p className="truncate text-[13px] text-muted-foreground">{brand.usedBySenders.length === 0 ? 'No sender uses it' : `Used by ${brand.usedBySenders.map(({ label }) => label).join(', ')}`}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <MediaCard />
      </div>
    </div>
  );
}

/** EM-432: the newest first, a page at a time, where they are found. */
function MediaCard() {
  const { canEdit } = usePeople();
  const { to, go } = usePlace();
  const refresh = useRefresh();
  const [q, setQ] = useState('');
  return (
    <Card data-testid="media-card">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Media</CardTitle>
          <CardDescription>The pictures of your messages. Each is public: whoever has its address can see it.</CardDescription>
        </div>
        {canEdit ? <UploadButton onDone={(media) => (void refresh(), go({ open: media.id }))} /> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <Input type="search" aria-label="Search the media by name or alternative text" placeholder="Search by name or alternative text" value={q} onChange={(event) => setQ(event.target.value)} />
        <MediaGrid
          q={q.trim()}
          empty={<p className="text-sm text-muted-foreground">{q.trim() ? 'No file matches.' : 'No file yet.'}</p>}
          render={(media) => (
            <Link to={to({ open: media.id })} className="block rounded-md underline-offset-4 hover:underline">
              <Picture src={media.url} alt="" className="h-28 w-full" />
              <MediaCaption media={media} />
            </Link>
          )}
        />
      </CardContent>
    </Card>
  );
}

/** EM-405, EM-423: nothing is created before the button that says so. */
export function NewTemplate() {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const templates = useTemplates();
  const [start, setStart] = useState<string>('blank');
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState<Purpose>('transactional');
  const [format, setFormat] = useState<Edition['format']>('blocks');
  const starter = templates.data?.starters.find((one) => one.id === start);
  const create = useAct({
    mutationFn: () =>
      messagesApi.createTemplate(
        database.id,
        starter ? { starter: starter.id, ...(name.trim() ? { name: name.trim() } : {}) } : { name: name.trim(), purpose, content: { [database.defaultLanguage]: emptyLike({ format }) } },
      ),
    onSuccess: async (made) => {
      toast.success('Template created. Nothing is sent before you publish it.');
      go({ open: made.id }, { replace: true, settled: true });
      void refresh();
    },
  });
  if (!canEdit) return <EmptyState title="A Creator or Admin writes templates" />;
  return (
    <div className="space-y-5">
      <ViewHeader back="Templates and media" title="New template" />
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <Card>
          <CardHeader>
            <CardTitle>Begin with</CardTitle>
            <CardDescription>Each is ready to send once you have replaced its example addresses.</CardDescription>
          </CardHeader>
          <CardContent>
            {templates.isLoading ? (
              <Skeleton className="h-40" />
            ) : !templates.data ? (
              <Failed error={templates.error} retry={templates.refetch} />
            ) : (
              <RadioGroup aria-label="Begin with" value={start} onValueChange={setStart} className="grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2 xl:grid-cols-3">
                <Choice value="blank" label="A blank page" explains="You choose what it is for." />
                {[...templates.data.starters]
                  .sort((a, b) => Number(b.purpose === 'transactional') - Number(a.purpose === 'transactional'))
                  .map((one) => (
                    <Choice
                      key={one.id}
                      value={one.id}
                      label={one.name}
                      explains={
                        <>
                          {one.description} <Badge variant="outline">{PURPOSES[one.purpose].label}</Badge>
                          {one.writtenIn !== database.defaultLanguage ? ` Written in ${calledLanguage(one.writtenIn)}, to translate.` : ''}
                        </>
                      }
                    />
                  ))}
              </RadioGroup>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="max-w-3xl space-y-4 pt-5">
            <Field label={starter ? 'Name (optional)' : 'Name'} hint="For your team. Its key is made from it, and you can change both.">
              {(id, hint) => <Input id={id} required={!starter} maxLength={200} aria-describedby={hint} placeholder={starter?.name ?? 'Order shipped'} value={name} onChange={(event) => setName(event.target.value)} />}
            </Field>
            {starter ? null : (
              <>
                <Field label="What it is for" hint={`${PURPOSES[purpose].what} It cannot change afterwards.`}>
                  {(id, hint) => (
                    <select id={id} className="select-native w-full" aria-describedby={hint} value={purpose} onChange={(event) => setPurpose(event.target.value as Purpose)}>
                      {(Object.keys(PURPOSES) as Purpose[]).map((one) => (
                        <option key={one} value={one}>
                          {PURPOSES[one].label}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Written as">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={format} onChange={(event) => setFormat(event.target.value as Edition['format'])}>
                      {FORMATS.map((one) => (
                        <option key={one.value} value={one.value}>
                          {one.label}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              </>
            )}
            <ActProblem error={create.error} />
            <Button type="submit" disabled={create.isPending || (!starter && name.trim() === '')}>
              Create the template
            </Button>
          </CardContent>
        </Card>
        <AskBeforeLeaving when={name.trim() !== '' && !create.isPending} lost="The template is not created yet." />
      </form>
    </div>
  );
}
