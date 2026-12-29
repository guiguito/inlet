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
import { takenBack, untilAnswered } from './sending';
import { UndoStrip } from './undo-strip';
import { editConversation } from './use-conversation';

const isGone = (error: unknown) => error instanceof ApiError && ['not_found', 'conversation_not_found'].includes(error.code);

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
      let silent = false;
      const onSilent = () => {
        if (!silent) toast('Inlet did not answer. It is asked again until it does.');
        silent = true;
      };
      const isStopped = () => false;
      const undone = (await untilAnswered(() => inboxApi.takeBack(databaseId, conversationId, entryId), { onSilent, isStopped }))!;
      const own = before.entries.find(({ id }) => id === entryId);
      // Gone, after an answer that was lost: that one had taken it back. What it said is on this page.
      const isBack = silent && 'error' in undone && isGone(undone.error);
      if ('error' in undone && !(isBack && own)) throw undone.error;
      const back = 'answer' in undone ? undone.answer : { markdown: own!.markdown ?? '', attachments: own!.attachments };
      const there = (await untilAnswered(() => inboxApi.read(databaseId, conversationId), { onSilent, isStopped }))!;
      const deleted = 'error' in there && isGone(there.error);
      if (deleted) {
        // SU-073: the reply had opened it. What was written goes back to where it was written.
        addOpening(whose, { to: before.requester.userId === null ? 'email' : 'user', userId: before.requester.userId ?? '', email: before.requester.email ?? '', subject: before.subject, markdown: back.markdown });
        onDeleted();
        if (open === conversationId) go({ conversation: null, about: null }, { replace: true });
        queryClient.removeQueries({ queryKey: held?.[0] ?? ['support-conversation', databaseId, conversationId] });
      } else {
        if (held) await editConversation(queryClient, databaseId, String(held[0][2]), (one) => ({ ...one, entries: one.entries.filter(({ id }) => id !== entryId) }));
        wanted.current = conversationId;
        takenBack(place, own?.position ?? 0);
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
