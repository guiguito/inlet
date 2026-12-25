import type { QueryClient } from '@tanstack/react-query';
import { keep, kept } from '@/components/support/keyed-store';
import type { CurrentUser } from './api';

/** Whose pages this tab has shown, for a sign-in: kept across a reload, as the address it leads back to is. */
const KEY = 'inlet-member';
/** Since the page was loaded: what is held in memory is theirs. */
let member: string | null = null;

/**
 * Whoever answers as signed in, by whatever way. The same member as before finds the page as it was. Another one
 * must see nothing of theirs, which the query cache and the address still hold: the page is loaded anew, at the
 * projects. False then, and nothing more is to be drawn.
 */
export function isSameMember(user: CurrentUser): boolean {
  const another = member !== null && member !== user.id;
  member = user.id;
  keep(KEY, user.id);
  if (another) window.location.replace('/');
  return !another;
}

/** From a sign-in or an invitation. False as above. */
export function signedIn(queryClient: QueryClient, user: CurrentUser): boolean {
  member ??= kept<string>(KEY);
  if (!isSameMember(user)) return false;
  queryClient.setQueryData(['session'], user);
  return true;
}

/** After signing out: what this member wrote goes from this tab. What another one has not sent stays, for them. */
export function forgetMember(userId: string): void {
  for (const key of Object.keys(sessionStorage)) if (key === KEY || key.split(':')[1] === userId) keep(key, null);
}

/** Where to go once signed in: a path of Inlet. The browser reads `//host` and `/\host` as another origin. */
export const returnPath = (from: unknown): string => (typeof from === 'string' && /^\/(?!\/)[^\\]*$/.test(from) ? from : '/');
