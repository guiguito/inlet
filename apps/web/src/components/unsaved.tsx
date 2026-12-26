import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useBlocker } from 'react-router';
import { ConfirmDialog } from '@/components/confirm-dialog';

/** The state of a move that follows a save or a deletion: what is on screen is not lost by it, and nobody is asked. */
export const SETTLED = { settled: true };
const SAVING_MS = 800;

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
  save,
  leaving,
}: {
  when: boolean;
  lost: ReactNode;
  title?: string;
  leave?: string;
  stay?: string;
  onLeave?: () => void;
  /** Of an editor that saves by itself: tried first, and nobody is asked once it answers true. */
  save?: () => Promise<boolean>;
  /** Whether the question is on screen, for a save that would go somewhere by itself: one goes where one was going. */
  leaving?: RefObject<boolean>;
}) {
  // The state stays with its entry of the history, so going back to it is a move like another.
  const blocker = useBlocker(({ historyAction, nextLocation }) => when && (historyAction === 'POP' || nextLocation.state?.settled !== true));
  useEffect(() => {
    if (!when) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [when]);
  const blocked = blocker.state === 'blocked';
  if (leaving) leaving.current = blocked;
  // Saved while the question was on screen: nothing is lost any more, and one goes where one was going.
  useEffect(() => {
    if (blocked && !when && !save) blocker.proceed?.();
  }, [blocked, when]);
  const [refused, setRefused] = useState(false);
  const now = useRef({ blocker, save });
  now.current = { blocker, save };
  useEffect(() => {
    if (!blocked || !now.current.save) return;
    let here = true;
    const ask = () => here && setRefused(true);
    void now.current.save().then((done) => (done ? here && now.current.blocker.proceed?.() : ask()));
    // A slow answer: one may choose meanwhile, and goes on as soon as it comes.
    const timer = window.setTimeout(ask, SAVING_MS);
    return () => {
      here = false;
      window.clearTimeout(timer);
      setRefused(false);
    };
  }, [blocked]);
  return (
    <ConfirmDialog
      open={blocked && (!save || refused)}
      onOpenChange={(open) => !open && blocker.reset?.()}
      title={title}
      description={<p>{lost}</p>}
      confirmLabel={leave}
      cancelLabel={stay}
      onConfirm={() => (onLeave?.(), blocker.proceed?.())}
    />
  );
}
