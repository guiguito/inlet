import * as React from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import { cn } from '@/lib/utils';

/**
 * Radix asks twice for one click on a tab, on the press and on the focus that follows it before React
 * has shown the first. Where a tab is in the address, that made two entries, and Back had to be pressed twice.
 */
export function Tabs({ onValueChange, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  const asked = React.useRef<string>(undefined);
  return (
    <TabsPrimitive.Root
      onValueChange={(value) => {
        if (asked.current === value) return;
        asked.current = value;
        window.setTimeout(() => (asked.current = undefined));
        onValueChange?.(value);
      }}
      {...props}
    />
  );
}

/**
 * Three levels, three shapes, so nested tabs never read as the same control twice:
 * `line` is a page's own tabs, on the rule under its header; `segmented` switches views
 * of one thing; `side` lists the panels of Settings (use with `orientation="vertical"`).
 */
type TabsLook = 'line' | 'segmented' | 'side';
const LookContext = React.createContext<TabsLook>('segmented');

const LIST: Record<TabsLook, string> = {
  line: 'flex items-end gap-5 overflow-x-auto border-b [scrollbar-width:none]',
  segmented: 'inline-flex h-9 max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-secondary p-1 [scrollbar-width:none]',
  side: 'flex gap-1 overflow-x-auto [scrollbar-width:none] lg:flex-col',
};

const TRIGGER: Record<TabsLook, string> = {
  line: 'relative h-10 text-sm font-medium after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-transparent data-[state=active]:after:bg-primary focus-visible:-outline-offset-2',
  segmented: 'h-7 rounded-md px-2 sm:px-3 text-[13px] font-medium data-[state=active]:bg-card data-[state=active]:shadow-xs',
  side: 'h-8 rounded-md px-3 text-sm font-medium hover:bg-accent/60 data-[state=active]:bg-accent lg:justify-start',
};

export function TabsList({
  className,
  look = 'segmented',
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & { look?: TabsLook }) {
  return (
    <LookContext.Provider value={look}>
      <TabsPrimitive.List className={cn(LIST[look], className)} {...props} />
    </LookContext.Provider>
  );
}

export function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const look = React.useContext(LookContext);
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap transition-colors',
        'text-muted-foreground hover:text-foreground data-[state=active]:text-foreground',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        TRIGGER[look],
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content className={cn('mt-6', className)} {...props} />;
}
