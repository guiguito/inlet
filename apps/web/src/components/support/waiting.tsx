import { useQuery } from '@tanstack/react-query';
import { inboxApi } from '@/lib/support-inbox';
import { countWords } from './parts';

/** Section 8.1: how many conversations wait for the team, wherever a support database is named. */
export function SupportWaiting({ databaseId, inWords = false }: { databaseId: string; inWords?: boolean }) {
  // The inbox counts its views, exactly; one row is the least it gives beside them.
  const inbox = useQuery({ queryKey: ['support-waiting', databaseId], queryFn: () => inboxApi.list(databaseId, { view: 'to_answer', limit: 1 }) });
  const waiting = inbox.data?.counts.to_answer;
  if (waiting === undefined) return inWords ? null : inbox.error ? 'Unknown' : null;
  if (!inWords) return countWords(waiting);
  return waiting > 0 ? <span className="numeric shrink-0 text-xs text-muted-foreground">{countWords(waiting)} waiting</span> : null;
}
