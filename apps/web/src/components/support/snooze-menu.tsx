import { useRef } from 'react';
import { ClockIcon } from 'lucide-react';
import { MenuWords } from '@/components/email/parts';
import { capital, crashWords } from './parts';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

const when = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** At nine, `days` later: when a day of work begins, in the reader's own time zone. */
const morning = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);

export type Snooze = { until: string } | { untilReply: true } | { crashGroupId: string } | null;

type Crash = { groupId: string; title: string };
/**
 * Last, and never fewer or in another order while the menu is open: they are read again as it opens, and what comes then moves
 * nothing under the pointer. One that was fixed meanwhile can no longer be chosen.
 */
function Crashes({ crashes, onSnooze }: { crashes: Crash[]; onSnooze: (snooze: Snooze) => void }) {
  const shown = useRef<Crash[]>([]);
  for (const crash of crashes) if (!shown.current.some(({ groupId }) => groupId === crash.groupId)) shown.current.push(crash);
  return shown.current.map(({ groupId, title }) => (
    <DropdownMenuItem key={groupId} disabled={!crashes.some((crash) => crash.groupId === groupId)} onSelect={() => onSnooze({ crashGroupId: groupId })}>
      <span className="min-w-0">
        Until the crash is fixed
        {shown.current.length > 1 ? (
          <span dir="auto" className="line-clamp-2 break-words text-left text-xs text-muted-foreground">
            {capital(crashWords(title))}
          </span>
        ) : null}
      </span>
    </DropdownMenuItem>
  ));
}

/** SU-015: for one conversation or for a selection. `crashes` are the open crash groups it may wait for, which the reader can read. `onDate` asks for another time. */
export function SnoozeMenu({ crashes = [], snoozed = false, disabled = false, open, onOpenChange, onSnooze, onDate, label = 'Snooze' }: { crashes?: Crash[]; snoozed?: boolean; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void; onSnooze: (snooze: Snooze) => void; onDate: () => void; label?: string }) {
  const now = new Date();
  const times: [string, Date][] = [
    ['In three hours', new Date(Math.ceil((now.getTime() + 3 * 3_600_000) / 900_000) * 900_000)],
    ['Tomorrow', morning(now, 1)],
    // Of the week to come, also on a Monday.
    ['Next Monday', morning(now, (8 - now.getDay()) % 7 || 7)],
  ];
  return (
    <DropdownMenu {...(open === undefined ? {} : { open })} {...(onOpenChange ? { onOpenChange } : {})}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="px-2.5" disabled={disabled} title="Snooze (z)">
          <ClockIcon />
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-72">
        {snoozed ? (
          <>
            <DropdownMenuItem onSelect={() => onSnooze(null)}>End the snooze</DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem onSelect={() => onSnooze({ untilReply: true })}>
          <MenuWords label="Until they write" />
        </DropdownMenuItem>
        {times.map(([words, time]) => (
          <DropdownMenuItem key={words} onSelect={() => onSnooze({ until: time.toISOString() })}>
            <MenuWords label={words} hint={when.format(time)} />
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onSelect={onDate}>Until another time…</DropdownMenuItem>
        <Crashes crashes={crashes} onSnooze={onSnooze} />
        <p className="px-2 py-1.5 text-xs text-muted-foreground">It leaves the views of the team until then. If the person writes, it comes back at once.</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
