import type { EmbeddingMode } from '@inlet/shared';
import type { Content, NewsletterAsks, NewsletterPages, NewsletterWords, SendingState, ShareChannel } from '@inlet/shared/email';
import { request } from '@/lib/api';
import { sameText } from '@/lib/email-blocks';
import type { Sending, SendingChange, SendingListed } from '@/lib/email-sendings';

/** Newsletters, their issues, their pages and the calendar (Email Content and Newsletters 4), as the API answers them. */

export type Newsletter = {
  id: string;
  listId: string;
  name: string;
  slug: string;
  address: string;
  formerSlugs: string[];
  description: string;
  senderId: string | null;
  brandId: string | null;
  timezone: string;
  defaultLanguage: string;
  languages: string[];
  words: Record<string, NewsletterWords>;
  pages: NewsletterPages;
  asks: NewsletterAsks;
  embedding: EmbeddingMode;
  embedOrigins: string[];
  frequencyCap: boolean;
  quietHours: boolean;
  doubleOptIn: boolean;
  readers: { subscribed: number; pending: number; unsubscribed: number };
  issues: number;
  revision: number;
};
export type NewsletterChange = Partial<Pick<Newsletter, 'name' | 'slug' | 'description' | 'senderId' | 'brandId' | 'timezone' | 'defaultLanguage' | 'languages' | 'words' | 'pages' | 'asks' | 'embedding' | 'embedOrigins' | 'frequencyCap' | 'quietHours'>>;
/** What stands in the way of a deletion, and what goes with it. */
export type NewsletterImpact = { name: string; readers: Newsletter['readers']; issues: number; reports: number; usedBy: number };

export type View = 'subscribe' | 'embed' | 'reader' | 'message';
export type PagesAsk = Omit<NewsletterChange, 'slug' | 'embedding' | 'embedOrigins' | 'frequencyCap' | 'quietHours'> & { what: View; language: string; issueId?: string; correction?: { title: string; content: Content } };
export type PagesShown = { language: string; html: string | null; sample: boolean; issue: { id: string; name: string } | null; message: { subject: string; preheader: string; from: { name: string; address: string; replyTo: string | null } } | null };

export type PageCounts = { views: number; presses: number; buttonPresses: number; shares: number; signUps: number; confirmed: number };
export type NewsletterReport = {
  days: number;
  range: { from: string; to: string; timezone: string };
  readers: { now: number; gained: number; lost: number; days: { day: string; gained: number; lost: number }[]; languages: { language: string | null; readers: number }[] };
  pages: {
    total: PageCounts;
    placements: (PageCounts & { placement: string })[];
    shares: { channel: ShareChannel; shares: number }[];
    referrers: { referrer: string; views: number; signUps: number }[];
  };
  issues: { id: string; name: string | null; pages: PageCounts; mail: { recipients: number; delivered: number; clicks: number | null; unsubscribed: number } | null }[];
};

export type CalendarEntry = {
  day: string;
  at: string;
  what: 'starts' | 'wave';
  id: string;
  kind: 'issue' | 'campaign';
  name: string;
  state: SendingState;
  stream: 'marketing' | 'service' | 'transactional' | null;
  listId: string | null;
  list: string | null;
  newsletter: string | null;
  recipients: number | null;
  sameList: string[];
};
/** The text of a public page, corrections included, and the revision that a correction needs. */
export type WebPage = { title: string; content: Content; correctedAt: string | null; revision: number };

const at = (databaseId: string, path: string) => `/v1/email-databases/${databaseId}${path}`;
const send = <T>(id: string, method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal) => request<T>(at(id, path), { method, ...(body === undefined ? {} : { body }), ...(signal ? { signal } : {}) });
const query = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();
  return search ? `?${search}` : '';
};

