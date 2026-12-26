import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronDownIcon, FileUpIcon, PlusIcon, Share2Icon, SlidersHorizontalIcon, UsersIcon } from 'lucide-react';
import { emailApi, type BulkTarget, type Contact, type ContactFilter } from '@/lib/email';
import { newslettersApi } from '@/lib/email-newsletters';
import { formatDateTime, formatRelative, languageName, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { AddContactDialog } from './contact-add';
import { BULK_ACTIONS, BulkDialog, type BulkKind } from './contacts-bulk';
import { CONTACT_SOURCES, ContactLink, ExportMenu, Failed, focusNext, fullName, MenuWords, Pager, peopleKey, reasonOptions, SOURCE_WORDS, STATE_WORDS, SuppressionBadge, useKept, useLists, usePages, usePeople, usePlace, useSegments, useTags } from './parts';

const PAGE = 50;
/** What one request may name (EM-022). Beyond it, a filter says it better. */
const SELECTED_MAX = 1_000;
const FILTERS = ['list', 'subscription', 'tag', 'language', 'suppression', 'source', 'segment'] as const;
const NO_FILTER = Object.fromEntries(FILTERS.map((name) => [name, null]));

/** EM-019, EM-022: every contact, searched, filtered, sorted and paged, and the changes made to many of them. */
export function ContactsPanel() {
  const { database, canEdit } = usePeople();
  const { params, go, to } = usePlace();
  const [search, setSearch] = useKept('contacts-search', '');
  const [typed, setTyped] = useState(search);
  const searchBox = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [acting, setActing] = useState<BulkKind | null>(null);
  const [selection, setSelection] = useKept<{ key: string; ids: string[]; all: boolean }>('contacts-selection', { key: '', ids: [], all: false });

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(typed.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [typed]);

  const chosen = Object.fromEntries(FILTERS.flatMap((name) => (params.get(name) ? [[name, params.get(name)!]] : []))) as Omit<ContactFilter, 'search'>;
  // A state is that of a subscription to the list chosen; alone it means nothing, and the API refuses it.
  if (!chosen.list) delete chosen.subscription;
  const filter: ContactFilter = { ...chosen, ...(search ? { search } : {}) };
  const filtered = Object.keys(filter).length > 0;
  const sort = params.get('sort') === 'lastMessage' ? 'lastMessage' : 'created';
  const key = JSON.stringify(filter);
  const pages = usePages('contacts', `${key}${sort}`);
  const found = useQuery({
    queryKey: peopleKey(database.id, 'contacts', filter, sort, pages.cursor),
    queryFn: ({ signal }) => emailApi.searchContacts(database.id, { ...filter, sort, limit: PAGE, cursor: pages.cursor }, signal),
    placeholderData: keepPreviousData,
  });
  // What was selected under other filters is not on this list any more.
  const { ids, all } = selection.key === key ? selection : { ids: [] as string[], all: false };
  const select = (next: string[], everything = false) => setSelection({ key, ids: next.slice(0, SELECTED_MAX), all: everything });
  const rows = found.data?.contacts ?? [];
  const total = found.data?.total ?? 0;
  const pageSelected = rows.length > 0 && rows.every((contact) => ids.includes(contact.id));
  const target: BulkTarget = all ? { filter } : { contactIds: ids };

  const add = (
    <Button size="sm" className="max-sm:order-first" onClick={() => setAdding(true)}>
      <PlusIcon />
      Add a contact
    </Button>
  );
  const importLink = (
    <Button variant="outline" size="sm" asChild>
      <Link to={to({ open: 'import' })}>
        <FileUpIcon />
        Import a CSV
      </Link>
    </Button>
  );
  // EM-461, hub 8.1: that of the first newsletter, or the way to make one.
  const newsletters = useQuery({ queryKey: peopleKey(database.id, 'newsletters'), queryFn: () => newslettersApi.all(database.id), enabled: canEdit && found.data?.total === 0 });
  const [first] = newsletters.data ?? [];
  const share = (
    <Button variant="outline" size="sm" asChild>
      <Link to={to({ tab: 'messages', panel: 'newsletters', open: first?.id ?? 'new-newsletter', on: first ? 'share' : null })}>
        <Share2Icon />
        Share a subscribe page
      </Link>
    </Button>
  );
  const dialogs = (
    <>
      {adding ? <AddContactDialog onClose={() => setAdding(false)} /> : null}
      {acting ? (
        <BulkDialog
          kind={acting}
          target={target}
          onDone={() => select([])}
          onClose={(changed) => {
            setActing(null);
            // The bar that opened it has gone with the selection.
            if (changed) focusNext(searchBox);
          }}
        />
      ) : null}
    </>
  );

  if (found.data && total === 0 && !filtered && !found.isPlaceholderData) {
    // The dialogs keep their place in both answers: one opened while the contacts load would lose what is typed in it.
    return (
      <>
        <EmptyState key="empty"
          icon={<UsersIcon />}
          title="No contacts yet"
          description={
            canEdit
              ? 'A contact is one person at one address. Add one, import the CSV another tool gave you, share a subscribe page, or let your backend create them: POST /contacts in the API documentation.'
              : 'A contact is one person at one address. A Creator or Admin adds them.'
          }
          action={
            canEdit ? (
              <div className="flex flex-wrap justify-center gap-2">
                {add}
                {importLink}
                {share}
              </div>
            ) : undefined
          }
        />
        {dialogs}
      </>
    );
  }

  return (
    <>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Input ref={searchBox} className="w-full sm:w-80" type="search" maxLength={254} placeholder="Address, name, company or user ID" aria-label="Search contacts" value={typed} onChange={(event) => setTyped(event.target.value)} />
          {Object.keys(chosen).length > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => go(NO_FILTER)}>
              Clear the filters
            </Button>
          ) : null}
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            <Button variant="ghost" size="sm" className="max-sm:order-last" asChild>
              <Link to={to({ open: 'imports' })}>Past imports</Link>
            </Button>
            {canEdit ? importLink : null}
            <ExportMenu what="contacts" filter={chosen} without={search !== '' && 'The file follows the filters, not the search: an address must not enter a web address. Clear the search to see what it will hold.'} />
            {canEdit ? add : null}
          </div>
        </div>
        <Filters chosen={chosen} sort={sort} />

        {canEdit && (ids.length > 0 || all) ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm" role="region" aria-label="Selection">
            <span role="status" className="numeric font-medium">{all ? `All ${total.toLocaleString()} ${filtered ? 'that match' : 'contacts'}` : `${ids.length.toLocaleString()} selected`}</span>
            {!all && total > ids.length ? (
              <Button size="sm" variant="ghost" onClick={() => select(ids, true)}>
                Select all {total.toLocaleString()} {filtered ? 'that match' : 'contacts'}
              </Button>
            ) : null}
            <BulkMenu onChoose={setActing} />
            <Button size="sm" variant="ghost" onClick={() => select([])}>
              Clear
            </Button>
            {!all && ids.length === SELECTED_MAX ? <span className="text-[13px] text-muted-foreground">{SELECTED_MAX.toLocaleString()} is the most chosen one by one. Use a filter for more.</span> : null}
          </div>
        ) : null}

        {/* Always there, so that a screen reader is told when nothing is left. */}
        <div role="status" className="empty:absolute">
          {found.data && total === 0 && !found.error ? (
            <EmptyState
              title="No contact matches"
              description="Search takes any part of an address, a name, a company or a user ID."
              action={
                <Button variant="outline" size="sm" onClick={() => (setTyped(''), setSearch(''), go(NO_FILTER))}>
                  Clear the search and the filters
                </Button>
              }
            />
          ) : null}
        </div>
        {found.error ? (
          <Failed error={found.error} retry={found.refetch} />
        ) : !found.data ? (
          <Skeleton className="h-64" />
        ) : total === 0 ? null : (
          <Card className={cn(found.isPlaceholderData && 'opacity-60')} aria-busy={found.isPlaceholderData}>
            <Table>
              <caption className="sr-only">Contacts</caption>
              <TableHeader>
                <TableRow>
                  {canEdit ? (
                    <TableHead className="w-8">
                      <Checkbox
                        aria-label="Select every contact on this page"
                        checked={all || pageSelected}
                        onCheckedChange={(checked) => {
                          const others = ids.filter((id) => !rows.some((contact) => contact.id === id));
                          select(checked ? [...others, ...rows.map((contact) => contact.id)] : all ? [] : others);
                        }}
                      />
                    </TableHead>
                  ) : null}
                  <TableHead>Contact</TableHead>
                  <TableHead>Company</TableHead>
                  <TableHead>User ID</TableHead>
                  <TableHead>Tags</TableHead>
                  <TableHead>Language</TableHead>
                  <TableHead>{sort === 'created' ? 'Added' : 'Last message'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((contact) => (
                  <ContactRow
                    key={contact.id}
                    contact={contact}
                    sort={sort}
                    {...(canEdit
                      ? {
                          selected: all || ids.includes(contact.id),
                          onSelect: (on: boolean) => select(on ? [...ids, contact.id] : (all ? rows.map((one) => one.id) : ids).filter((id) => id !== contact.id)),
                        }
                      : {})}
                  />
                ))}
              </TableBody>
            </Table>
            <Pager pages={pages} size={PAGE} shown={rows.length} total={total} next={found.data.nextCursor} noun="contacts" busy={found.isPlaceholderData} />
          </Card>
        )}
      </div>
      {dialogs}
    </>
  );
}

