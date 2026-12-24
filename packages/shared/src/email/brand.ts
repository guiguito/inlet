import { z } from 'zod';
import { sanitizeText } from '../text.js';
import { contrastRatio, CORNER_RADII, hexColorSchema, readableForeground, TYPEFACES, type CornerRadius, type Typeface } from '../branding.js';
import { emailAddressSchema, languageSchema } from './contact.js';
import { safeAddress } from './links.js';

/** The look of messages and pages (EM-425), and who they come from (EM-245). */

const line = (max: number) => z.string().overwrite((value) => sanitizeText(value).replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()).min(1).max(max);
const publicUrl = z.string().max(2_000).refine((value) => safeAddress(value, ['https:', 'http:']) !== null, 'Give a whole address, such as https://example.com.');

const colorsSchema = z.object({ accent: hexColorSchema, background: hexColorSchema, surface: hexColorSchema, text: hexColorSchema });
export type BrandColors = z.infer<typeof colorsSchema>;

/** Where a brand's links can lead, with the name a reader sees. `website` is translated. */
export const BRAND_LINKS = {
  website: null, x: 'X', linkedin: 'LinkedIn', bluesky: 'Bluesky', mastodon: 'Mastodon', threads: 'Threads', instagram: 'Instagram',
  facebook: 'Facebook', youtube: 'YouTube', tiktok: 'TikTok', github: 'GitHub', discord: 'Discord',
} as const;
export type BrandLinkKind = keyof typeof BRAND_LINKS;

export const brandSchema = z.object({
  name: line(120),
  logo: z.object({ url: publicUrl, alt: z.string().trim().max(200) }).nullable(),
  /** For public pages: messages have no place for it. */
  icon: publicUrl.nullable(),
  light: colorsSchema,
  dark: colorsSchema,
  typeface: z.enum(TYPEFACES),
  headerAlign: z.enum(['start', 'center']),
  cornerRadius: z.enum(CORNER_RADII),
  links: z.array(z.object({ kind: z.enum(Object.keys(BRAND_LINKS) as [BrandLinkKind, ...BrandLinkKind[]]), url: publicUrl })).max(12),
  /** Per language, matched as editions are. */
  footerText: z.record(languageSchema, z.string().overwrite((value) => sanitizeText(value).replace(/\r\n?/g, '\n').trim()).max(1_000)),
  sentWithInlet: z.boolean(),
});
export type Brand = z.infer<typeof brandSchema>;

/** What a brand looks like until somebody chooses. */
export const DEFAULT_BRAND: Omit<Brand, 'name'> = {
  logo: null,
  icon: null,
  light: { accent: '#18181B', background: '#F4F4F5', surface: '#FFFFFF', text: '#18181B' },
  dark: { accent: '#FAFAFA', background: '#09090B', surface: '#18181B', text: '#FAFAFA' },
  typeface: 'sans',
  headerAlign: 'start',
  cornerRadius: 'soft',
  links: [],
  footerText: {},
  sentWithInlet: false,
};

export const senderSchema = z.object({
  /** The From name. Encoding it for a header is the adapter's part. */
  name: line(200),
  address: emailAddressSchema,
  replyTo: emailAddressSchema.nullable(),
  postalAddress: z.string().overwrite((value) => sanitizeText(value).replace(/\r\n?/g, '\n').trim()).max(500).nullable(),
});
export type Sender = z.infer<typeof senderSchema>;

// --- Colours ------------------------------------------------------------------------------

/** WCAG 2.2 AA for text (EM-404, Email PRD section 11). */
const LEGIBLE = 4.5;

/** The colour asked for where it can be read on `on`, else black or white, whichever can. */
export const legible = (color: string, on: string): string => (contrastRatio(color, on) >= LEGIBLE ? color : readableForeground(on));

function mix(a: string, b: string, share: number): string {
  const channel = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  return `#${[1, 3, 5].map((at) => Math.round(channel(a, at) * (1 - share) + channel(b, at) * share).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/** Every colour a message or a page uses, derived so that no choice of a brand makes text unreadable. */
export interface Palette {
  accent: string;
  onAccent: string;
  background: string;
  surface: string;
  text: string;
  link: string;
  /** Behind a callout or a code block, and the text on it. */
  soft: string;
  onSoft: string;
  linkOnSoft: string;
  border: string;
  /** The footer, on the background. */
  muted: string;
}

export function brandPalette(colors: BrandColors): Palette {
  const { accent, background, surface, text } = colors;
  const soft = mix(surface, text, 0.06);
  const onSoft = legible(text, soft);
  const readable = legible(text, surface);
  return {
    accent,
    onAccent: readableForeground(accent),
    background,
    surface,
    text: readable,
    // An accent too pale for text leaves links in the text colour: they are underlined in any case.
    link: contrastRatio(accent, surface) >= LEGIBLE ? accent : readable,
    soft,
    onSoft,
    linkOnSoft: contrastRatio(accent, soft) >= LEGIBLE ? accent : onSoft,
    border: mix(surface, text, 0.16),
    muted: legible(mix(text, background, 0.3), background),
  };
}

export const RADIUS_PX: Record<CornerRadius, number> = { sharp: 0, soft: 8, round: 16 };
/** Fonts every mail client has. Single quotes, since they stand in a `style` attribute. */
export const FONT_STACK: Record<Typeface, string> = {
  sans: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  serif: "Georgia,Cambria,'Times New Roman',Times,serif",
  mono: "ui-monospace,'SF Mono',Menlo,Consolas,'Courier New',monospace",
};
