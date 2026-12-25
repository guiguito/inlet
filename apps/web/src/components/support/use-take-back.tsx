import { useState, type ReactNode, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { inboxApi, type SupportConversation } from '@/lib/support-inbox';
import { errorText, useAct, usePlace } from '@/components/email/parts';
import { putBack } from './drafts';
import { personName, useRefreshInbox } from './parts';
import type { Left } from './reply-box';
import type { Opening } from './start-dialog';
import { UndoStrip, type Leaving } from './undo-strip';
import { editConversation } from './use-conversation';

/** SU-082, less what the answer took to come: the server decides, and says so when it is too late. */
const UNDO_MS = 9_500;

/**
 * The replies of this member that are on their way, wherever in the inbox they are by now, and taking one back: its text
 * and images are in its box again. `wanted` is then the conversation whose box should have the focus.
 */
export function useTakeBack({ databaseId, userId, conversation, wanted, onDeleted }: { databaseId: string; userId: string; /** The open one. */ conversation: SupportConversation | undefined; wanted: RefObject<string | null>; /** SU-073: it had opened a conversation, which is gone with it. */ onDeleted: (opening: Opening) => void }): { onLeft: (left: Left) => void; strip: ReactNode } {
  const { go } = usePlace();
  const queryClient = useQueryClient();
  const refresh = useRefreshInbox(databaseId);
  const open = conversation?.id;
  const [sentHere, setSentHere] = useState<Leaving[]>([]);
  const [gone, setGone] = useState<string[]>([]);
  const onLeft = ({ entry, conversationId, name }: Left) => setSentHere((all) => [...all.filter(({ until }) => until > Date.now()), { entryId: entry.id, conversationId, name, until: Date.now() + UNDO_MS }]);
  // Those of before the page was loaded, and the one that opened a conversation.
  const others: Leaving[] = (conversation?.entries ?? [])
    .filter(({ id, status, author, leavesAt }) => status === 'leaving' && leavesAt && author.kind === 'user' && author.id === userId && !sentHere.some(({ entryId }) => entryId === id))
    .map(({ id, leavesAt }) => ({ entryId: id, conversationId: conversation!.id, name: personName(conversation!.requester), until: Date.parse(leavesAt!) - 500 }));
  const leaving = [...sentHere, ...others].filter(({ entryId }) => !gone.includes(entryId));
  const takeBack = useAct({
    mutationFn: async ({ entryId, conversationId }: Leaving) => {
      const back = await inboxApi.takeBack(databaseId, conversationId, entryId);
      setGone((all) => [...all, entryId]);
      const held = queryClient.getQueriesData<SupportConversation>({ queryKey: ['support-conversation', databaseId] }).find(([, one]) => one?.id === conversationId);
      const deleted = await inboxApi.read(databaseId, conversationId).then(
        () => false,
        (error: unknown) => error instanceof ApiError && error.code === 'conversation_not_found',
      );
      if (deleted) {
        // SU-073: the reply had opened it. What was written goes back to where it was written.
        onDeleted({ userId: held?.[1]?.requester.userId ?? '', subject: held?.[1]?.subject ?? '', markdown: back.markdown });
        if (open === conversationId) go({ conversation: null, about: null }, { replace: true });
        queryClient.removeQueries({ queryKey: held?.[0] ?? ['support-conversation', databaseId, conversationId] });
      } else {
        if (held) await editConversation(queryClient, databaseId, String(held[0][2]), (one) => ({ ...one, entries: one.entries.filter(({ id }) => id !== entryId) }));
        wanted.current = conversationId;
        putBack({ userId, databaseId, conversationId }, back);
        if (open !== conversationId) go({ conversation: conversationId, about: null });
      }
      await refresh();
    },
    onError: (error) => {
      toast.error(errorText(error));
      void refresh();
    },
  });
  return { onLeft, strip: <UndoStrip leaving={leaving} busy={takeBack.isPending} onTakeBack={takeBack.mutate} /> };
}
