import { useQueryClient } from '@tanstack/react-query';
import { useSessionState } from '@/lib/support-inbox';
import { Button } from '@/components/ui/button';

/** The page outlives the session it was opened with. What was written stays in this tab, and nothing goes under another name. */
export function SessionNotice() {
  const session = useSessionState();
  const queryClient = useQueryClient();
  if (session === 'here') return null;
  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-warning/60 bg-warning/10 px-4 py-2 text-[13px]">
      <p className="min-w-0 flex-1 basis-64">
        <strong className="font-semibold">{session === 'ended' ? 'Your session has ended.' : 'Somebody else is signed in now in this browser.'}</strong>{' '}
        {session === 'ended' ? 'Nothing is saved or sent until you sign in again.' : 'Nothing is saved or sent under their name.'} What you have written is kept in this tab.
      </p>
      {/* Within the page: the address and this tab's memory stay, and signing in leads back here. */}
      <Button size="sm" onClick={() => queryClient.setQueryData(['session'], null)}>
        Sign in again
      </Button>
    </div>
  );
}
