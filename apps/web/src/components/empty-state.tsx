import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** What would be here, why it is not, and the one thing to do about it. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-4 rounded-lg border border-dashed border-input px-6 py-14 text-center', className)}>
      {icon ? <div className="grid size-11 place-items-center rounded-lg bg-primary/12 text-primary [&_svg]:size-5">{icon}</div> : null}
      <div className="space-y-1.5">
        <p className="text-[15px] font-semibold">{title}</p>
        {description ? <p className="mx-auto max-w-md text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}
