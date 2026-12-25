import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { SearchIcon } from 'lucide-react';
import { fillSavedReply } from '@inlet/shared/support-core';
import { api, type SupportSavedReply } from '@/lib/api';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { languageName } from '@/lib/format';
import { cn } from '@/lib/utils';

/** SU-086: the text in the person's language, whatever its region, else in the default one of the database, else the first there is. */
export function textFor(texts: Record<string, string>, language: string | null, fallback: string): { language: string; text: string } {
  const codes = Object.keys(texts);
  const root = (code: string) => code.toLowerCase().split('-')[0];
  const near = (wanted: string) => codes.find((code) => code.toLowerCase() === wanted.toLowerCase()) ?? codes.find((code) => code.toLowerCase() === root(wanted)) ?? codes.find((code) => root(code) === root(wanted));
  const code = (language ? near(language) : undefined) ?? near(fallback) ?? codes[0]!;
  return { language: code, text: texts[code]! };
}

type Values = Parameters<typeof fillSavedReply>[1];

/** Found by name or shortcut, and read before it is put in the reply. */
export function SavedReplyPicker({ databaseId, defaultLanguage, language, values, onPick, onClose, onClosed }: { databaseId: string; defaultLanguage: string; language: string | null; values: Values; onPick: (reply: SupportSavedReply, text: string) => void; onClose: () => void; /** The focus is given to whoever asks for it here. */ onClosed: () => void }) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const replies = useQuery({ queryKey: ['support-saved-replies', databaseId], queryFn: () => api.listSupportSavedReplies(databaseId) });
  const wanted = query.trim().toLowerCase();
  // The shortcut that is typed whole comes first: it was made to be typed.
  const shown = (replies.data ?? [])
    .filter(({ name, shortcut }) => shortcut.startsWith(wanted) || name.toLowerCase().includes(wanted))
    .toSorted((a, b) => Number(b.shortcut === wanted) - Number(a.shortcut === wanted));
  const index = Math.min(active, Math.max(0, shown.length - 1));
  const read = (reply: SupportSavedReply) => {
    const found = textFor(reply.texts, language, defaultLanguage);
    return { language: found.language, text: fillSavedReply(found.text, values).text };
  };
  const pick = (reply: SupportSavedReply | undefined) => reply && onPick(reply, read(reply).text);
  useEffect(() => document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' }), [index]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="top-[12dvh] flex max-w-xl translate-y-0 flex-col gap-0 overflow-hidden p-0" onCloseAutoFocus={(event) => (event.preventDefault(), onClosed())}>
        <DialogTitle className="sr-only">Find a saved reply</DialogTitle>
        <DialogDescription className="sr-only">Type part of a name or a shortcut, then choose with the arrow keys and Enter.</DialogDescription>
        <div className="flex items-center gap-3 border-b pl-4 pr-12">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={shown.length > 0 ? `${id}-${index}` : undefined}
            aria-label="Name or shortcut"
            placeholder="Name or shortcut"
            className="h-13 w-full bg-transparent text-[15px] outline-hidden placeholder:text-muted-foreground focus-visible:outline-hidden"
            value={query}
            onChange={(event) => (setQuery(event.target.value), setActive(0))}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') setActive(Math.min(index + 1, shown.length - 1));
              else if (event.key === 'ArrowUp') setActive(Math.max(index - 1, 0));
              else if (event.key === 'Enter' && !event.nativeEvent.isComposing) pick(shown[index]);
              else return;
              event.preventDefault();
            }}
          />
        </div>
        <ul id={`${id}-list`} role="listbox" aria-label="Saved replies" className="max-h-[55dvh] overflow-y-auto p-2">
          {shown.map((reply, position) => {
            const found = read(reply);
            return (
              <li
                key={reply.id}
                id={`${id}-${position}`}
                role="option"
                aria-selected={position === index}
                className={cn('cursor-pointer space-y-0.5 rounded-md px-3 py-2 text-sm', position === index && 'bg-accent')}
                onMouseMove={() => position !== index && setActive(position)}
                onClick={() => pick(reply)}
              >
                <p className="flex items-baseline gap-3">
                  <span className="min-w-0 truncate font-medium">{reply.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">{reply.shortcut}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">{languageName(found.language) ?? found.language}</span>
                </p>
                <p dir="auto" className={cn('whitespace-pre-wrap break-words text-[13px] text-muted-foreground', position === index ? 'line-clamp-6' : 'line-clamp-1')}>
                  {found.text}
                </p>
              </li>
            );
          })}
        </ul>
        {shown.length === 0 ? (
          <p role="status" className="px-5 pb-5 pt-1 text-sm text-muted-foreground">
            {replies.error ? (
              'The saved replies could not be read. Close this and try again.'
            ) : replies.isLoading ? (
              'Reading the saved replies.'
            ) : wanted ? (
              `No saved reply has “${query.trim()}” in its name or shortcut.`
            ) : (
              <>
                There are no saved replies yet.{' '}
                <Link to="?tab=settings&panel=replies&open=new-reply" className="font-medium text-foreground underline underline-offset-4">
                  Write the first one
                </Link>
              </>
            )}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
