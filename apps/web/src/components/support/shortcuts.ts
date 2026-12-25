import { useEffect, useRef } from 'react';

/** SU-089, and the words of the list of keys. */
export const SHORTCUTS = [
  { group: 'Move', keys: [['j', 'Next conversation'], ['k', 'Previous conversation'], ['/', 'Search'], ['Esc', 'Leave the field one is in']] },
  { group: 'Answer', keys: [['r', 'Write a reply'], ['n', 'Write a note'], [';', 'Find a saved reply']] },
  { group: 'In the text', keys: [['mod+Enter', 'Send, or add the note'], ['mod+Shift+Enter', 'Send and solve']] },
  { group: 'Decide', keys: [['a', 'Assign to me'], ['z', 'Snooze'], ['e', 'Solve']] },
  { group: 'Help', keys: [['?', 'This list']] },
] as const satisfies { group: string; keys: [string, string][] }[];

export const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

const FIELDS = 'input, textarea, select, [contenteditable="true"]';
/** None while a field has the focus, nor while a dialog or a menu is open: a letter is theirs. */
const taken = () => document.activeElement?.matches(FIELDS) === true || document.querySelector('[role="dialog"], [role="menu"]') !== null;

export function useShortcuts(keys: Record<string, (() => void) | undefined>): void {
  const now = useRef(keys);
  now.current = keys;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Shift is not asked about: on many keyboards `/`, `?` and `;` need it.
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.defaultPrevented || taken()) return;
      const act = now.current[event.key];
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