function BulkMenu({ onChoose }: { onChoose: (kind: BulkKind) => void }) {
  const { isAdmin } = usePeople();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm">
          Change them
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {(Object.keys(BULK_ACTIONS) as BulkKind[])
          .filter((kind) => kind !== 'delete')
          .map((kind) => (
            <DropdownMenuItem key={kind} onSelect={() => onChoose(kind)}>
              <MenuWords label={BULK_ACTIONS[kind].label} hint={BULK_ACTIONS[kind].hint} />
            </DropdownMenuItem>
          ))}
        {isAdmin ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onChoose('delete')}>
              {BULK_ACTIONS.delete.label}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ContactRow({ contact, sort, selected, onSelect }: { contact: Contact; sort: 'created' | 'lastMessage'; selected?: boolean; onSelect?: (on: boolean) => void }) {
  const at = sort === 'created' ? contact.createdAt : contact.lastMessageAt;
  return (
    <TableRow data-state={selected ? 'selected' : undefined} data-testid="contact-row">
      {onSelect ? (
        <TableCell>
          <Checkbox aria-label={`Select ${contact.address}`} checked={selected ?? false} onCheckedChange={(checked) => onSelect(checked === true)} />
        </TableCell>
      ) : null}
      <TableCell className="min-w-52 max-w-sm">
        <ContactLink id={contact.id} className="block truncate font-medium underline-offset-4 hover:underline">
          {contact.address}
        </ContactLink>
        {fullName(contact) || contact.suppression ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
            {fullName(contact) ? <span className="truncate">{fullName(contact)}</span> : null}
            {contact.suppression ? <SuppressionBadge reason={contact.suppression} /> : null}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="max-w-48 truncate">{contact.company ?? '—'}</TableCell>
      <TableCell className={cn('max-w-48 truncate', contact.userId && 'font-mono text-xs')}>{contact.userId ?? '—'}</TableCell>
      <TableCell>
        {contact.tags.length === 0 ? (
          '—'
        ) : (
          // On one line, so that every row has the same height.
          <span className="flex items-center gap-1" title={contact.tags.join(', ')}>
            {contact.tags.slice(0, 2).map((tag) => (
              <Badge key={tag} variant="muted" className="max-w-32">
                <span className="truncate">{tag}</span>
              </Badge>
            ))}
            {contact.tags.length > 2 ? <span className="whitespace-nowrap text-xs text-muted-foreground">and {contact.tags.length - 2} more</span> : null}
          </span>
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap">{contact.language ? (languageName(contact.language) ?? contact.language) : '—'}</TableCell>
      <TableCell className="numeric whitespace-nowrap text-muted-foreground" title={at ? formatDateTime(at) : undefined}>
        {at ? formatRelative(at) : 'Never written to'}
      </TableCell>
    </TableRow>
  );
}

/** EM-019's filters. In the address, but for the search, so that a view can be kept and sent to a colleague. */
function Filters({ chosen, sort }: { chosen: Omit<ContactFilter, 'search'>; sort: string }) {
  const { go } = usePlace();
  const lists = useLists();
  const segments = useSegments();
  const tags = useTags();
  const [shown, setShown] = useState(false);
  const count = Object.keys(chosen).length;
  const pick = (name: string, label: string, any: string, options: [string, string][], value: string | undefined) => (
    <label className="min-w-0 space-y-1 text-xs text-muted-foreground">
      <span className="block">{label}</span>
      <select className="select-native h-8 w-full text-[13px] text-foreground" value={value ?? ''} onChange={(event) => go({ [name]: event.target.value })}>
        <option value="">{any}</option>
        {/* A filter whose list or segment has gone stays named, or it would act unseen. */}
        {value && !options.some(([one]) => one === value) ? <option value={value}>{value}</option> : null}
        {options.map(([one, words]) => (
          <option key={one} value={one}>
            {words}
          </option>
        ))}
      </select>
    </label>
  );
  const write = (name: string, label: string, any: string, value: string | undefined, suggestions?: string) => (
    <label className="min-w-0 space-y-1 text-xs text-muted-foreground">
      <span className="block">{label}</span>
      {/* Keyed by its value, so that clearing the filters empties what was typed. */}
      <Input
        key={value ?? ''}
        className="h-8 text-[13px] text-foreground"
        placeholder={any}
        maxLength={64}
        list={suggestions}
        defaultValue={value ?? ''}
        onBlur={(event) => event.target.value.trim() !== (value ?? '') && go({ [name]: event.target.value.trim() })}
        onKeyDown={(event) => event.key === 'Enter' && go({ [name]: event.currentTarget.value.trim() })}
      />
    </label>
  );
  return (
    <div className="space-y-2">
      <Button variant="outline" size="sm" className="lg:hidden" aria-expanded={shown} onClick={() => setShown(!shown)}>
        <SlidersHorizontalIcon />
        {count > 0 ? `Filters and order, ${pluralize(count, 'filter')} on` : 'Filters and order'}
      </Button>
      <div role="group" aria-label="Filters" className={cn('grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid lg:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]', !shown && 'max-lg:hidden')}>
        {pick('list', 'List', 'Any list', (lists.data ?? []).map((list) => [list.id, list.name]), chosen.list)}
        {chosen.list ? pick('subscription', 'State on that list', 'Any state', (['subscribed', 'pending', 'unsubscribed'] as const).map((state) => [state, STATE_WORDS[state]]), chosen.subscription) : null}
        {pick('segment', 'Segment', 'Any segment', (segments.data ?? []).map((segment) => [segment.id, segment.name]), chosen.segment)}
        {write('tag', 'Tag', 'Any tag', chosen.tag, 'contact-filter-tags')}
        <datalist id="contact-filter-tags">
          {(tags.data ?? []).map(({ tag, contacts }) => (
            <option key={tag} value={tag}>
              {pluralize(contacts, 'contact')}
            </option>
          ))}
        </datalist>
        {write('language', 'Language', 'Such as fr', chosen.language)}
        {pick('suppression', 'Suppression', 'Suppressed or not', [['none', 'Not suppressed'], ['any', 'Suppressed'], ...reasonOptions.map(([reason, { label }]): [string, string] => [reason, label])], chosen.suppression)}
        {pick('source', 'Added by', 'Anything', CONTACT_SOURCES.map((source) => [source, SOURCE_WORDS[source]]), chosen.source)}
        <label className="min-w-0 space-y-1 text-xs text-muted-foreground">
          <span className="block">Order</span>
          <select className="select-native h-8 w-full text-[13px] text-foreground" value={sort} onChange={(event) => go({ sort: event.target.value === 'created' ? null : event.target.value })}>
            <option value="created">Newest first</option>
            <option value="lastMessage">Last message first</option>
          </select>
        </label>
      </div>
    </div>
  );
}
