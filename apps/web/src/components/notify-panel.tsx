import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2Icon, ExternalLinkIcon, SendIcon, TriangleAlertIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ANALYTICS_NOTIFICATION_KINDS, EMAIL_NOTIFICATION_KINDS, NOTIFICATION_LIMITS, SUPPORT_NOTIFICATION_KINDS, type AnalyticsNotificationKind, type EmailNotificationKind, type SlackContentLevel, type SupportNotificationKind } from '@inlet/shared';
import {
  api,
  ApiError,
  type SlackNotifications,
  type SlackNotificationsPatch,
} from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { formatDateTime } from '@/lib/format';

/**
 * The Notify tab (FR-170).
 *
 * One required input, and the panel says so: a Slack webhook URL. Everything else has a
 * working default. The test-message button exists because the alternative way to learn
 * whether a webhook works is to wait for a real response and then wonder.
 *
 * Two things are stated here rather than buried in documentation, because an operator
 * deciding this needs to know both: which personalization fields Slack silently ignores
 * depending on how the webhook was created, and that Slack keeps its own copy of anything
 * sent, so deleting a response in Inlet does not unsend a message.
 */

const CONTENT_CHOICES: { value: SlackContentLevel; label: string; note: string }[] = [
  {
    value: 'link_only',
    label: 'Just a heads-up and a link',
    note: 'No answer content leaves your server. Open Inlet to read the response.',
  },
  {
    value: 'answers',
    label: 'Include the answers',
    note: 'The questions and answers appear in Slack. A collected email address does not.',
  },
  {
    value: 'answers_with_email',
    label: 'Include the answers and the email address',
    note: 'Also sends an address a respondent gave you, which identifies them to everyone in the channel.',
  },
];

/** Customer Support SU-131: two levels only, and the address of who wrote in neither. */
const SUPPORT_CONTENT_CHOICES: typeof CONTENT_CHOICES = [
  {
    value: 'link_only',
    label: 'Just a heads-up and a link',
    note: 'The number of the conversation, where it comes from, its tags and the account name of whoever it is assigned to. Never who wrote, nor what.',
  },
  {
    value: 'answers',
    label: 'Include what people write',
    note: 'The first 300 characters of the message appear in Slack. The name and the address of its author do not, unless they wrote them there.',
  },
];

