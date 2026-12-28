import { useId, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { pluralize } from '@/lib/format';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

const refusedFor = (error: unknown) => (error instanceof ApiError && error.code === 'support_replies_pending' ? (error.details[0]?.message ?? 'Replies wait to leave by email') : null);

/**
 * SU-050, SU-004: what would be lost with an email channel, and a person who says so. Of the dialogs that unlink one, or delete its email database or its
 * project. `waiting` is what was counted before; a reply written meanwhile is refused, and asks then. `error`: what is left for the dialog to say.
 */
export function useLosingReplies(failed: unknown, waiting: number, act: 'Unlink' | 'Delete') {
  const id = useId();
  const refused = refusedFor(failed);
  // The next try clears the refusal, and what was answered to it stays on screen.
  const last = useRef<string | null>(null);
  if (refused) last.current = refused;
  // What the caller reads goes on being read, and a refusal is of one moment.
  const words = waiting > 0 ? `${pluralize(waiting, 'reply', 'replies')} ${waiting === 1 ? 'waits' : 'wait'} to leave by email` : last.current;
  const count = waiting > 0 ? waiting : Number(last.current?.replace(/\D/g, '') ?? 0);
  /** How many were accepted: to lose more is another question. */
  const [upTo, setUpTo] = useState(0);
  const accepted = count > 0 && count <= upTo;
  return {
    accepted,
    blocked: words !== null && !accepted,
    error: refused ? null : failed,
    /** As the dialog closes: another time, it is asked again. */
    forget: () => {
      last.current = null;
      setUpTo(0);
    },
    ask:
      words === null ? null : (
        <div className="space-y-2.5 rounded-md border border-warning/60 bg-warning/10 px-3 py-2.5 text-sm">
          <p role={refused ? 'alert' : undefined} className="font-medium">
            {words}.
          </p>
          <div className="flex items-start gap-2">
            <Checkbox id={id} className="mt-0.5" checked={accepted} onCheckedChange={(on) => setUpTo(on === true ? count : 0)} />
            <Label htmlFor={id} className="font-normal leading-snug">
              What waits will never be sent. {act} all the same.
            </Label>
          </div>
        </div>
      ),
  };
}
