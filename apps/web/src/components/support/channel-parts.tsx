import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { deliveryApi } from '@/lib/email-delivery';
import { channelApi, type LinkedChannel, type SupportAddress } from '@/lib/support-channel';
import { arrives } from '@/components/email/receiving';
import { peopleKey } from '@/components/email/parts';

/** What the screens of the email channel read, and the way from them to the email database. */

export const channelKey = (databaseId: string) => ['support-channel', databaseId];
export const addressesKey = (databaseId: string) => ['support-addresses', databaseId];

/** Read again by itself: a connection fails, and a colleague unlinks, while the page is open. */
export const useChannel = (databaseId: string, enabled = true) => useQuery({ queryKey: channelKey(databaseId), queryFn: () => channelApi.read(databaseId), refetchInterval: 20_000, enabled });

const TEST_AWAITED_MS = 10 * 60_000;
/** Refused on its way, or never left. One that comes back after all has arrived, whatever was told of it before. */
export const hasFailed = ({ test }: SupportAddress) => test !== null && test.receivedAt === null && (test.bouncedAt !== null || test.reason !== null);
/** A mail server refused the last test, and nothing arrived since. */
export const isRefusing = (one: SupportAddress) => hasFailed(one) && one.test!.bouncedAt !== null && (one.lastMailAt === null || one.lastMailAt < one.test!.bouncedAt);
const isAwaited = (one: SupportAddress) => one.test !== null && one.test.receivedAt === null && !hasFailed(one) && Date.now() - Date.parse(one.test.sentAt) < TEST_AWAITED_MS;
export const useAddresses = (databaseId: string) =>
  useQuery({ queryKey: addressesKey(databaseId), queryFn: () => channelApi.addresses(databaseId), refetchInterval: (query) => (query.state.data?.some(isAwaited) ? 3_000 : 20_000) });

/** Somebody's role in the email database, and who administers it. Nothing is asked for one they cannot open. */
export function useEmailRole(emailDatabaseId: string | null, userId: string) {
  const members = useQuery({ queryKey: ['members', 'emailDatabase', emailDatabaseId], queryFn: () => api.listDatabaseMembers(emailDatabaseId!), enabled: emailDatabaseId !== null });
  return { role: members.data?.find((member) => member.userId === userId)?.effectiveRole, admins: (members.data ?? []).filter(({ effectiveRole }) => effectiveRole === 'admin').map(({ displayName }) => displayName), read: members.data !== undefined };
}

/** The receiving domain with its record, for who can open the email database. Under the key of its own page, which shares what either reads. */
export function useReceivingDomain(linked: Pick<LinkedChannel, 'emailDatabaseId' | 'name'> & { receivingDomain: { id: string } }) {
  const { emailDatabaseId: id, receivingDomain, name } = linked;
  return useQuery({
    queryKey: peopleKey(id, 'receiving-domain', receivingDomain.id),
    queryFn: () => deliveryApi.receivingDomain(id, receivingDomain.id),
    enabled: name !== null,
    refetchInterval: (query) => (query.state.data && arrives(query.state.data) ? 60_000 : 5_000),
  });
}

/** Whether mail to it arrives, as far as is known: the record brings it, and the provider takes it, or something was seen to arrive. */
export const receives = ({ state, providerTakes, testConnection, problems }: Pick<SupportAddress['receivingDomain'], 'state' | 'providerTakes' | 'testConnection' | 'problems'>, wasSeen: boolean): 'yes' | 'no' | 'unknown' =>
  testConnection || state !== 'found' || providerTakes === false ? 'no' : !problems.includes('receiving_domain') && (providerTakes || wasSeen) ? 'yes' : 'unknown';
/** Of a domain on the test connection, and what to do. */
export const forTests = (name: string) => `${name} is on the test connection, which receives nothing from people. Add a receiving domain on the connection of your mail provider, and choose it with Change in Channels, Email.`;
export const wasSeen = ({ lastMailAt, lastTestBackAt }: SupportAddress) => lastMailAt !== null || lastTestBackAt !== null;

export const names = (some: string[]) => new Intl.ListFormat('en').format(some);

export function EmailLink({ to, search, className, children }: { /** The email database. */ to: string; search: string; className?: string; children: ReactNode }) {
  return (
    <Link className={className ?? 'font-medium underline underline-offset-4'} to={`/email-databases/${to}?${search}`}>
      {children}
    </Link>
  );
}
export const onDomain = (id: string) => `tab=delivery&panel=domains&open=${id}`;

/** For what is said by the clock: the time, taken again every few seconds. */
export function useClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 2_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** A control found once it is drawn, for `focusNext`: what was pressed is gone with its page. */
export const onceDrawn = (selector: string): RefObject<HTMLElement | null> => ({
  get current() {
    return document.querySelector<HTMLElement>(selector);
  },
});
