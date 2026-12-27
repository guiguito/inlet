import { lazy, Suspense, useState } from 'react';
import type { Role } from '@inlet/shared';
import type { EmailDatabase, Member } from '@/lib/api';
import { Skeleton } from '@/components/ui/skeleton';
import { LogPanel } from './message-log';
import { MessagePage } from './message';
import { OverviewPanel } from './overview';
import { PeopleProvider, usePlace, useWayBack } from './parts';
import { ReportPage } from './report';
import { TransactionalPanel } from './transactional';

// The editor, with the parser and the words of 18 languages behind it, weighs on nobody who came to read the log.
const Studio = lazy(() => import('./studio'));

/** Messages (hub 8.1). Flows are not there yet. What is open is in the address, as in People. */
export default function MessagesPanel({ database, panel, role, members, userId }: { database: EmailDatabase; panel: string; role: Role | undefined; members: Member[]; userId: string }) {
  const [kept] = useState(() => new Map<string, unknown>());
  return (
    <PeopleProvider value={{ database, isAdmin: role === 'admin', canEdit: role === 'admin' || role === 'creator', members, userId, kept }}>
      <Screen panel={panel} />
    </PeopleProvider>
  );
}

function Screen({ panel }: { panel: string }) {
  const { open } = usePlace();
  useWayBack();
  if (open?.startsWith('msg_')) return <MessagePage key={open} messageId={open} />;
  if (open && /^(?:report|label):/.test(open)) return <ReportPage key={open} address={open} />;
  if (panel === 'templates' || panel === 'campaigns' || panel === 'newsletters' || open === 'send' || open === 'samples') {
    return (
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Studio panel={panel} />
      </Suspense>
    );
  }
  if (panel === 'transactional') return <TransactionalPanel />;
  if (panel === 'log') return <LogPanel />;
  return <OverviewPanel />;
}
