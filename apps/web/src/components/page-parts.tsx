import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Settings: its panels listed on the left, the open one with the rest of the width. */
export const SETTINGS_LAYOUT = 'grid grid-cols-1 gap-6 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-10';

/** A state in words, with a dot that repeats it. */
export function StateDot({ tone, children }: { tone: 'on' | 'off'; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden="true" className={cn('size-2 rounded-full', tone === 'on' ? 'bg-success' : 'bg-muted-foreground/50')} />
      {children}
    </span>
  );
}