export const newslettersApi = {
  all: (id: string) => request<{ newsletters: Newsletter[] }>(at(id, '/newsletters')).then(({ newsletters }) => newsletters),
  one: (id: string, newsletterId: string) => request<Newsletter>(at(id, `/newsletters/${newsletterId}`)),
  create: (id: string, body: NewsletterChange & { name: string }) => send<Newsletter>(id, 'POST', '/newsletters', body),
  save: (id: string, newsletterId: string, body: NewsletterChange & { revision: number }) => send<Newsletter>(id, 'PATCH', `/newsletters/${newsletterId}`, body),
  freeSlug: (id: string, name: string) => request<{ slug: string }>(at(id, `/newsletters/free-slug${query({ name })}`)).then(({ slug }) => slug),
  impact: (id: string, newsletterId: string) => request<NewsletterImpact>(at(id, `/newsletters/${newsletterId}/deletion-impact`)),
  remove: (id: string, newsletterId: string, name: string) => send<{ deleted: true }>(id, 'DELETE', `/newsletters/${newsletterId}${query({ confirm: name })}`),
  preview: (id: string, newsletterId: string, ask: PagesAsk, signal?: AbortSignal) => send<PagesShown>(id, 'POST', `/newsletters/${newsletterId}/preview`, ask, signal),
  report: (id: string, newsletterId: string, days: string) => request<NewsletterReport>(at(id, `/newsletters/${newsletterId}/report${query({ days })}`)),
  issues: (id: string, newsletterId: string, ask: { state?: string; search?: string; archived?: string; cursor?: string | undefined; limit: number }) =>
    request<{ issues: SendingListed[]; nextCursor: string | null }>(at(id, `/newsletters/${newsletterId}/issues${query({ ...ask, limit: String(ask.limit) })}`)),
  write: (id: string, newsletterId: string, body: SendingChange & { name: string; templateId?: string }) => send<Sending>(id, 'POST', `/newsletters/${newsletterId}/issues`, body),
  publishOnWeb: (id: string, issueId: string, revision: number) => send<Sending>(id, 'POST', `/issues/${issueId}/publish-web`, { revision }),
  webPage: (id: string, issueId: string) => request<WebPage>(at(id, `/issues/${issueId}/web-page`)),
  correct: (id: string, issueId: string, body: { revision: number; title: string; content: Content }) => send<Sending>(id, 'PATCH', `/issues/${issueId}/web-page`, body),
  calendar: (id: string, from: string, to: string) => request<{ range: { from: string; to: string; timezone: string }; truncated: boolean; entries: CalendarEntry[] }>(at(id, `/calendar${query({ from, to })}`)),
};

/**
 * The two ways to put the form in a page of the team's (EM-461, docs/EMAIL.md). A name holds what its author typed, and what is copied is pasted
 * into a page: nothing of it may close an attribute.
 */
export function embedSnippets({ slug, address, name, asks }: Pick<Newsletter, 'slug' | 'address' | 'name' | 'asks'>, language: string, words: { title: string; email: string; firstName: string; button: string }) {
  const text = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const from = `?language=${encodeURIComponent(language)}`;
  return {
    frame: `<iframe id="inlet-${slug}" src="${address}/embed${from}"
        title="${text(words.title || name)}" width="100%" height="480" style="border:0" loading="lazy"></iframe>
<script>
  window.addEventListener('message', function (event) {
    var frame = document.getElementById('inlet-${slug}');
    if (!frame || event.source !== frame.contentWindow) return;
    var data = event.data;
    if (!data || data.source !== 'inlet' || data.type !== 'height') return;
    frame.style.height = data.height + 'px';
  });
</script>`,
    form: `<form method="post" action="${address}/subscribe${from}">
  <label>${text(words.email)} <input type="email" name="email" required></label>${asks.firstName ? `\n  <label>${text(words.firstName)} <input name="first_name"></label>` : ''}
  <button>${text(words.button)}</button>
</form>`,
  };
}

// --- Two people who change the settings of one (EM-405) ----------------------------------------------------

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * What is on screen, over what a colleague saved since `base` was read: each keeps what they alone changed. `both`: the paths that the two
 * changed, each in their own way, where mine stays and is to be told.
 */
export function mergeSettings<T>(mine: T, base: T, theirs: T, both: string[], path = ''): T {
  if (sameText(mine, base) || sameText(mine, theirs)) return theirs;
  if (sameText(theirs, base)) return mine;
  if (!isPlain(mine) || !isPlain(theirs)) {
    // A whole group that one took away is told by its name.
    both.push(path);
    return mine;
  }
  const from: Record<string, unknown> = isPlain(base) ? base : {};
  const entries = [...new Set([...Object.keys(theirs), ...Object.keys(mine)])].map((key) => [key, mergeSettings(mine[key], from[key], theirs[key], both, path ? `${path}.${key}` : key)] as const);
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined)) as T;
}
