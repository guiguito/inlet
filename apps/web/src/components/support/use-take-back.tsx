import { useEffect, type ReactNode, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { inboxApi, type SupportConversation } from '@/lib/support-inbox';
import { errorText, useAct, usePlace } from '@/components/email/parts';
import { putBack } from './drafts';
import { addLeaving, dropLeaving, useLeaving, type Leaving } from './leaving';
import { addOpening } from './openings';
import { personName, useRefreshInbox } from './parts';
import { takenBack } from './sending';
import { UndoStrip } from './undo-strip';
import { editConversation } from './use-conversation';

/**
 * The replies of this member that are on their way, wherever in the inbox they are by now, and taking one back: its text
 * and images are in its box again. `wanted` is then the conversation whose box should have the focus.
 */
export function useTakeBack({ databaseId, userId, conversation, wanted, onDeleted }: { databaseId: string; userId: string; /** The open one. */ conversation: SupportConversation | undefined; wanted: RefObject<string | null>; /** SU-073: it had opened a conversation, which is gone with it. */ onDeleted: () => void }): ReactNode {
  const { go } = usePlace();
  const queryClient = useQueryClient();
  const refresh = useRefreshInbox(databaseId);
  const open = conversation?.id;
  const whose = { userId, databaseId };
  const leaving = useLeaving(whose);
  // Those of before the page was loaded, or whose first answer was lost: the conversation tells them.
  useEffect(() => {
    addLeaving(
      whose,
      (conversation?.entries ?? []).flatMap(({ id, status, author, leavesAt }) =>
        status === 'leaving' && leavesAt && author.kind === 'user' && author.id === userId ? [{ entryId: id, conversationId: conversation!.id, name: personName(conversation!.requester), until: Date.parse(leavesAt) - 500 }] : [],
      ),
    );
  }, [conversation?.entries]);
  const takeBack = useAct({
    mutationFn: async ({ entryId, conversationId }: Leaving) => {
      const place = { userId, databaseId, conversationId };
      const held = queryClient.getQueriesData<SupportConversation>({ queryKey: ['support-conversation', databaseId] }).find(([, one]) => one?.id === conversationId);
      const before = held?.[1] ?? (await inboxApi.read(databaseId, conversationId));
      const back = await inboxApi.takeBack(databaseId, conversationId, entryId);
      const deleted = await inboxApi.read(databaseId, conversationId).then(
        () => false,
        (error: unknown) => error instanceof ApiError && error.code === 'conversation_not_found',
      );
      if (deleted) {
        // SU-073: the reply had opened it. What was written goes back to where it was written.
        addOpening(whose, { userId: before.requester.userId ?? '', subject: before.subject, markdown: back.markdown });
        onDeleted();
        if (open === conversationId) go({ conversation: null, about: null }, { replace: true });
        queryClient.removeQueries({ queryKey: held?.[0] ?? ['support-conversation', databaseId, conversationId] });
      } else {
        if (held) await editConversation(queryClient, databaseId, String(held[0][2]), (one) => ({ ...one, entries: one.entries.filter(({ id }) => id !== entryId) }));
        wanted.current = conversationId;
        takenBack(place, before.entries.find(({ id }) => id === entryId)?.position ?? 0);
        putBack(place, back);
        if (open !== conversationId) go({ conversation: conversationId, about: null });
      }
      dropLeaving(whose, entryId);
      await refresh();
    },
    onError: (error) => {
      toast.error(errorText(error));
      void refresh();
    },
  });
  return <UndoStrip leaving={leaving} busy={takeBack.isPending} onTakeBack={takeBack.mutate} />;
}
