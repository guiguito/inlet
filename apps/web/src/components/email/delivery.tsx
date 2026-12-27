import { useState } from 'react';
import type { Role } from '@inlet/shared';
import type { EmailDatabase, Member } from '@/lib/api';
import { ConnectionPage } from './connection';
import { ConnectionsPanel, NewConnection } from './connections';
import { DomainPage, InspectDomain } from './domain';
import { DomainsPanel, NewDomain } from './domains';
import { HealthPanel } from './health';
import { LimitsPanel, NewWarmup } from './limits';
import { PeopleProvider, usePlace, useWayBack } from './parts';
import { NewReceivingDomain, ReceivingDomainPage } from './receiving';
import { SenderPage } from './senders';

/** Delivery (hub 8.1): Health, Connections, Domains and senders, Sending limits. What is open is in the address, as in People. */
export default function DeliveryPanel({ database, panel, role, members, userId }: { database: EmailDatabase; panel: string; role: Role | undefined; members: Member[]; userId: string }) {
  const [kept] = useState(() => new Map<string, unknown>());
  return (
    <PeopleProvider value={{ database, isAdmin: role === 'admin', canEdit: role === 'admin' || role === 'creator', members, userId, kept }}>
      <Screen panel={panel} />
    </PeopleProvider>
  );
}

function Screen({ panel }: { panel: string }) {
  const { open, params } = usePlace();
  useWayBack();
  if (open?.startsWith('ecn_')) return <ConnectionPage key={open} connectionId={open} />;
  if (open === 'new-connection') return <NewConnection />;
  if (open?.startsWith('edm_')) return <DomainPage key={open} domainId={open} />;
  if (open === 'new-domain') return <NewDomain on={params.get('on')} />;
  if (open?.startsWith('rcd_')) return <ReceivingDomainPage key={open} domainId={open} />;
  if (open === 'new-receiving-domain') return <NewReceivingDomain on={params.get('on')} />;
  if (open === 'inspect-domain') return <InspectDomain />;
  if (open?.startsWith('snd_') || open === 'new-sender') return <SenderPage key={open} senderId={open === 'new-sender' ? null : open} />;
  if (open === 'new-warmup') return <NewWarmup />;
  if (panel === 'connections') return <ConnectionsPanel />;
  if (panel === 'domains') return <DomainsPanel />;
  if (panel === 'limits') return <LimitsPanel />;
  return <HealthPanel />;
}
