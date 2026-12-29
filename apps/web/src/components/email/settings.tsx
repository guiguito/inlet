import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon, MinusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import { api, ApiError, type EmailDatabase, type EmailDatabasePatch, type EmailKeyLimits, type EmailRetention, type EmailTrackingMode, type Member } from '@/lib/api';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { useLosingReplies } from '@/components/losing-replies';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving, SETTLED } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime, formatRelative, languageName, pluralize } from '@/lib/format';
import { ActivityPanel } from './activity';
import { AnalyticsLinkCard } from './analytics-link';
import { dayText, focusTitle } from './delivery-parts';
import { Choice, editsOf, Failed, isGone, LOST_DELETION, PeopleProvider, useAct, useDirty, useEdits, useEventNames, usePlace, useUnsaved, type Unsaved } from './parts';
import { HeldCard, KeySwitch } from './held';
import { WebhookPage, WebhooksPanel } from './webhooks';

/** Settings (hub 8.1): General, Tracking and consent, Keys and agents, Webhooks, Activity. Notifications and Access are shared with every type of database. */
export default function SettingsPanel({ database, panel, role, members, userId }: { database: EmailDatabase; panel: string; role: Role | undefined; members: Member[]; userId: string }) {
  const [kept] = useState(() => new Map<string, unknown>());
  // Shown once, by the answer that made it, and held here alone: the page of the webhook just made is another one than that which made it.
  const [secret, setSecret] = useState<{ webhookId: string; value: string } | null>(null);
  const { open } = usePlace();
  // Only the shape of the address of the page is trusted, and only on its own panel.
  const webhook = panel === 'webhooks' && (open?.startsWith('whk_') || open === 'new-webhook') ? open : null;
  return (
    <PeopleProvider value={{ database, isAdmin: role === 'admin', canEdit: role === 'admin' || role === 'creator', members, userId, kept }}>
      {panel === 'general' ? (
        <GeneralSettings database={database} role={role} />
      ) : panel === 'tracking' ? (
        <TrackingSettings database={database} role={role} />
      ) : panel === 'keys' ? (
        <KeySettings database={database} role={role} />
      ) : panel === 'activity' ? (
        <ActivityPanel />
      ) : webhook ? (
        <WebhookPage key={webhook} webhookId={webhook === 'new-webhook' ? null : webhook} secret={secret?.webhookId === webhook ? secret.value : null} onSecret={(value, webhookId) => (setSecret(value === null ? null : { value, webhookId }), value === null && focusTitle())} />
      ) : (
        <WebhooksPanel />
      )}
    </PeopleProvider>
  );
}

/** One change of the settings, with its confirmation and its failure where it was made (8.1). */
function useUpdate(database: EmailDatabase, success: string | ((patch: EmailDatabasePatch) => string), edits?: { sending: () => void; reset: () => void }, onSaved?: () => void) {
  const queryClient = useQueryClient();
  const update = useAct({
    mutationFn: (patch: EmailDatabasePatch) => api.updateEmailDatabase(database.id, patch),
    onMutate: () => edits?.sending(),
    onSuccess: async (saved, patch) => {
      // Before what was typed is let go, so that the old value does not come back for a moment.
      queryClient.setQueryData(['email-database', database.id], saved);
      edits?.reset();
      onSaved?.();
      await queryClient.invalidateQueries({ queryKey: ['email-database', database.id] });
      await queryClient.invalidateQueries({ queryKey: ['email-databases', database.projectId] });
      toast.success(typeof success === 'string' ? success : success(patch));
    },
  });
  return { ...update, problem: update.error ? (update.error instanceof ApiError ? update.error.message : 'The change did not complete. Try again.') : null };
}

function OnlyAdmins({ role }: { role: Role | undefined }) {
  return role !== undefined && role !== 'admin' ? <p className="text-[13px] text-muted-foreground">Only an Admin can change these settings.</p> : null;
}

function GeneralSettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const { draft: { name }, edit, ...edits } = useEdits({ name: database.name });
  const rename = useUpdate(database, 'Email database renamed.', edits);
  const canRename = role === 'admin' || role === 'creator';
  const [dirty, unsaved] = useUnsaved();
  useDirty(unsaved, 'name', name.trim() !== database.name);

  return (
    <div className="settings space-y-4">
      <AskBeforeLeaving when={dirty} lost="What you changed in these settings is not saved." />
      <Card>
        <CardHeader>
          <CardTitle>Name</CardTitle>
          <CardDescription>The identifier never changes, so your backend keeps working.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              rename.mutate({ name: name.trim() });
            }}
          >
            <Input value={name} maxLength={200} aria-label="Name" disabled={!canRename} onChange={(event) => edit({ name: event.target.value })} />
            <Button type="submit" disabled={!canRename || rename.isPending || name.trim() === '' || name.trim() === database.name}>
              Rename
            </Button>
          </form>
          <Problem>{rename.problem}</Problem>
        </CardContent>
      </Card>
      <LocaleSettings database={database} role={role} unsaved={unsaved} />
      <AnalyticsLinkCard unsaved={unsaved} />
      <RetentionSettings database={database} role={role} unsaved={unsaved} />
      <CustomEvents database={database} />
      <OnlyAdmins role={role} />
      {role === 'admin' ? <DeletePanel database={database} /> : null}
    </div>
  );
}

function LocaleSettings({ database, role, unsaved }: { database: EmailDatabase; role: Role | undefined; unsaved: Unsaved }) {
  const stored = { timezone: database.timezone, defaultLanguage: database.defaultLanguage };
  const { draft, edit, ...edits } = useEdits(stored);
  const { timezone, defaultLanguage: language } = draft;
  // The server stores both in their canonical form: pt-br becomes pt-BR.
  const save = useUpdate(database, 'Timezone and language saved.', edits);
  const isAdmin = role === 'admin';
  const change = editsOf({ timezone, defaultLanguage: language.trim() }, stored);
  const dirty = Object.keys(change).length > 0;
  useDirty(unsaved, 'locale', dirty);
  // Every browser lists the zones it knows; the one in use may be none of them (UTC is not, in some).
  const zones = useMemo(() => [...new Set([database.timezone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].sort(), [database.timezone]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Timezone and language</CardTitle>
        <CardDescription>What a schedule and a message use when a contact has no timezone or language of their own.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(change);
          }}
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="email-timezone">Timezone</Label>
              <select id="email-timezone" className="select-native w-full" value={timezone} disabled={!isAdmin} onChange={(event) => edit({ timezone: event.target.value })}>
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email-language">Default language</Label>
              <Input id="email-language" value={language} maxLength={35} spellCheck={false} disabled={!isAdmin} aria-describedby="email-language-name" onChange={(event) => edit({ defaultLanguage: event.target.value })} />
              <p id="email-language-name" className="text-[13px] text-muted-foreground">
                {languageName(language) ?? 'A language code, such as en, fr or pt-BR.'}
              </p>
            </div>
          </div>
          <Problem>{save.problem}</Problem>
          <Button type="submit" disabled={!isAdmin || save.isPending || language.trim() === '' || !dirty}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

const RETENTION_FIELDS: { field: keyof EmailRetention; label: string; unit: string; older: string }[] = [
  { field: 'messageMonths', label: 'Messages', unit: 'months', older: 'messages, with their events, older than' },
  { field: 'contentDays', label: 'Their content', unit: 'days', older: 'the text and values of messages older than' },
  { field: 'eventDays', label: 'Events', unit: 'days', older: 'deliveries, openings and clicks, one by one, older than' },
  { field: 'customEventMonths', label: 'Custom events', unit: 'months', older: 'what your app reported, which segments and goals then no longer find, older than' },
];

/** EM-140. */
function RetentionSettings({ database, role, unsaved }: { database: EmailDatabase; role: Role | undefined; unsaved: Unsaved }) {
  const { draft: values, edit, ...edits } = useEdits(asText(database.retention));
  const [asking, setAsking] = useState(false);
  const save = useUpdate(database, 'Retention saved.', edits, () => setAsking(false));
  const isAdmin = role === 'admin';
  const next = asNumbers(values);
  const change = editsOf(next, database.retention);
  const shortened = RETENTION_FIELDS.filter(({ field }) => next[field] < database.retention[field]);
  useDirty(unsaved, 'retention', changed(values, database.retention));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Retention</CardTitle>
        <CardDescription>
          How long each message stays in the log, how long its text and values stay readable, how long its deliveries and clicks are kept one by one, and how long what your app reported about people is. Contacts, consent,
          suppressions and the figures of reports have no limit.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            // Out of its bounds, the server says so, and there is nothing to confirm.
            const fits = RETENTION_FIELDS.every(({ field }) => next[field] >= database.retentionBounds[field].min && next[field] <= database.retentionBounds[field].max);
            if (shortened.length > 0 && fits) setAsking(true);
            else save.mutate({ retention: change });
          }}
        >
          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
            {RETENTION_FIELDS.map(({ field, label, unit }) => (
              <NumberField
                key={field}
                id={`retention-${field}`}
                label={`${label}, in ${unit}`}
                hint={`${database.retentionBounds[field].min} to ${database.retentionBounds[field].max.toLocaleString('en-US')}`}
                value={values[field]}
                disabled={!isAdmin}
                onChange={(value) => edit({ [field]: value })}
              />
            ))}
          </div>
          <p className="text-[13px] text-muted-foreground">
            Shortening one deletes what is older, within a day and for good. A message without its text and values cannot be sent again. One that has not left yet keeps both. With 0 days, they go as soon as its outcome is known.
          </p>
          <Problem>{asking ? null : save.problem}</Problem>
          <Button type="submit" disabled={!isAdmin || save.isPending || !filled(values) || !changed(values, database.retention)}>
            Save
          </Button>
        </form>
        <ConfirmDialog
          open={asking}
          onOpenChange={(open) => (save.reset(), setAsking(open))}
          title="Keep less?"
          confirmLabel="Shorten and delete"
          pendingLabel="Saving"
          pending={save.isPending}
          onConfirm={() => save.mutate({ retention: change })}
          description={
            <>
              <p>This is deleted within a day, for good:</p>
              <ul className="list-disc pl-5">
                {shortened.map(({ field, unit, older }) => (
                  <li key={field}>
                    {older} {pluralize(next[field], unit.slice(0, -1), unit)}
                  </li>
                ))}
              </ul>
              <p>Contacts, consent, suppressions and the figures of reports stay.</p>
            </>
          }
        >
          <Problem>{save.problem}</Problem>
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}

