import { Component, Suspense, type ReactNode } from 'react';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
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

/** Why something did not work, where it was asked for. */
export function Problem({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" className="text-[13px] text-destructive">
      {children}
    </p>
  ) : null;
}

/** A panel whose code is loaded when it is shown. After an upgrade of Inlet, the files an open page names are gone. */
export class LazyPanel extends Component<{ children: ReactNode; /** Of what may turn out to be nothing: null. */ fallback?: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return <Suspense fallback={this.props.fallback === undefined ? <Skeleton className="h-64" /> : this.props.fallback}>{this.props.children}</Suspense>;
    return (
      <EmptyState
        title="This part of the page did not load"
        description="Inlet may have been upgraded since you opened it."
        action={
          <Button variant="outline" onClick={() => window.location.reload()}>
            Reload the page
          </Button>
        }
      />
    );
  }
}
