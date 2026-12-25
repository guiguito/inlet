import { useSyncExternalStore } from 'react';

/** What outlives the components that show it, by key: a reply that is being sent, images on their way up. */
export function keyed<T>(none: T) {
  const all = new Map<string, T>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const get = (key: string): T => all.get(key) ?? none;
  return {
    get,
    set: (key: string, value: T): void => {
      all.set(key, value);
      for (const listener of listeners) listener();
    },
    use: (key: string): T => useSyncExternalStore(subscribe, () => get(key)),
  };
}

/** Kept across a reload of this tab. Refused storage loses only that. */
export function keep(key: string, value: unknown): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Full or refused.
  }
}
export function kept<T>(key: string): T | null {
  try {
    const stored = sessionStorage.getItem(key);
    return stored ? (JSON.parse(stored) as T) : null;
  } catch {
    return null;
  }
}
export function keptKeys(prefix: string): string[] {
  try {
    return Object.keys(sessionStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}