/** EM-631: what the apps and the backends reported, by name, with the parameters each came with and when it last did. */
function CustomEvents({ database }: { database: EmailDatabase }) {
  const names = useEventNames(database.id);
  return (
    <Card data-testid="custom-events">
      <CardHeader>
        <CardTitle>What your app reports</CardTitle>
        <CardDescription>
          The custom events of your backend, on the timeline of each contact, for segments and for the goals of campaigns. A name stays here once its events are deleted.
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        {!names.data ? (
          names.error ? <Failed error={names.error} retry={names.refetch} /> : <Skeleton className="h-10" />
        ) : names.data.length === 0 ? (
          <p className="text-muted-foreground">
            Nothing was reported yet.{' '}
            <Link className="font-medium text-foreground underline underline-offset-4" to={`/email-databases/${database.id}?tab=messages&open=samples`}>
              See how to report an event
            </Link>
          </p>
        ) : (
          <ul className="max-h-80 divide-y overflow-y-auto focus-visible:outline-2" tabIndex={0} aria-label="Custom events">
            {names.data.map(({ name, params, lastUsedAt }) => (
              <li key={name} className="space-y-0.5 py-2.5 first:pt-0 last:pb-0">
                <p className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span className="break-all font-mono text-[13px] font-medium">{name}</span>
                  <span className="numeric text-[13px] text-muted-foreground" title={formatDateTime(lastUsedAt)}>
                    Last {formatRelative(lastUsedAt)}
                  </span>
                </p>
                <p className="break-words text-[13px] text-muted-foreground">
                  {Object.keys(params).length === 0 ? 'No parameter' : Object.entries(params).map(([key, types]) => `${key} (${types.map((type) => PARAM_WORDS[type] ?? type).join(' or ')})`).join(', ')}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
const PARAM_WORDS: Record<string, string> = { string: 'text', number: 'number', boolean: 'yes or no' };

/** Numbers edited as text, so that a field can be empty while it is typed in. */
const asText = <T extends Record<string, number>>(values: T) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)])) as Record<keyof T, string>;
const asNumbers = <K extends string>(values: Record<K, string>) => Object.fromEntries(Object.entries<string>(values).map(([key, value]) => [key, Number(value)])) as Record<K, number>;
const changed = <K extends string>(values: Record<K, string>, saved: Record<K, number>) =>
  (Object.keys(saved) as K[]).some((key) => values[key].trim() === '' || Number(values[key]) !== saved[key]);
const filled = (values: Record<string, string>) => Object.values(values).every((value) => value.trim() !== '');

function NumberField({ id, label, hint, value, disabled, onChange }: { id: string; label: string; hint: string; value: string; disabled: boolean; onChange: (value: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" inputMode="numeric" value={value} disabled={disabled} aria-describedby={`${id}-hint`} onChange={(event) => onChange(event.target.value)} />
      <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
        {hint}
      </p>
    </div>
  );
}

const KEY_LIMIT_FIELDS: { field: keyof EmailKeyLimits; label: string }[] = [
  { field: 'addressesPerDay', label: 'Different addresses a day' },
  { field: 'criticalAddressesPerDay', label: 'Further addresses a day, critical messages only' },
  { field: 'automaticPerHour', label: 'People an hour, automatic messages' },
  { field: 'automaticPerDay', label: 'People a day, automatic messages' },
];

/** Settings → Keys and agents (EM-150, EM-079, EM-153). */
function KeySettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const { draft: limits, edit, ...edits } = useEdits(asText(database.keyLimits));
  const save = useUpdate(database, 'Limits saved.', edits);
  const isAdmin = role === 'admin';
  const dirty = changed(limits, database.keyLimits);

  return (
    <div className="settings space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Sending to many people</CardTitle>
          <CardDescription>
            Off, a secret key writes to one person at a time, and so does an agent connected through MCP: it prepares the rest and a person sends it. On, a key can do what a signed-in
            Creator can, and must repeat the exact number of recipients each time.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <KeySwitch />
          <p className="text-[13px] text-muted-foreground">
            This guards against an agent’s mistake or haste, not against a stolen key: a key can invite people to the project, and a person can send. The activity names the key behind
            each invitation.
          </p>
        </CardContent>
      </Card>

      <HeldCard />

      <Card>
        <CardHeader>
          <CardTitle>Limits of a key</CardTitle>
          <CardDescription>
            How many different people one key can write to, one at a time. Beyond that, its messages are refused until midnight UTC, and the team is told. Automatic messages are what
            follows by itself when a key puts somebody on a list, such as the welcome. Their two limits are for all keys together, while the switch above is off: beyond them, messages wait for a person.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate({ keyLimits: editsOf(asNumbers(limits), database.keyLimits) });
            }}
          >
            <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
              {KEY_LIMIT_FIELDS.map(({ field, label }) => (
                <NumberField
                  key={field}
                  id={`limit-${field}`}
                  label={label}
                  hint={`1 to ${database.keyLimitMaximums[field].toLocaleString('en-US')}`}
                  value={limits[field]}
                  disabled={!isAdmin}
                  onChange={(value) => edit({ [field]: value })}
                />
              ))}
            </div>
            <Problem>{save.problem}</Problem>
            <Button type="submit" disabled={!isAdmin || save.isPending || !filled(limits) || !dirty}>
              Save
            </Button>
          </form>
        </CardContent>
      </Card>
      <KeyRights database={database} />
      <OnlyAdmins role={role} />
      <AskBeforeLeaving when={dirty} lost="The limits you typed are not saved." />
    </div>
  );
}

/** The matrix of 7.2, for whoever hands a key to a program or an agent. */
const MAY: string[] = [
  'Read everything here, stored credentials and webhook secrets excepted',
  'Send one message to one person, such as a receipt, within the limits above',
  'Add, change, import and delete contacts, lists and segments',
  'Write, publish and restore templates',
  'Write newsletters, issues and campaigns, and pause, hold or stop one',
  'Report what a contact did',
  'Send a test to members of the project',
  'Check and pause a connection, add and check domains, plan a warm-up',
  'Turn sending to many people off, and make a limit stricter',
  'Lift a suppression, except for somebody who left everything',
  'Pause, test or delete a webhook',
  'Change the name, the timezone, the language and how long messages are kept',
  'Delete this email database',
];
const MAY_NOT: string[] = [
  'Turn sending to many people on, or raise a limit',
  'Add or resume a connection, replace its credential, or choose what leaves through it',
  'Create or change a sender',
  'Resume a paused domain, end a warm-up, or make it only warn',
  'Create or change a webhook, or resume one',
  'Change what is tracked, or link an analytics database',
  'Send a service campaign, or say whether one that a backup brought back had left',
  'Send or drop the automatic messages that wait',
];
/** EM-150: what the switch decides. */
const MANY: string[] = [
  'Send or schedule an issue or a campaign, or let one go on',
  'Ask many people to confirm a subscription, or welcome many',
  'Publish the message of a list that asks or welcomes, or switch the welcome on',
];
function KeyRights({ database }: { database: EmailDatabase }) {
  // Somebody invited to the email database alone cannot open its project.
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
          This holds for a secret key, and for an agent that uses one through MCP. Publishable keys, which are made for apps, do nothing in an email database. Keys are created and revoked in{' '}
          {project.data ? (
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
        {list('It can', database.keySending ? [...MANY, ...MAY] : MAY, true)}
        {list('Only a signed-in person can', database.keySending ? MAY_NOT : [...MANY, ...MAY_NOT], false)}
      </CardContent>
    </Card>
  );
}

// --- Tracking and consent (EM-250, EM-251) ------------------------------------------

type Modes = { value: EmailTrackingMode; label: string; explains: string }[];
const CLICKS: Modes = [
  { value: 'off', label: 'Do not count clicks', explains: 'Your links stay as you wrote them. You do not know whether anybody follows them.' },
  { value: 'total', label: 'Count clicks in total', explains: 'Every reader has the same links, which pass through Inlet. You know how often each was followed, and never by whom.' },
  { value: 'individual', label: 'Also know who clicked, for people who agreed', explains: 'Whoever agreed has links of their own. Everybody else is counted in total. There is no setting that follows people who did not agree.' },
];
const OPENS: Modes = [
  { value: 'off', label: 'Do not count openings', explains: 'Messages hold no hidden image. This is a good choice: Apple Mail and Gmail load images whether or not anybody reads, so openings say little.' },
  { value: 'total', label: 'Count openings in total', explains: 'A small image, the same for every reader, says how often a message was shown. Never to whom.' },
  { value: 'individual', label: 'Also know who opened, for people who agreed', explains: 'Several countries ask for consent before an opening is tied to a person. Inlet does so everywhere: whoever has not agreed is counted in total.' },
];

function TrackingSettings({ database, role }: { database: EmailDatabase; role: Role | undefined }) {
  const { draft: tracking, edit, ...edits } = useEdits(database.tracking);
  const save = useUpdate(database, 'Saved. It applies to messages that leave from now on.', edits);
  const isAdmin = role === 'admin';
  const change = editsOf(tracking, database.tracking);
  const dirty = Object.keys(change).length > 0;
  const choices = (what: 'clicks' | 'opens', label: string, modes: Modes) => (
    <RadioGroup aria-label={label} disabled={!isAdmin} className="gap-3.5" value={tracking[what]} onValueChange={(value) => edit({ [what]: value as EmailTrackingMode })}>
      {modes.map((mode) => (
        <Choice key={mode.value} {...mode} />
      ))}
    </RadioGroup>
  );
  return (
    <form
      className="settings space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({ tracking: change });
      }}
    >
      <AskBeforeLeaving when={dirty} lost="What you chose about tracking is not saved." />
      <Card>
        <CardHeader>
          <CardTitle>Clicks</CardTitle>
          <CardDescription>In marketing and service messages. A counted link leads to Inlet, which sends the reader on at once: while Inlet is down, it leads nowhere. If you cannot accept that, do not count.</CardDescription>
        </CardHeader>
        <CardContent>{choices('clicks', 'Clicks', CLICKS)}</CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Openings</CardTitle>
          <CardDescription>Counted by an image, so a reader who blocks images never shows as having opened.</CardDescription>
        </CardHeader>
        <CardContent>{choices('opens', 'Openings', OPENS)}</CardContent>
      </Card>
      <Problem>{save.problem}</Problem>
      <Button type="submit" disabled={!isAdmin || !dirty || save.isPending}>
        Save
      </Button>
      <OnlyAdmins role={role} />
      <Card>
        <CardHeader>
          <CardTitle>What stays true whatever you choose</CardTitle>
          <CardDescription>So that you can answer a reader who asks.</CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-2 pl-4 text-sm">
            <li>People agree or refuse on the page where they choose what they receive, linked from every marketing message. You can also record on a contact where they agreed.</li>
            <li>When somebody withdraws, what was recorded about their openings and clicks is deleted here at once, and within a day from the event store when there is one. The totals stay as they are.</li>
            <li>Receipts and other transactional messages are not counted, unless their template asks for it, and then in total.</li>
            <li>Programs that open links to check them are counted apart, and so are the proxies that load images for Apple Mail and Gmail.</li>
            <li>Inlet keeps no network address and no browser name of whoever clicks.</li>
          </ul>
        </CardContent>
      </Card>
    </form>
  );
}

