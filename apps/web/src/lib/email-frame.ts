/**
 * A message as a page for `<iframe sandbox srcdoc>` (EM-092, EM-441). The sandbox runs no script, sends no form and opens no
 * window; what is written here besides makes it load nothing it was not allowed to, and its links lead nowhere.
 */
export function frameDocument(html: string, { dark = false, remote = false, stranger = false }: { dark?: boolean; remote?: boolean; /** Not written by the team: every link says where it leads, and nothing else says so in its place (SU-059). */ stranger?: boolean } = {}): string {
  // Parsed as an inert document: nothing in it is loaded, and nothing runs.
  const page = new DOMParser().parseFromString(html, 'text/html');
  // The frame is as wide as chosen, so queries about width answer by themselves. The theme of a frame is that of the reader's system: it is written in.
  const themed = (text: string) => text.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, wanted: string) => ((wanted.toLowerCase() === 'dark') === dark ? '(min-width:0px)' : '(max-width:0px)'));
  for (const style of page.querySelectorAll('style')) style.textContent = themed(style.textContent ?? '');
  for (const element of page.querySelectorAll('[media]')) element.setAttribute('media', themed(element.getAttribute('media') ?? ''));
  // A `template` may become a shadow tree once the frame reads it, whose links nothing below reaches; `set` and `animate` rewrite those of a drawing afterwards.
  for (const element of page.querySelectorAll('template, set, animate')) element.remove();
  // A press asks for a new window, which the sandbox refuses: the frame never leaves the message.
  for (const link of page.querySelectorAll('a, area')) {
    link.setAttribute('target', '_blank');
    link.removeAttribute('ping');
  }
  if (stranger) {
    // A title over a link, its sender's own, would be read as where it leads.
    for (const element of page.querySelectorAll('[title]')) element.removeAttribute('title');
    for (const element of page.querySelectorAll('svg title')) element.remove();
    for (const link of page.querySelectorAll('a, area')) {
      const { url } = targetOf(link);
      if (url === null) link.removeAttribute('href');
      link.setAttribute('title', url === null ? 'Leads nowhere' : `Leads to ${url}`);
    }
  }
  // A `link` may open a connection to its host before any policy is asked.
  for (const element of page.querySelectorAll('meta[http-equiv], base, link')) element.remove();
  const scheme = page.createElement('style');
  scheme.textContent = `:root{color-scheme:only ${dark ? 'dark' : 'light'}}`;
  page.head.prepend(scheme);
  // Written before the page and not in it, so that nothing the message holds comes first.
  const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${remote ? ' https: http:' : ''}`;
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${page.documentElement.outerHTML}`;
}

export type FrameLink = { words: string; /** Null: nowhere that a browser would go. */ url: string | null; host: string; /** Its words name another place than it leads to. */ misleads: boolean };
const LEADS = ['http:', 'https:', 'mailto:', 'tel:'];
function targetOf(link: Element): { url: string | null; host: string } {
  try {
    const url = new URL((link.getAttribute('href') ?? link.getAttribute('xlink:href') ?? '').trim());
    if (LEADS.includes(url.protocol)) return { url: url.href, host: url.hostname };
  } catch {
    // Relative to nothing, or no address.
  }
  return { url: null, host: '' };
}
/** A name with a dot that stands alone or after `://`, and is not that of a file. */
const NAMED = /^(?:https?:\/\/)?(?:[^\s/@]*@)?((?:[\p{L}\d-]+\.)+\p{L}{2,})(?=[/:?#]|$)/iu;
const FILE = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|zip|png|jpe?g|gif|webp|txt|csv|html?|ics)$/i;
const hostOf = (name: string | undefined) => (name !== undefined && URL.canParse(`http://${name}`) ? new URL(`http://${name}`).hostname : undefined);
/** SU-059: where the links of a message lead, each once, in their order. */
export function linksOf(html: string): FrameLink[] {
  const found = new Map<string, FrameLink>();
  for (const link of new DOMParser().parseFromString(html, 'text/html').querySelectorAll('a, area')) {
    if (!link.hasAttribute('href') && !link.hasAttribute('xlink:href')) continue;
    const { url, host } = targetOf(link);
    const words = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
    // As a browser writes it, and without the characters that nobody sees.
    const named = hostOf(NAMED.exec(words.replace(/\p{Cf}/gu, ''))?.[1])?.replace(/^www\./, '');
    const misleads = host !== '' && named !== undefined && !FILE.test(named) && host !== named && !host.endsWith(`.${named}`);
    found.set(`${words} ${url}`, { words, url, host, misleads });
  }
  return [...found.values()];
}

/** Whether it shows anything from another host, so that the reader is asked only when there is a reason. */
export const loadsRemote = (html: string): boolean => {
  const page = new DOMParser().parseFromString(html, 'text/html');
  return [...page.querySelectorAll('[src], [srcset], [background], [poster]')].some((element) => ['src', 'srcset', 'background', 'poster'].some((name) => /https?:|^\/\//i.test(element.getAttribute(name) ?? ''))) || /url\(\s*['"]?(?:https?:)?\/\//i.test(html);
};
