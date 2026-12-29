/**
 * A message as a page for `<iframe sandbox srcdoc>` (EM-092, EM-441). The sandbox runs no script, sends no form and opens no
 * window; what is written here besides makes it load nothing it was not allowed to, and its links lead nowhere.
 *
 * The frame parses again what is written here, and markup may become something else each time it is written and parsed. So it is cleaned, written and parsed until
 * the text stays the same: what the frame makes of it is then what was looked at here. `MessageFrame` has the last word: a frame that leaves all the same is taken away.
 *
 * A stranger chooses how long all this takes. No expression here has two open repeats side by side, and what is read is cut before it is looked through.
 */
type Asked = { dark?: boolean; remote?: boolean; /** Not written by the team: every link says where it leads, and nothing else says so in its place (SU-059). */ stranger?: boolean };

// --- Taken out ---------------------------------------------------------------------------------------------

/**
 * `math`: some engines follow a link on any of its parts, and its markup changes most when it is parsed again. A `template` may become a shadow tree, which nothing here looks into.
 * `set` and `animate` rewrite a link after it was looked at. A `link` may open a connection to its host before any policy is asked.
 */
const NEVER = 'math, template, set, animate, animateMotion, animateTransform, script, iframe, frame, frameset, object, embed, applet, portal, meta[http-equiv], base, link';
/** Those that load a thing by themselves, and more than the policy forbids: Firefox asks for a `srcset` before it has read the policy. */
const LOADS = ['src', 'srcset', 'imagesrcset', 'poster', 'background', 'data', 'lowsrc', 'dynsrc', 'longdesc'];
const XLINK = 'http://www.w3.org/1999/xlink';
const isHere = (value: string) => /^\s*(?:data:|#|$)/i.test(value);
/** What an attribute of this element asks another host for. */
const outsideOf = (element: Element): Attr[] =>
  [...element.attributes].filter(({ localName, value }) => (LOADS.includes(localName.toLowerCase()) || (localName === 'href' && !element.matches('a, area'))) && (/srcset/i.test(localName) ? !/^\s*data:[^\s]*(?:\s+[\d.]+[wx])?\s*$/i.test(value) : !isHere(value)));

/** The same children under another name. Only the prototypes are asked: a form answers with its fields to any name they have. */
function rename(element: Element, name: string): void {
  const other = document.createElement(name);
  for (const { name: key, value } of [...(Reflect.get(Element.prototype, 'attributes', element) as NamedNodeMap)]) if (/^(?:class|style|dir|lang|align)$/i.test(key)) other.setAttribute(key, value);
  other.append(...(Reflect.get(Node.prototype, 'childNodes', element) as NodeListOf<ChildNode>));
  Element.prototype.replaceWith.call(element, other);
}

/** Answers whether an attribute names something on another host. */
function clean(root: Element, { dark = false, remote = false, stranger = false }: Asked): boolean {
  // First: past this line no element is one whose names shadow its methods. The document is another, and is asked nothing.
  for (const form of root.querySelectorAll('form')) rename(form, 'div');
  for (const element of root.querySelectorAll(NEVER)) element.remove();
  // Whatever it is closed with is part of its text.
  for (const element of root.querySelectorAll('plaintext, xmp, listing')) rename(element, 'pre');
  // The first line break is lost each time it is parsed.
  for (const element of root.querySelectorAll('pre, textarea')) if (element.firstChild?.nodeType === Node.TEXT_NODE) element.firstChild.nodeValue = (element.firstChild.nodeValue ?? '').replace(/^[\r\n]+/, '');
  // The frame is as wide as chosen, so queries about width answer by themselves. The theme of a frame is that of the reader's system: it is written in.
  const themed = (text: string) => text.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, wanted: string) => ((wanted.toLowerCase() === 'dark') === dark ? '(min-width:0px)' : '(max-width:0px)'));
  for (const style of root.querySelectorAll('style')) style.textContent = themed(style.textContent ?? '');
  for (const element of root.querySelectorAll('[media]')) element.setAttribute('media', themed(element.getAttribute('media') ?? ''));
  let outside = false;
  for (const element of root.querySelectorAll('*'))
    for (const attribute of outsideOf(element)) {
      outside = true;
      if (!remote) element.removeAttributeNode(attribute);
    }
  if (stranger) {
    // A title over a link, its sender's own, would be read as where it leads.
    for (const element of root.querySelectorAll('[title]')) element.removeAttribute('title');
    for (const element of root.querySelectorAll('svg title')) element.remove();
  }
  // A press asks for a new window, which the sandbox refuses: the frame never leaves the message.
  for (const link of root.querySelectorAll('a, area')) {
    link.setAttribute('target', '_blank');
    link.removeAttribute('ping');
    if (!stranger) continue;
    const { url } = targetOf(link);
    if (url === null && isLink(link)) {
      link.removeAttribute('href');
      link.removeAttributeNS(XLINK, 'href');
      link.setAttribute(NOWHERE, '');
    }
    if (isLink(link)) link.setAttribute('title', url === null ? 'Leads nowhere' : `Leads to ${url}`);
  }
  return outside;
}

