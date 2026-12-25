import { ClockIcon } from 'lucide-react';
import { MenuWords } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

const when = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** At nine, `days` later: when a day of work begins, in the reader's own time zone. */
const morning = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);

export type Snooze = { until: string } | { untilReply: true } | null;

/** SU-015: for one conversation or for a selection. `onDate` asks for another time. */
export function SnoozeMenu({ snoozed = false, disabled = false, open, onOpenChange, onSnooze, onDate, label = 'Snooze' }: { snoozed?: boolean; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void; onSnooze: (snooze: Snooze) => void; onDate: () => void; label?: string }) {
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
        <p className="px-2 py-1.5 text-xs text-muted-foreground">It leaves the views of the team until then. If the person writes, it comes back at once.</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
