/**
 * A message as a page for `<iframe sandbox srcdoc>` (EM-092, EM-441). The sandbox runs no script, sends no form and opens no
 * window; what is written here besides makes it load nothing it was not allowed to, and its links lead nowhere.
 */
export function frameDocument(html: string, { dark = false, remote = false }: { dark?: boolean; remote?: boolean } = {}): string {
  // Parsed as an inert document: nothing in it is loaded, and nothing runs.
  const page = new DOMParser().parseFromString(html, 'text/html');
  // The frame is as wide as chosen, so queries about width answer by themselves. The theme of a frame is that of the reader's system: it is written in.
  const themed = (text: string) => text.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, wanted: string) => ((wanted.toLowerCase() === 'dark') === dark ? '(min-width:0px)' : '(max-width:0px)'));
  for (const style of page.querySelectorAll('style')) style.textContent = themed(style.textContent ?? '');
  for (const element of page.querySelectorAll('[media]')) element.setAttribute('media', themed(element.getAttribute('media') ?? ''));
  // A press asks for a new window, which the sandbox refuses: the frame never leaves the message.
  for (const link of page.querySelectorAll('a, area')) {
    link.setAttribute('target', '_blank');
    link.removeAttribute('ping');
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

/** Whether it shows anything from another host, so that the reader is asked only when there is a reason. */
export const loadsRemote = (html: string): boolean => {
  const page = new DOMParser().parseFromString(html, 'text/html');
  return [...page.querySelectorAll('[src], [srcset], [background], [poster]')].some((element) => ['src', 'srcset', 'background', 'poster'].some((name) => /https?:|^\/\//i.test(element.getAttribute(name) ?? ''))) || /url\(\s*['"]?(?:https?:)?\/\//i.test(html);
};
