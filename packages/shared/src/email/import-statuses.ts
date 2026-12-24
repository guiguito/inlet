/** The words of a `status` column (EM-018), shared by the import and by the page that asks what each means. */

export const IMPORT_STATUSES = ['subscribed', 'unsubscribed', 'pending', 'hard_bounce', 'complaint', 'manual', 'unsubscribed_all', 'ignore'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/** `Opted-Out ` and `opted_out` are one word. A sign without a letter, such as ✓, stands for itself. */
export const statusKey = (value: string): string => value.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '') || value.trim();

/** What other tools write, by `statusKey`. A word that may mean two things, such as "inactive", is left to the person. */
export const KNOWN_STATUSES: Record<string, ImportStatus> = Object.fromEntries(
  (
    [
      ['subscribed', 'subscribed subscribe active confirmed enabled opted_in opt_in'],
      ['unsubscribed', 'unsubscribed unsubscribe opted_out opt_out optout'],
      ['pending', 'pending unconfirmed unverified'],
      ['hard_bounce', 'hard_bounce hard_bounced bounced bounce cleaned undeliverable'],
      ['complaint', 'complaint complained spam spam_complaint reported_spam junk'],
      ['manual', 'manual suppressed blocked blocklisted blacklisted'],
      ['unsubscribed_all', 'unsubscribed_all unsubscribed_from_all global_unsubscribe'],
    ] as const
  ).flatMap(([status, words]) => words.split(' ').map((word) => [word, status])),
);
