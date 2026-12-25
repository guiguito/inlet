import { useEffect, useState } from 'react';
import { Undo2Icon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { pluralize } from '@/lib/format';

/** A reply of this member that has not left yet. `until` is by the clock of this page. */
export type Leaving = { entryId: string; conversationId: string; name: string; until: number };

/**
 * SU-082: ten seconds to take a reply back. It follows the member to the next conversation, since that is where they
 * are by the time they think of it.
 */
export function UndoStrip({ leaving, busy, onTakeBack }: { leaving: Leaving[]; busy: boolean; onTakeBack: (one: Leaving) => void }) {
  const [now, setNow] = useState(Date.now);
  const waits = leaving.length > 0;
  useEffect(() => {
    if (!waits) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [waits]);
  const shown = leaving.filter(({ until }) => until > now);
  if (shown.length === 0) return null;
  return (
    <ul aria-label="Replies on their way" className="w-full shrink-0 divide-y border-t bg-rail">
      {shown.map((one) => (
        <li key={one.entryId} className="flex items-center justify-between gap-3 px-4 py-2 text-left text-[13px]">
          <span className="min-w-0 break-words">
            Your reply to{' '}
            <span className="inline-block max-w-44 truncate align-bottom font-medium" dir="auto">
              {one.name}
            </span>{' '}
            is on its way. <span className="numeric text-muted-foreground">Taking it back is possible for {pluralize(Math.ceil((one.until - now) / 1_000), 'second')}.</span>
          </span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onTakeBack(one)}>
            <Undo2Icon />
            Take it back
          </Button>
        </li>
      ))}
    </ul>
  );
}
