/** Languages, timezones and dates (EM-014, EM-450, EM-451), through `Intl`. */

const names = (type: 'language' | 'region' | 'script') => new Intl.DisplayNames(['en'], { type, fallback: 'none' });
let known: Record<'language' | 'region' | 'script', Intl.DisplayNames> | undefined;

/** A language in its canonical BCP 47 form, or null when it does not exist. `fr_ca` is read as `fr-CA`. */
export function canonicalLanguage(input: string): string | null {
  const trimmed = input.trim().replace(/_/g, '-');
  if (trimmed === '' || trimmed.length > 35) return null;
  try {
    // Extensions choose a calendar or a sort order, which no message depends on.
    const locale = new Intl.Locale(new Intl.Locale(trimmed).baseName);
    known ??= { language: names('language'), region: names('region'), script: names('script') };
    if (locale.language === 'und' || known.language.of(locale.language) === undefined) return null;
    if (locale.region && (locale.region === 'ZZ' || known.region.of(locale.region) === undefined)) return null;
    if (locale.script && known.script.of(locale.script) === undefined) return null;
    return locale.toString();
  } catch {
    return null;
  }
}

/** Bokmål and Nynorsk readers take a Norwegian edition, whichever way each was written. */
const NORWEGIAN = ['no', 'nb', 'nn'];

/** EM-451: the nearest of `available` — `fr-CA` reads `fr-CA`, else `fr`, else `fallback`. */
export function resolveLanguage(wanted: string | null | undefined, available: readonly string[], fallback: string): string {
  const canonical = wanted ? canonicalLanguage(wanted) : null;
  if (canonical === null) return fallback;
  const find = (tag: string) => available.find((one) => one.toLowerCase() === tag.toLowerCase());
  const subtags = canonical.split('-');
  for (let length = subtags.length; length > 0; length -= 1) {
    const match = find(subtags.slice(0, length).join('-'));
    if (match) return match;
  }
  if (NORWEGIAN.includes(subtags[0]!)) for (const tag of NORWEGIAN) { const match = find(tag); if (match) return match; }
  return fallback;
}

const RIGHT_TO_LEFT = new Set(['Arab', 'Hebr', 'Syrc', 'Thaa', 'Nkoo', 'Adlm', 'Rohg']);

export function languageDirection(language: string): 'ltr' | 'rtl' {
  const canonical = canonicalLanguage(language);
  return canonical && RIGHT_TO_LEFT.has(new Intl.Locale(canonical).maximize().script ?? '') ? 'rtl' : 'ltr';
}

/** The IANA name of a timezone, or null when it does not exist. An offset is not a timezone. */
export function canonicalTimezone(input: string): string | null {
  const trimmed = input.trim();
  if (!/^[A-Za-z]/.test(trimmed)) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en', { timeZone: trimmed }).resolvedOptions().timeZone;
    // Kept as given when the runtime renames it: runtimes disagree on which of two names is current.
    return resolved.toLowerCase() === trimmed.toLowerCase() ? resolved : trimmed;
  } catch {
    return null;
  }
}

/** A day as a person of that language writes it: "23 décembre 2026". */
export function formatDate(date: Date, language: string, timezone = 'UTC'): string {
  return new Intl.DateTimeFormat(language, { dateStyle: 'long', timeZone: timezone }).format(date);
}

/** "55 minutes". */
export function formatMinutes(minutes: number, language: string): string {
  return new Intl.NumberFormat(language, { style: 'unit', unit: 'minute', unitDisplay: 'long' }).format(minutes);
}

/** "A, B et C". */
export function formatList(items: readonly string[], language: string): string {
  return new Intl.ListFormat(language, { type: 'conjunction' }).format(items);
}
