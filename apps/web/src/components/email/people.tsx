import { useEffect, useRef, useState } from 'react';
import type { Role } from '@inlet/shared';
import type { EmailDatabase, Member } from '@/lib/api';
import { ContactPage } from './contact';
import { ContactsPanel } from './contacts';
import { ImportPage, ImportsPage, NewImport } from './imports';
import { ListPage, ListsPanel } from './lists';
import { PeopleProvider, usePlace } from './parts';
import { SegmentPage } from './segment-editor';
import { SegmentsPanel } from './segments';
import { SuppressionsPanel } from './suppressions';

/**
 * People (Email PRD 8.1): contacts, lists, segments and suppressions, and the imports each leads to. What is
 * open is in the address, so that a link from elsewhere, or a reload, comes back to it; a search is not.
 */
export default function PeoplePanel({ database, panel, role, members }: { database: EmailDatabase; panel: string; role: Role | undefined; members: Member[] }) {
  const [kept] = useState(() => new Map<string, unknown>());
  return (
    <PeopleProvider value={{ database, isAdmin: role === 'admin', canEdit: role === 'admin' || role === 'creator', members, kept }}>
      <Screen panel={panel} />
    </PeopleProvider>
  );
}

const PANEL_NAMES: Record<string, string> = { contacts: 'Contacts', lists: 'Lists', segments: 'Segments', suppressions: 'Suppressions' };

function Screen({ panel }: { panel: string }) {
  const { open, params } = usePlace();
  const back = PANEL_NAMES[panel] ?? 'Contacts';
  // Back on the panel, the keyboard goes on from the line it left by, and the page scrolls to it.
  const left = useRef(open);
  useEffect(() => {
    if (left.current && !open && document.activeElement === document.body) document.querySelector<HTMLElement>(`main a[href*="open=${CSS.escape(left.current)}"]`)?.focus();
    left.current = open;
  }, [open]);
  if (open?.startsWith('ctc_')) return <ContactPage key={open} contactId={open} back={back} />;
  if (open?.startsWith('lst_') || open === 'new-list') return <ListPage key={open} listId={open === 'new-list' ? null : open} />;
  if (open?.startsWith('seg_') || open === 'new-segment') return <SegmentPage key={open} segmentId={open === 'new-segment' ? null : open} />;
  if (open === 'import') return <NewImport back={back} kind={panel === 'suppressions' ? 'suppressions' : 'contacts'} to={params.get('to')} />;
  if (open === 'imports') return <ImportsPage back={back} />;
  if (open?.startsWith('imp_')) return <ImportPage key={open} importId={open} back={back} to={params.get('to')} />;
  if (panel === 'lists') return <ListsPanel />;
  if (panel === 'segments') return <SegmentsPanel />;
  if (panel === 'suppressions') return <SuppressionsPanel />;
  return <ContactsPanel />;
}
