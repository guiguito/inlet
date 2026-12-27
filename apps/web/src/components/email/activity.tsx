import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { deliveryApi, type ActivityEntry, type Stream } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { STREAM_WORDS, useConnections, useSenders } from './delivery-parts';
import { SendingLink, timeIn } from './sending-parts';
import { Failed, Pager, peopleKey, usePages, usePeople } from './parts';

const PAGE = 50;

/** EM-120: who changed what. Readable by a Viewer, kept for the life of the email database, and without an address. */
export function ActivityPanel() {
  const { database } = usePeople();
  const pages = usePages('activity', '');
  const log = useQuery({ queryKey: peopleKey(database.id, 'activity', pages.cursor), queryFn: () => deliveryApi.activity(database.id, { cursor: pages.cursor, limit: PAGE }), placeholderData: keepPreviousData });
  const rows = log.data?.activity ?? [];
  // An entry holds the ID of what it is about, and its name only when it was made or deleted.
  const [connections, senders] = [useConnections(), useSenders()];
  // Only its members see the name of an analytics database.
  const analytics = useQuery({ queryKey: ['analytics-databases', database.projectId], queryFn: () => api.listAnalyticsDatabases(database.projectId), enabled: rows.some(({ kind }) => kind === 'analytics_linked'), retry: false });
  const nameOf = (id: string | null) => analytics.data?.find((one) => one.id === id)?.name ?? connections.data?.find((one) => one.id === id)?.name ?? senders.data?.find((one) => one.id === id)?.label;
  return (
    <div className="space-y-4">
      <p className="max-w-[84ch] text-sm text-muted-foreground">Who changed what in this email database, kept for as long as it exists. It holds counts and settings, and never the address of a contact.</p>
      {!log.data && log.error ? (
        <Failed error={log.error} retry={log.refetch} />
      ) : !log.data ? (
        <Skeleton className="h-64" />
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing yet" description="Changes to settings, connections, domains and webhooks appear here, with imports and changes to many contacts." />
      ) : (
        <Card className={cn(log.isPlaceholderData && 'opacity-60')} aria-busy={log.isPlaceholderData}>
          <Table region="Activity">
            <caption className="sr-only">Activity, newest first</caption>
            <TableHeader>
              <TableRow>
                <TableHead>What</TableHead>
                <TableHead>Who</TableHead>
                <TableHead>When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((entry) => (
                <TableRow key={entry.id} data-testid="activity-row">
                  <TableCell className="min-w-64 max-w-2xl whitespace-normal break-words">{sentence(entry, entry.sendingName ?? nameOf(entry.subjectId))}
                    {entry.subjectId && entry.sendingName ? (
                      <>
                        {' '}
                        <SendingLink id={entry.subjectId}>
                          Open it<span className="sr-only">: {entry.sendingName}</span>
                        </SendingLink>
                      </>
                    ) : null}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {entry.actor === null ? (
                      <span className="text-muted-foreground">Inlet itself</span>
                    ) : entry.actor.kind === 'key' ? (
                      <>
                        <Badge variant="outline">Key</Badge> {entry.actor.name ?? 'since deleted'}
                      </>
                    ) : (
                      (entry.actor.name ?? 'Somebody who left')
                    )}
                  </TableCell>
                  <TableCell className="numeric whitespace-nowrap text-muted-foreground">{formatDateTime(entry.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager pages={pages} size={PAGE} shown={rows.length} next={log.data.nextCursor} noun="entries" busy={log.isPlaceholderData} />
        </Card>
      )}
    </div>
  );
}

// --- Words -----------------------------------------------------------------------

type Facts = Record<string, unknown>;
const t = (value: unknown, otherwise = '') => (typeof value === 'string' && value !== '' ? value : otherwise);
const n = (value: unknown) => (typeof value === 'number' ? value : 0);
const facts = (value: unknown): Facts => (typeof value === 'object' && value !== null ? (value as Facts) : {});
const list = (values: unknown) => (Array.isArray(values) ? new Intl.ListFormat('en').format(values.map((value) => FIELD_WORDS[String(value)] ?? String(value))) : '');
/** Names of settings, where the API's are not a person's. */
const FIELD_WORDS: Record<string, string> = {
  fromName: 'From name', fromAddress: 'From address', fromDomain: 'its domain', replyTo: 'reply-to address', postalAddress: 'postal address', brandId: 'brand',
  accessKeyId: 'credential', secretAccessKey: 'its secret', apiKey: 'credential', signingSecret: 'signing secret', configurationSet: 'configuration set', queueUrl: 'event queue', dailyLimit: 'daily limit', monthlyLimit: 'monthly limit',
  trackingOff: 'the statement that tracking is off', url: 'address', listIds: 'lists', messageMonths: 'messages', contentDays: 'their content', eventDays: 'events', customEventMonths: 'custom events',
  addressesPerDay: 'different addresses a day', criticalAddressesPerDay: 'further addresses a day for critical messages', automaticPerHour: 'automatic messages an hour', automaticPerDay: 'automatic messages a day',
  bouncePercent: 'refused for good, in %', complaintPercent: 'reported as spam, in %',
};
/** Of two sets of settings, those that differ: "messages from 13 to 6". */
function differences({ before, after }: Facts): string {
  const [was, is] = [facts(before), facts(after)];
  return Object.keys(is)
    .filter((key) => is[key] !== was[key])
    .map((key) => `${FIELD_WORDS[key] ?? key} from ${String(was[key] ?? 'none')} to ${String(is[key] ?? 'none')}`)
    .join(', ');
}
const BULK: Record<string, string> = { add_tags: 'Tags added to', remove_tags: 'Tags removed from', subscribe: 'Subscribed:', unsubscribe: 'Recorded as having left:', take_off: 'Taken off a list:', delete: 'Deleted:' };
const counts = (details: Facts) => (['created', 'updated', 'unchanged', 'refused', 'leftAlone'] as const).filter((key) => n(details[key]) > 0).map((key) => `${n(details[key]).toLocaleString()} ${key === 'leftAlone' ? 'left alone' : key}`).join(', ');

const HELD: Record<string, string> = { audience_grew: 'more people would receive it than were confirmed', preflight_failed: 'a check failed', events_missing: 'no news of its messages arrives', key_sending_off: 'key sending was turned off', restored_from_backup: 'the database was restored from a backup', wave_held: 'its next wave was put on hold' };

/** EM-263: which limit was passed, and by how much. */
function passed(d: Record<string, unknown>): string {
  for (const [measure, words] of [['bounces', 'bounced for good'], ['complaints', 'were reported as spam']] as const) {
    const { crossed, count, of, limitPercent } = (d[measure] ?? {}) as Record<string, unknown>;
    if (crossed === true) return `: ${n(count).toLocaleString()} of ${n(of).toLocaleString()} messages ${words}, and the limit is ${n(limitPercent)}%`;
  }
  return '';
}

/** `subject`: the name of the connection or the sender, while it exists and whoever reads may see it. */
function sentence({ kind, details: d }: ActivityEntry, subject?: string): string {
  const name = t(d.name, t(d.label, t(d.domain)));
  const titled = subject ?? 'A sending';
  const connection = subject ? `The connection ${subject}` : 'A connection';
  switch (kind) {
    case 'tracking_changed': return `Tracking changed: ${differences(d)}.`;
    case 'retention_changed': return `Retention changed: ${differences(d)}.`;
    case 'key_sending_changed': return d.keySending ? 'Keys may send to many people.' : 'Keys may no longer send to many people.';
    case 'key_limits_changed': return `Limits of keys changed: ${differences(d)}.`;
    case 'guard_limits_changed': return `The guard changed: ${differences(d)}.`;
    case 'cap_changed': return d.after ? `The frequency cap is now ${pluralize(n(facts(d.after).messages), 'marketing message')} to one person in ${pluralize(n(facts(d.after).days), 'day')}.` : 'The frequency cap was switched off.';
    case 'quiet_hours_changed': return d.after ? `Quiet hours are now from ${t(facts(d.after).from)} to ${t(facts(d.after).to)}.` : 'Quiet hours were switched off.';
    case 'member_invited': return `Somebody was invited as ${t(d.role)}${d.scope === 'project' ? ' of the project' : ''}.`;
    case 'contacts_batch': return `Contacts written together: ${counts(d)}.${n(d.confirmations) > 0 ? ` ${pluralize(n(d.confirmations), 'person', 'people')} asked to confirm.` : ''}${n(d.welcomes) > 0 ? ` ${pluralize(n(d.welcomes), 'person', 'people')} welcomed.` : ''}`;
    case 'contacts_bulk': return `${BULK[t(d.action)] ?? 'Changed:'} ${pluralize(n(d.changed), 'contact')}${n(d.refused) > 0 ? `, ${n(d.refused).toLocaleString()} refused` : ''}.${d.finished === false ? ' It was not finished.' : ''}`;
    case 'contact_deleted': return `${pluralize(Math.max(1, n(d.contacts)), 'contact')} deleted.`;
    case 'newsletter_deleted': return `The newsletter ${name} was deleted, with its list, ${pluralize(n(d.subscribed), 'subscription')} and ${pluralize(n(d.issues), 'issue')}.`;
    case 'list_deleted': return `The list ${name} was deleted, with ${pluralize(n(d.subscribed), 'subscription')}.`;
    case 'suppression_lifted': return `A suppression was lifted: ${t(d.reason).replaceAll('_', ' ')}.`;
    case 'provider_suppressions_read': return `The provider’s own list was read: ${pluralize(n(d.added), 'address', 'addresses')} added to the suppressions.`;
    case 'import_finished': return `An import of ${t(d.kind, 'contacts')} finished: ${counts(d) || 'nothing changed'}.`;
    case 'import_failed': return `An import stopped before its end${counts(d) ? `: ${counts(d)}` : ''}.`;
    case 'confirmation_published': return `The confirmation message of ${name} was published.`;
    case 'welcome_published': return `The welcome message of ${name} was published.`;
    case 'welcome_switched': return `The welcome message of ${name} was switched ${d.on ? 'on' : 'off'}.`;
    case 'automatic_released': return `${pluralize(n(d.messages), 'automatic message')} that waited ${n(d.messages) === 1 ? 'was' : 'were'} sent${n(d.skipped) > 0 ? `, and ${n(d.skipped).toLocaleString()} not, to people it no longer concerned` : ''}.`;
    case 'automatic_dropped': return `${pluralize(n(d.messages), 'automatic message')} ${n(d.messages) === 1 ? 'was' : 'were'} dropped.`;
    case 'connection_added': return `The connection ${name} was added.`;
    case 'connection_changed': return `${connection} was changed: ${list(d.changed)}.`;
    case 'connection_deleted': return `The connection ${name} was deleted.`;
    case 'connection_paused': return `${connection} was paused${d.by === 'person' ? '' : ' by its provider'}.`;
    case 'connection_resumed': return `${connection} sends again.`;
    case 'stream_assigned': {
      const moved = facts(d.before).connectionId !== facts(d.after).connectionId;
      const messages = `${STREAM_WORDS[t(d.stream) as Stream]?.name ?? 'Some'} messages`;
      return moved && subject ? `${messages} leave through ${subject}.` : `${messages} were given another ${moved ? 'connection' : 'default sender'}.`;
    }
    case 'sender_created': return `The sender ${name} was created.`;
    case 'sender_changed': return `${subject ? `The sender ${subject}` : 'A sender'} was changed: ${list(d.changed)}.`;
    case 'sender_deleted': return `The sender ${name} was deleted.`;
    case 'test_sent': return `${pluralize(Math.max(1, n(d.messages)), 'test message')} sent.`;
    case 'diagnostic_sent': return 'A diagnostic message was sent.';
    case 'domain_added': return `The domain ${name} was added.`;
    case 'domain_changed': return d.returnPath ? `The return path of ${name} is now ${t(d.returnPath)}.` : `The return path of ${name} is the provider’s own again.`;
    case 'domain_paused': return `Marketing and service messages from ${name} were paused: receivers refuse its mail.`;
    case 'domain_resumed': return `Messages leave from ${name} again.`;
    case 'domain_deleted': return `The domain ${name} was deleted.`;
    case 'receiving_domain_added': return `The receiving domain ${name} was added.`;
    case 'receiving_domain_set_up': return `Receiving was set up for ${name}.`;
    case 'receiving_domain_deleted': return `The receiving domain ${name} was deleted.`;
    case 'link_domain_changed': return d.after ? `The link domain is now ${t(d.after)}.` : 'Links lead to the address of this Inlet again.';
    case 'warmup_started': return `A warm-up of ${name} was started: ${n(d.firstVolume).toLocaleString()} to ${n(d.targetVolume).toLocaleString()} messages a day in ${n(d.days)} days.`;
    case 'warmup_changed': {
      const [was, is] = [facts(d.before), facts(d.after)];
      const what = is.state !== was.state ? (is.state === 'paused' ? 'was paused' : 'goes on') : is.day !== was.day ? `went to day ${n(is.day)}` : is.advisory ? 'only warns now' : 'holds again';
      return `The warm-up of ${name} ${what}.`;
    }
    case 'warmup_ended': return d.reached ? 'A warm-up reached its last day.' : `The warm-up of ${name} was ended.`;
    case 'webhook_created': return `The webhook ${name} was created, to ${t(d.origin)}.`;
    case 'webhook_changed': return `The webhook ${name} was changed: ${list(d.changed)}.`;
    case 'webhook_secret_rotated': return `The secret of the webhook ${name} was rotated.`;
    case 'webhook_paused': return `The webhook ${name} was paused.`;
    case 'webhook_resumed': return `The webhook ${name} was resumed.`;
    case 'webhook_disabled': return `The webhook ${name} was disabled after three days of failures.`;
    case 'webhook_deleted': return `The webhook ${name} was deleted.`;
    case 'restore_released': return `Released after a restore from a backup: ${pluralize(n(d.unknown), 'message')} marked as unknown.`;
    case 'sending_sent': return d.scheduled ? `${titled} started at its time, for ${pluralize(n(d.recipients), 'person', 'people')}.` : `${titled} was sent to ${pluralize(n(d.recipients), 'person', 'people')}.`;
    case 'sending_scheduled': return `${titled} was ${d.moved ? 'moved' : 'scheduled'} to ${d.timezone ? timeIn(t(d.at), t(d.timezone)) : timeIn(t(d.at))}, for ${pluralize(n(d.recipients), 'person', 'people')}.`;
    case 'sending_unscheduled': return d.heldDays ? `${titled} was held for ${pluralize(n(d.heldDays), 'day')} and is a draft again.` : `${titled} is a draft again.`;
    case 'sending_updated': return `The scheduled version of ${subject ?? 'a sending'} was updated, for ${pluralize(n(d.recipients), 'person', 'people')}.`;
    case 'sending_confirmed': return d.hadLeft === true ? `${titled} had left before the restore: ${pluralize(n(d.unknown), 'message')} marked as unknown, and it is over.` : `${titled} was held, and goes on for ${pluralize(n(d.recipients), 'person', 'people')}.`;
    case 'sending_retried': return `The failed messages of ${subject ?? 'a sending'} were sent again, to ${pluralize(n(d.recipients), 'person', 'people')}.`;
    case 'sending_paused': return `${titled} was paused${d.by === 'guard' ? ` by the guard${passed(d)}` : ''}${d.until ? ` until ${timeIn(t(d.until))}` : ''}.`;
    case 'sending_resumed': return `${titled} was resumed.`;
    case 'sending_stopped': return `${titled} was stopped for good.`;
    case 'sending_finished': return `${titled} is over: ${pluralize(n(d.accepted), 'message')} accepted${n(d.unknown) > 0 ? `, ${n(d.unknown).toLocaleString()} unknown` : ''}.`;
    case 'sending_failed': return `${titled} failed: no message was accepted.`;
    case 'sending_held': return `${titled} is held${HELD[t(d.reason)] ? `: ${HELD[t(d.reason)]}` : ''}.${d.paused ? ` ${facts(d.paused).by === 'guard' ? 'The guard' : 'Somebody'} had paused it.` : ''}`;
    case 'analytics_linked': return d.after ? `What happens to messages is copied to ${subject ?? 'an analytics database'} from now on.` : `The link to ${subject ?? 'the analytics database'} was taken away.`;
    case 'variant_chosen': {
      const version = `Version ${t(d.winner).toUpperCase()}`;
      const of = subject ?? 'a sending';
      return d.by === 'person' ? `${version} of ${of} was chosen for the others.` : d.by === 'rule' ? `${version} of ${of} did better in its test, and goes to the others.` : `Not enough people to tell the two versions of ${of} apart: version A goes to the others.`;
    }
    case 'wave_released': return `Wave ${n(d.wave)} of ${subject ?? 'a sending'} was released to ${pluralize(n(d.people), 'person', 'people')}.`;
    default: return `${kind.replaceAll('_', ' ').replace(/^./, (first) => first.toUpperCase())}.`;
  }
}
