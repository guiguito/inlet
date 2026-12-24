import { useEffect, type ReactNode } from 'react';
import { useBlocker } from 'react-router';
import { ConfirmDialog } from '@/components/confirm-dialog';

/** The state of a move that follows a save or a deletion: what is on screen is not lost by it, and nobody is asked. */
export const SETTLED = { settled: true };

/**
 * EM-405: leaving with something that would be lost asks first, whichever way one leaves: a link, a tab, the
 * back button or, in the browser's own words, a reload.
 */
export function AskBeforeLeaving({
  when,
  lost,
  title = 'Leave without saving?',
  leave = 'Leave without saving',
  stay = 'Keep editing',
  onLeave,
}: {
  when: boolean;
  lost: ReactNode;
  title?: string;
  leave?: string;
  stay?: string;
  onLeave?: () => void;
}) {
  // The state stays with its entry of the history, so going back to it is a move like another.
  const blocker = useBlocker(({ historyAction, nextLocation }) => when && (historyAction === 'POP' || nextLocation.state?.settled !== true));
  useEffect(() => {
    if (!when) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [when]);
  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => !open && blocker.reset?.()}
      title={title}
      description={<p>{lost}</p>}
      confirmLabel={leave}
      cancelLabel={stay}
      onConfirm={() => (onLeave?.(), blocker.proceed?.())}
    />
  );
}