const stylesOf = (root: Element): string[] => [...[...root.querySelectorAll('style')].map((style) => style.textContent ?? ''), ...[root, ...root.querySelectorAll('[style]')].map((element) => element.getAttribute('style') ?? '')];
/** Whether a style asks for a picture elsewhere, as far as a button to load it needs to know: the policy is what stops it. */
function asksOutside(style: string): boolean {
  const plain = style.replace(/\\([0-9a-f]{1,6})/gi, (_, code: string) => (parseInt(code, 16) < 0x80 ? String.fromCharCode(parseInt(code, 16)) : ' ')).replace(/[\s"'\\]/g, '').toLowerCase();
  return ['url(http', 'url(//'].some((one) => plain.includes(one)) || (plain.includes('image-set(') && ['http:', 'https:', '(//', ',//'].some((one) => plain.includes(one)));
}

// --- Until it stays the same -------------------------------------------------------------------------------

/** Two or three do for what people send. */
const ROUNDS = 8;
/** Boxes within boxes take a parser the square of their number: this many take half a second at worst, and no newsletter has them. */
const TAGS_MAX = 10_000;
type Settled = { text: string; root: Element; /** It names something on another host, which was taken out unless it was asked for. */ outside: boolean };
/** The last one: a dialog asks for the links and the pictures of the message it shows. */
let last: { asked: string; settled: Settled | null } | null = null;

/** Null: it is not to be shown. `root` is what the frame has, to be looked at and not changed. */
function settle(html: string, asked: Asked): Settled | null {
  const key = JSON.stringify([html, asked.dark ?? false, asked.remote ?? false, asked.stranger ?? false]);
  if (last?.asked !== key) {
    let settled: Settled | null = null;
    try {
      settled = settleNow(html, asked);
    } catch {
      // Whatever a stranger found to stop it with stops this message, and not the page around it.
    }
    last = { asked: key, settled };
  }
  return last.settled;
}
function settleNow(html: string, asked: Asked): Settled | null {
  // Written before the page and not in it, so that nothing the message holds comes first.
  const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${asked.remote ? ' https: http:' : ''}`;
  const before = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><style>:root{color-scheme:only ${asked.dark ? 'dark' : 'light'}}</style>`;
  if ((html.match(/<[a-z]/gi)?.length ?? 0) > TAGS_MAX) return null;
  let body = html;
  let outside = false;
  for (let round = 0; round < ROUNDS; round += 1) {
    // Parsed as an inert document: nothing in it is loaded, and nothing runs.
    const root = Document.prototype.querySelector.call(new DOMParser().parseFromString(before + body, 'text/html'), 'html')!;
    // Its first two are those above, where the parser has put them.
    const head = root.querySelector(':scope > head')!;
    for (let ours = 0; ours < 2; ours += 1) head.firstElementChild!.remove();
    outside = clean(root, asked) || outside;
    const next = root.outerHTML;
    if (next === body) return { text: before + body, root, outside: outside || stylesOf(root).some(asksOutside) };
    body = next;
  }
  return null;
}

/** Null: it cannot be shown as it was sent. */
export const frameDocument = (html: string, asked: Asked = {}): string | null => settle(html, asked)?.text ?? null;

// --- What it holds -----------------------------------------------------------------------------------------

export type FrameLink = { words: string; /** Null: nowhere that a browser would go. */ url: string | null; host: string; /** Its words name another place than it leads to. */ misleads: boolean };
const LEADS = ['http:', 'https:', 'mailto:', 'tel:'];
/** On a link whose address was taken out. */
const NOWHERE = 'data-leads-nowhere';
const hrefOf = (link: Element) => link.getAttribute('href') ?? link.getAttributeNS(XLINK, 'href') ?? link.getAttribute('xlink:href');
const isLink = (link: Element) => hrefOf(link) !== null || link.hasAttribute(NOWHERE);
function targetOf(link: Element): { url: string | null; host: string } {
  try {
    const url = new URL((hrefOf(link) ?? '').trim());
    if (LEADS.includes(url.protocol)) return { url: url.href, host: url.hostname };
  } catch {
    // Relative to nothing, or no address.
  }
  return { url: null, host: '' };
}

/** A name with a dot, wherever it stands, after what may come before it in an address. */
const NAMED = /(?<![\p{L}\d.@-])(https?:\/\/|www\.)?(?:[^\s/@]{1,64}@)?((?:[\p{L}\d](?:[\p{L}\d-]*[\p{L}\d])?\.)+\p{L}{2,})(?![\p{L}\d-])/giu;
const FILE = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|pages|numbers|zip|rar|png|jpe?g|gif|webp|svg|heic|txt|csv|md|html?|css|js|ts|json|xml|ya?ml|py|php|ics|vcf|eml|mp[34]|mov|exe|dmg|pkg|apk|ipa)$/i;
const hostOf = (name: string) => (URL.canParse(`http://${name}`) ? new URL(`http://${name}`).hostname.replace(/^www\./, '') : null);
const isWithin = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
/** The places that these words name. Not the name of a file, nor two sentences without a space between them. */
const namedIn = (words: string): string[] =>
  [...words.matchAll(NAMED)].flatMap(([, sure, name]) => (!sure && (FILE.test(name!) || /\.\p{Lu}\p{Ll}/u.test(name!)) ? [] : (hostOf(name!) ?? [])));

/** Of the words of a link, what is shown and looked through. */
const WORDS_MAX = 300;
/** SU-059: where the links of a message lead, each once, in their order. `sender`: their address, whose own domain may name one of its hosts and lead to another. */
export function linksOf(html: string, sender: string | null = null): FrameLink[] {
  const root = settle(html, { stranger: true })?.root;
  const own = sender === null ? null : hostOf(sender.slice(sender.lastIndexOf('@') + 1));
  const found = new Map<string, FrameLink>();
  for (const link of root?.querySelectorAll('a, area') ?? []) {
    if (!isLink(link)) continue;
    const { url, host } = targetOf(link);
    const said = [link, ...link.querySelectorAll('img[alt]')].map((one) => one.getAttribute('alt') ?? '');
    const all = [link.textContent ?? '', ...said].join(' ').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
    const words = all.length > WORDS_MAX ? `${all.slice(0, WORDS_MAX)}…` : all;
    const misleads = host !== '' && namedIn(words).some((named) => !isWithin(host, named) && !(own !== null && isWithin(named, own) && isWithin(host, own)));
    found.set(`${words} ${url}`, { words, url, host, misleads });
  }
  return [...found.values()];
}

/** Whether it shows anything from another host, so that the reader is asked only when there is a reason. */
export const loadsRemote = (html: string): boolean => settle(html, { stranger: true })?.outside ?? false;
