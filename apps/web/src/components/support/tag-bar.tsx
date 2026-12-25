import { useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon, XIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { api } from '@/lib/api';
import { inboxApi, type SupportConversationRow } from '@/lib/support-inbox';
import { errorText, focusNext, useAct } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { TagDot, useRefreshInbox } from './parts';

/** The names there are, for a field that takes one. */
export function TagNames({ id, databaseId }: { id: string; databaseId: string }) {
  const tags = useQuery({ queryKey: ['support-tags', databaseId], queryFn: () => api.listSupportTags(databaseId) });
  return (
    <datalist id={id}>
      {(tags.data ?? []).map((tag) => (
        <option key={tag.id} value={tag.name} />
      ))}
    </datalist>
  );
}

const SHOWN = 3;

/** SU-087: the tags of a conversation. A new name makes a new tag, as it is used. */
export function TagBar({ databaseId, conversationId, tags, editable }: { databaseId: string; conversationId: string; tags: SupportConversationRow['tags']; editable: boolean }) {
  const refresh = useRefreshInbox(databaseId);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [all, setAll] = useState(false);
  const names = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const change = useAct({
    mutationFn: (patch: { add?: string[]; remove?: string[] }) => inboxApi.change(databaseId, conversationId, { tags: patch }),
    onSuccess: refresh,
    onError: (error) => toast.error(errorText(error)),
  });
  const close = () => {
    setAdding(false);
    setName('');
    focusNext(opener);
  };
  if (tags.length === 0 && !editable) return null;
  const shown = all ? tags : tags.slice(0, SHOWN);
  return (
    <ul aria-label="Tags" className={cn('flex flex-wrap items-center gap-1.5', tags.length > 0 && 'order-last basis-full')}>
      {shown.map((tag) => (
        <li key={tag.id} className="max-w-full">
          <Badge className="max-w-full">
            <TagDot color={tag.color} />
            <span className="truncate" dir="auto">
              {tag.name}
            </span>
            {editable ? (
              <button type="button" className="-mr-1 grid size-4 shrink-0 place-items-center rounded-full hover:bg-accent-foreground/15" aria-label={`Remove the tag ${tag.name}`} onClick={() => (change.mutate({ remove: [tag.name] }), focusNext(opener))}>
                <XIcon className="size-3" />
              </button>
            ) : null}
          </Badge>
        </li>
      ))}
      {tags.length > SHOWN ? (
        <li>
          <button type="button" aria-expanded={all} className="rounded-full px-1.5 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `${tags.length - SHOWN} more`}
          </button>
        </li>
      ) : null}
      {editable ? (
        <li>
          {adding ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const typed = name.trim();
                if (typed === '') return close();
                change.mutate({ add: [typed] });
                setName('');
                field.current?.focus();
              }}
            >
              <input
                ref={field}
                autoFocus
                list={names}
                value={name}
                maxLength={SUPPORT_LIMITS.tagNameMax}
                aria-label="Tag to add"
                placeholder="Name, then Enter"
                autoComplete="off"
                className="h-6 w-36 rounded-full border border-input bg-card px-2.5 text-xs focus-visible:outline-offset-0"
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => event.key === 'Escape' && (event.stopPropagation(), close())}
                onBlur={() => name.trim() === '' && setAdding(false)}
              />
              <TagNames id={names} databaseId={databaseId} />
            </form>
          ) : (
            <button ref={opener} type="button" aria-label="Add a tag" className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-input px-2 text-xs text-muted-foreground hover:border-muted-foreground hover:text-foreground" onClick={() => setAdding(true)}>
              <PlusIcon className="size-3" />
              <span className={tags.length === 0 ? 'hidden @min-[44rem]/inbox:inline' : ''}>Tag</span>
            </button>
          )}
        </li>
      ) : null}
    </ul>
  );
}