/** EM-004 to EM-006: what goes, what must be carried elsewhere, and what stays at the provider. */
function DeletePanel({ database }: { database: EmailDatabase }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const impact = useQuery({ queryKey: ['email-deletion-impact', database.id], queryFn: () => api.emailDeletionImpact(database.id), enabled: open, refetchInterval: 20_000 });
  const remove = useAct({
    mutationFn: (accepted: boolean) => api.deleteEmailDatabase(database.id, accepted),
    onSuccess: () => done(),
    onError: async (error) => {
      if (await isGone(error, () => api.getEmailDatabase(database.id))) await done();
    },
  });
  const done = async () => {
    await queryClient.invalidateQueries({ queryKey: ['email-databases', database.projectId] });
    toast.success('Email database deleted.');
    await navigate(`/projects/${database.projectId}`, { replace: true, state: SETTLED });
  };
  const losing = useLosingReplies(remove.error, impact.data?.supportRepliesWaiting ?? 0, 'Delete');
  const figure = (count: number, noun: string) => <strong className="numeric text-foreground">{pluralize(count, noun)}</strong>;

  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle>Delete this email database</CardTitle>
        <CardDescription>Its contacts, their consent and every message go with it, and the unsubscribe links already sent stop working.</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          <TrashIcon />
          Delete
        </Button>
        <ConfirmDialog
          open={open}
          onOpenChange={(next) => remove.isBusy() || (remove.reset(), losing.forget(), setOpen(next))}
          title={`Delete ${database.name}?`}
          confirmText={database.name}
          pending={remove.isPending}
          blocked={losing.blocked}
          onConfirm={() => remove.mutate(losing.accepted)}
          description={
            impact.data ? (
              <>
                <p>
                  This deletes {figure(impact.data.contacts, 'contact')}, {impact.data.subscribedContacts.toLocaleString()} of them subscribed, {figure(impact.data.newsletters, 'newsletter')} and {figure(impact.data.messages, 'message')}.
                </p>
                {impact.data.sendingsInProgress > 0 ? (
                  <p className="text-destructive">{pluralize(impact.data.sendingsInProgress, 'sending')} in progress. Pause or stop before deleting.</p>
                ) : null}
                {impact.data.supportDatabases > 0 ? (
                  <p>
                    {figure(impact.data.supportDatabases, 'support database')} {impact.data.supportDatabases === 1 ? 'is' : 'are'} linked to it. No reply leaves by email from there any more, the support addresses are deleted, and what people answer by email is lost. The conversations stay.
                  </p>
                ) : null}
                <p>{impact.data.notice}</p>
                <p>
                  Export{' '}
                  <a className="font-medium text-foreground underline underline-offset-4" href={`/v1/email-databases/${database.id}/export/suppressions`} download>
                    the suppressions and opt-outs
                  </a>{' '}
                  and{' '}
                  <a className="font-medium text-foreground underline underline-offset-4" href={`/v1/email-databases/${database.id}/export/contacts`} download>
                    the contacts with their consent
                  </a>
                  , as CSV.
                </p>
                {impact.data.unsubscribeLinksUntil ? (
                  <p>
                    Marketing messages were sent in the last 60 days. Several countries require their unsubscribe links to work for 30 to 60 days; that no longer applies from{' '}
                    {dayText(impact.data.unsubscribeLinksUntil)}.
                  </p>
                ) : null}
                {impact.data.remainsAtProvider.length > 0 ? (
                  <div>
                    <p>Nothing is deleted at your mail provider. These stay there, for you to remove:</p>
                    <ul className="mt-1 list-disc pl-5">
                      {impact.data.remainsAtProvider.map((item) => (
                        <li key={`${item.connection}-${item.kind}-${item.name}`} className="break-words">
                          {item.kind} {item.name}, on {item.connection}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : impact.error ? (
              <p>{impact.error instanceof ApiError ? impact.error.message : 'What would be deleted could not be read.'}</p>
            ) : (
              <p>Working out what would be deleted.</p>
            )
          }
        >
          {losing.ask}
          <Problem>{losing.error ? (losing.error instanceof ApiError ? losing.error.message : LOST_DELETION) : null}</Problem>
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}
