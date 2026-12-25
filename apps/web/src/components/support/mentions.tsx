import { useId, useState, type KeyboardEvent } from 'react';
import type { Member } from '@/lib/api';
import { cn } from '@/lib/utils';

const SHOWN = 6;

/**
 * Whom a note names: `@` and the name as it is shown. The longest first, so that `@Ana Ruiz` does not also name Ana. Of
 * several with one name, those `chosen` from the list; where only the text is known, all of them.
 */
export function mentioned(markdown: string, members: Member[], chosen: string[] = []): Member[] {
  let rest = markdown;
  return [...new Set(members.map(({ displayName }) => displayName))]
    .toSorted((a, b) => b.length - a.length)
    .flatMap((name) => {
      if (!rest.includes(`@${name}`)) return [];
      rest = rest.replaceAll(`@${name}`, ' ');
      const all = members.filter(({ displayName }) => displayName === name);
      const some = all.filter(({ userId }) => chosen.includes(userId));
      return some.length > 0 ? some : all;
    });
}

/**
 * Naming a colleague in a note (SU-085): `@` and the first letters give a list over the text, and the keys stay in the
 * text. `before` is the text up to the caret, or null where nobody is named. `onName` takes whom, and where the name goes.
 */
export function useNaming({ members, userId, before, onName }: { members: Member[]; userId: string; before: string | null; onName: (member: Member, from: number) => void }) {
  const id = useId();
  const [choice, setChoice] = useState(0);
  const [closed, setClosed] = useState(false);
  const typed = before === null || closed ? undefined : /(?:^|\s)@([\p{L}\p{N}._-]{0,40})$/u.exec(before)?.[1];
  const people = typed === undefined ? [] : members.filter((member) => member.userId !== userId && member.displayName.toLowerCase().includes(typed.toLowerCase())).slice(0, SHOWN);
  const chosen = Math.min(choice, Math.max(0, people.length - 1));
  const name = (member: Member) => {
    setClosed(true);
    onName(member, before!.length - typed!.length);
  };
  return {
    /** Whether the key was the list's. */
    onKey: (event: KeyboardEvent): boolean => {
      if (people.length === 0 || event.metaKey || event.ctrlKey || !['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) return false;
      event.preventDefault();
      if (event.key === 'Escape') setClosed(true);
      else if (event.key === 'ArrowDown') setChoice((chosen + 1) % people.length);
      else if (event.key === 'ArrowUp') setChoice((chosen + people.length - 1) % people.length);
      else name(people[chosen]!);
      return true;
    },
    onType: () => {
      setClosed(false);
      setChoice(0);
    },
    field: people.length > 0 ? { 'aria-controls': id, 'aria-activedescendant': `${id}-${chosen}` } : {},
    list:
      people.length > 0 ? (
        <ul id={id} role="listbox" aria-label="Colleagues" className="absolute bottom-full left-0 z-20 mb-1 w-64 max-w-full rounded-lg border bg-popover p-1 shadow-md">
          {people.map((member, index) => (
            <li
              key={member.userId}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === chosen}
              className={cn('cursor-pointer truncate rounded-sm px-2 py-1.5 text-sm', index === chosen && 'bg-accent')}
              // Before the text loses the focus.
              onMouseDown={(event) => (event.preventDefault(), name(member))}
            >
              {member.displayName}
              {members.some((other) => other !== member && other.displayName === member.displayName) ? <span className="text-muted-foreground"> {member.email}</span> : null}
            </li>
          ))}
        </ul>
      ) : null,
  };
}