export function NotifyPanel({
  databaseId,
  hideContentLevel = false,
}: {
  databaseId: string;
  /** CR-050: a crash database announces groups only; there is no content to choose. */
  hideContentLevel?: boolean;
}) {
  const queryClient = useQueryClient();
  const notifications = useQuery({
    queryKey: ['slack-notifications', databaseId],
    queryFn: () => api.getSlackNotifications(databaseId),
  });

  const [draft, setDraft] = useState<SlackNotifications | null>(null);
  /**
   * Kept out of the draft and out of the query cache on purpose. The URL is a credential,
   * the API never returns it, and putting it in the cache would be the one place a copy
   * lingered after it was saved.
   */
  const [webhookInput, setWebhookInput] = useState('');

  useEffect(() => {
    setDraft((current) => current ?? notifications.data ?? null);
  }, [notifications.data]);

  const settle = (row: SlackNotifications) => {
    const previous = queryClient.getQueryData<SlackNotifications>([
      'slack-notifications',
      databaseId,
    ]);
    queryClient.setQueryData(['slack-notifications', databaseId], row);
    setDraft((current) => {
      if (!current || !previous) return row;
      const merged: SlackNotifications = { ...row };
      for (const field of DIRTY_FIELDS) {
        if (current[field] !== previous[field]) {
          (merged[field] as SlackNotifications[typeof field]) = current[field];
        }
      }
      return merged;
    });
  };

  const failed = (error: unknown, fallback: string) =>
    toast.error(error instanceof ApiError ? error.message : fallback);

  const save = useMutation({
    mutationFn: (patch: SlackNotificationsPatch) => api.updateSlackNotifications(databaseId, patch),
    onSuccess: (row) => {
      settle(row);
      toast.success('Notification settings updated.');
    },
    onError: (error) => failed(error, 'Those settings could not be saved.'),
  });

  const saveWebhook = useMutation({
    mutationFn: (webhookUrl: string | null) =>
      api.updateSlackNotifications(databaseId, { webhookUrl }),
    onSuccess: (row) => {
      settle(row);
      setWebhookInput('');
      toast.success(row.webhookConfigured ? 'Webhook saved.' : 'Webhook removed.');
    },
    onError: (error) => failed(error, 'That webhook URL could not be saved.'),
  });

  const test = useMutation({
    mutationFn: () => api.sendSlackTestMessage(databaseId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['slack-notifications', databaseId] });
      toast.success('Slack accepted the test message. Check your channel.');
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: ['slack-notifications', databaseId] });
      failed(error, 'Slack did not accept the test message.');
    },
  });

  if (notifications.error) {
    return (
      <p className="text-sm text-muted-foreground">
        {notifications.error instanceof ApiError
          ? notifications.error.message
          : 'The notification settings could not be loaded.'}
      </p>
    );
  }
  if (notifications.isLoading || !draft) return <Skeleton className="h-96" />;

  const saved = notifications.data as SlackNotifications;
  const isSupport = saved.supportKinds !== undefined;
  const set = <K extends keyof SlackNotifications>(key: K, value: SlackNotifications[K]) =>
    setDraft((current) => (current ? { ...current, [key]: value } : current));

  const dirty = DIRTY_FIELDS.filter((field) => draft[field] !== saved[field]);
  const patch = Object.fromEntries(
    dirty.map((field) => [field, draft[field]]),
  ) as SlackNotificationsPatch;

  return (
    <div className="settings space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Connect Slack</CardTitle>
          <CardDescription>
            One thing is required: an incoming webhook URL from your Slack workspace.
            Everything below it is optional.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <ol className="space-y-1 text-sm text-muted-foreground">
            <li>
              1. In Slack, create an incoming webhook and choose the channel it posts to.{' '}
              <a
                href="https://api.slack.com/messaging/webhooks"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-2"
              >
                Slack&rsquo;s instructions
                <ExternalLinkIcon className="size-3" />
              </a>
            </li>
            <li>2. Copy the webhook URL and paste it here.</li>
            <li>3. Send a test message, then switch notifications on.</li>
          </ol>

          <div className="space-y-1.5">
            <Label htmlFor="slack-webhook">
              Webhook URL <span className="text-muted-foreground">(required)</span>
            </Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id="slack-webhook"
                type="url"
                autoComplete="off"
                spellCheck={false}
                className="min-w-64 flex-1 font-mono text-xs"
                placeholder={
                  saved.webhookUrlMasked ?? 'https://hooks.slack.com/services/T0.../B0.../...'
                }
                value={webhookInput}
                onChange={(event) => setWebhookInput(event.target.value)}
              />
              <Button
                variant="outline"
                disabled={webhookInput.trim() === '' || saveWebhook.isPending}
                onClick={() => saveWebhook.mutate(webhookInput.trim())}
              >
                Save webhook
              </Button>
              {saved.webhookConfigured ? (
                <Button
                  variant="ghost"
                  disabled={saveWebhook.isPending}
                  onClick={() => saveWebhook.mutate(null)}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {saved.webhookConfigured
                ? 'A webhook is saved. It is never shown again, so paste a new one to replace it.'
                : 'Must be a Slack webhook address. Nothing else is accepted.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              disabled={!saved.webhookConfigured || test.isPending}
              onClick={() => test.mutate()}
            >
              <SendIcon />
              {test.isPending ? 'Sending' : 'Send a test message'}
            </Button>
            <DeliveryStatus settings={saved} />
          </div>

          <label className="flex items-start gap-3 border-t pt-4">
            <Switch
              checked={draft.enabled}
              disabled={!saved.webhookConfigured || save.isPending}
              onCheckedChange={(next) => save.mutate({ enabled: next })}
              aria-label={hideContentLevel || isSupport ? 'Notify Slack' : 'Notify Slack when a response arrives'}
            />
            <span className="space-y-0.5">
              <span className="block text-sm font-medium">
                {draft.enabled ? 'Notifying Slack' : 'Not notifying Slack'}
              </span>
              <span className="block text-xs text-muted-foreground">
                {saved.webhookConfigured
                  ? saved.analyticsKinds
                    ? 'What is chosen below posts a message.'
                    : saved.emailKinds
                    ? 'Each problem chosen below posts a message, and another when it is over.'
                    : isSupport
                      ? 'What is chosen below posts a message.'
                      : 'Every new response posts a message, however it was collected.'
                  : 'Save a webhook URL first.'}
              </span>
            </span>
          </label>
        </CardContent>
      </Card>

      {hideContentLevel ? null : (
      <Card>
        <CardHeader>
          <CardTitle>What Slack sees</CardTitle>
          <CardDescription>
            A Slack channel is usually readable by more people, for longer, than a {isSupport ? 'support' : 'feedback'}{' '}
            database is.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <RadioGroup
            value={draft.contentLevel}
            onValueChange={(next) => set('contentLevel', next as SlackContentLevel)}
          >
            {(isSupport ? SUPPORT_CONTENT_CHOICES : CONTENT_CHOICES).map((choice) => (
              <label key={choice.value} className="flex items-start gap-3">
                <RadioGroupItem value={choice.value} id={`content-${choice.value}`} />
                <span className="space-y-0.5">
                  <span className="block text-sm font-medium">{choice.label}</span>
                  <span className="block text-xs text-muted-foreground">{choice.note}</span>
                </span>
              </label>
            ))}
          </RadioGroup>

          <p className="rounded-md border border-warning/50 bg-warning/8 p-3 text-xs text-muted-foreground">
            Slack keeps its own copy. Deleting a {isSupport ? 'conversation, or erasing a person,' : 'response'} in Inlet does not remove a message
            already delivered to your channel.
          </p>
        </CardContent>
      </Card>
      )}

      {saved.analyticsKinds ? (
        <Card>
          <CardHeader>
            <CardTitle>What is announced</CardTitle>
            <CardDescription>The database, the name of what it is about and what to do, with a link. Never a variant, a key, an event name or a figure.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {ANALYTICS_NOTIFICATION_KINDS.map((kind) => (
              <KindSwitch key={kind} kind={kind} {...ANALYTICS_KINDS[kind]} checked={saved.analyticsKinds![kind]} disabled={save.isPending} onChange={(on) => save.mutate({ analyticsKinds: { [kind]: on } })} />
            ))}
          </CardContent>
        </Card>
      ) : null}

      {saved.emailKinds ? (
        <Card>
          <CardHeader>
            <CardTitle>What is announced</CardTitle>
            <CardDescription>
              When a sending is over, and when something goes wrong, and again when that ends. Never a message, a contact or an unsubscribe, and
              never an address.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {EMAIL_NOTIFICATION_KINDS.map((kind) => (
              <KindSwitch key={kind} kind={kind} {...EMAIL_KINDS[kind]} checked={saved.emailKinds![kind]} disabled={save.isPending} onChange={(on) => save.mutate({ emailKinds: { [kind]: on } })} />
            ))}
          </CardContent>
        </Card>
      ) : null}

      {saved.supportKinds ? (
        <Card>
          <CardHeader>
            <CardTitle>What is announced</CardTitle>
            <CardDescription>What needs somebody of the team, and never a note. What is in Filtered is announced once, when conversations begin to be held there.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {SUPPORT_NOTIFICATION_KINDS.map((kind) => (
              <KindSwitch key={kind} kind={kind} {...SUPPORT_KINDS[kind]} checked={saved.supportKinds![kind]} disabled={save.isPending} onChange={(on) => save.mutate({ supportKinds: { [kind]: on } })} />
            ))}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
          <CardDescription>Optional. Every field here has a sensible default.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="slack-title">Message heading</Label>
            <Input
              id="slack-title"
              maxLength={NOTIFICATION_LIMITS.messageTitleMaxLength}
              placeholder={saved.analyticsKinds ? 'Analytics data health, or what the message is about' : saved.emailKinds ? 'Mail connection, or what the message is about' : isSupport ? 'New conversation, or what the message is about' : 'New response in this feedback database'}
              value={draft.messageTitle ?? ''}
              onChange={(event) =>
                set('messageTitle', event.target.value === '' ? null : event.target.value)
              }
            />
            <p className="text-xs text-muted-foreground">
              Slack mention syntax works here, so <code>&lt;!here&gt;</code> notifies the
              channel.
              {saved.emailKinds || saved.analyticsKinds ? '' : ` ${isSupport ? 'What people write is' : 'Answers a respondent typed are'} always escaped and can never mention anyone.`}
            </p>
          </div>

          <div className="space-y-3 rounded-md border p-3">
            <p className="text-sm font-medium">Overrides</p>
            <p className="text-xs text-muted-foreground">
              These work on a webhook created as a legacy custom integration. A webhook created
              from a Slack app ignores them and always posts as that app, to the channel chosen
              when the webhook was made. If an override has no effect, that tells you which kind
              you have.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="slack-channel">Channel</Label>
                <Input
                  id="slack-channel"
                  placeholder={isSupport ? '#support' : '#feedback'}
                  value={draft.channel ?? ''}
                  onChange={(event) =>
                    set('channel', event.target.value === '' ? null : event.target.value)
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="slack-username">Posts as</Label>
                <Input
                  id="slack-username"
                  placeholder="Inlet"
                  value={draft.username ?? ''}
                  onChange={(event) =>
                    set('username', event.target.value === '' ? null : event.target.value)
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="slack-icon">Icon</Label>
                <Input
                  id="slack-icon"
                  placeholder=":inbox_tray:"
                  value={draft.iconEmoji ?? ''}
                  onChange={(event) =>
                    set('iconEmoji', event.target.value === '' ? null : event.target.value)
                  }
                />
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center gap-3">
        <Button disabled={dirty.length === 0 || save.isPending} onClick={() => save.mutate(patch)}>
          {save.isPending ? 'Saving' : 'Save changes'}
        </Button>
        {dirty.length > 0 ? (
          <>
            <span className="text-xs text-muted-foreground">
              {dirty.length === 1 ? '1 unsaved change' : `${dirty.length} unsaved changes`}
            </span>
            <Button variant="ghost" size="sm" onClick={() => setDraft(saved)}>
              Discard
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function KindSwitch({ kind, label, note, checked, disabled, onChange }: { kind: string; label: string; note: string; checked: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={kind} checked={checked} disabled={disabled} aria-describedby={`${kind}-hint`} onCheckedChange={onChange} />
      <div className="space-y-0.5">
        <Label htmlFor={kind}>{label}</Label>
        <p id={`${kind}-hint`} className="text-[13px] text-muted-foreground">
          {note}
        </p>
      </div>
    </div>
  );
}

/** UX Analytics AN-190, Experiments EX-070. */
const ANALYTICS_KINDS: Record<AnalyticsNotificationKind, { label: string; note: string }> = {
  analytics_data_health: { label: 'Data health', note: 'Events are refused or lost, and again when that ends.' },
  experiment_verdict: { label: 'An experiment has a verdict', note: 'Once for each run, when it says more than that it is too early to tell.' },
  experiment_untrusted: { label: 'An experiment is not to be read', note: 'Its variants did not receive the shares their weights say.' },
  experiment_guardrail: { label: 'A guardrail is harmed', note: 'Something that must not get worse did.' },
  experiment_ended: { label: 'A run ends by itself', note: 'By a publication, or at its longest duration.' },
};

/** Customer Support SU-130, SU-132. */
const SUPPORT_KINDS: Record<SupportNotificationKind, { label: string; note: string }> = {
  support_conversation_opened: { label: 'A new conversation', note: 'Somebody wrote for the first time, or again after an earlier conversation was closed.' },
  support_person_replied: { label: 'A new message', note: 'In a conversation that was waiting for the person, or solved. Several within two minutes make one announcement.' },
  support_assigned: { label: 'A conversation is assigned', note: 'To somebody else than whoever assigns it.' },
  support_unassigned: { label: 'Conversations lose their assignee', note: 'Because a member left, or may no longer reply.' },
  support_proposals_waiting: { label: 'Proposed replies wait', note: 'A key, or a member, wrote a reply for the team to send. At most once an hour.' },
  support_held: { label: 'Conversations are held', note: 'Too many were opened at once without a user token, and wait in Filtered. Announced once.' },
  support_late: { label: 'A conversation is late', note: 'Somebody waits for longer than the reply target of the settings. Once for each wait, and several at once in one message.' },
  support_channel_problem: { label: 'The email channel stops working', note: 'Replies cannot leave by email, or what people write does not arrive. Announced again when it works.' },
  support_webhook_disabled: { label: 'A webhook is disabled', note: 'Its address has failed for three days. Its events wait until an Admin resumes it.' },
};

/** EM-121, EM-123: each is switched by itself. */
const EMAIL_KINDS: Record<EmailNotificationKind, { label: string; note: string }> = {
  email_connection_problem: {
    label: 'A connection stops sending',
    note: 'Its credential is refused, the provider pauses it, its quota is used up, or no news of your messages comes back.',
  },
  email_domain_problem: {
    label: 'A domain has a problem',
    note: 'It is no longer verified, receivers refuse its mail, or the link domain stops answering.',
  },
  email_transactional_guard: {
    label: 'Too many receipts bounce or are reported',
    note: 'Over seven days, above the limits under Delivery, Sending limits. Nothing is stopped.',
  },
  email_key_ceiling: {
    label: 'An API key is near its limit of the day',
    note: 'Past it, its messages are refused until midnight UTC.',
  },
  email_webhook_disabled: {
    label: 'A webhook is disabled',
    note: 'Your program did not answer for three days, and its events wait.',
  },
  email_sending_finished: {
    label: 'An issue or a campaign was sent',
    note: 'To how many people, and what became of it.',
  },
  email_sending_paused: {
    label: 'An issue or a campaign is paused by its guard',
    note: 'Too many of its messages bounced or were reported as spam. The rest wait for you.',
  },
  email_sending_held: {
    label: 'An issue or a campaign waits for somebody',
    note: 'Its audience grew, a check failed at its time, no news of its messages comes back, key sending was turned off, its next wave was put on hold, or a backup brought it back.',
  },
  email_sending_failed: {
    label: 'An issue or a campaign failed',
    note: 'None of its messages could be sent.',
  },
  email_automatic_held: {
    label: 'Automatic messages wait for somebody',
    note: 'API keys caused more of them than they may in an hour or a day, or key sending was turned off before they left. You send them or drop them under Keys and agents.',
  },
};

/** The fields the Save button sends. The enable switch and the webhook save on their own. */
const DIRTY_FIELDS = [
  'contentLevel',
  'messageTitle',
  'channel',
  'username',
  'iconEmoji',
] as const satisfies readonly (keyof SlackNotificationsPatch)[];

/**
 * FR-169: whether it is working, in one line.
 *
 * Without this, "Slack notifications aren't arriving" is undiagnosable from the interface,
 * which on a self-hosted product means reading the database to find out.
 */
function DeliveryStatus({ settings }: { settings: SlackNotifications }) {
  if (settings.lastError) {
    return (
      <span className="flex items-start gap-1.5 text-xs text-destructive" data-testid="slack-status">
        <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
        <span>
          Slack refused the last message: <code>{settings.lastError}</code>
          {settings.lastErrorAt ? ` (${formatDateTime(settings.lastErrorAt)})` : ''}
          {settings.failedCount > 0
            ? `. ${settings.failedCount} notification${settings.failedCount === 1 ? '' : 's'} gave up.`
            : ''}
        </span>
      </span>
    );
  }
  if (settings.lastDeliveryAt) {
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="slack-status">
        <CheckCircle2Icon className="size-3.5 shrink-0 text-primary" />
        Last delivered {formatDateTime(settings.lastDeliveryAt)}
      </span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground" data-testid="slack-status">
      Nothing delivered yet.
    </span>
  );
}
