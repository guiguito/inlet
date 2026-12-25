import { pgEnum } from 'drizzle-orm/pg-core';

/**
 * The enums `schema.ts` and `schema-email.ts` both use. A file of their own because the two
 * import each other: a table reference is read later, an enum while its module loads.
 */
export const roleEnum = pgEnum('inlet_role', ['admin', 'creator', 'viewer']);
export const scanStatusEnum = pgEnum('inlet_scan_status', ['skipped', 'clean', 'error']);
export const cornerRadiusEnum = pgEnum('inlet_corner_radius', ['sharp', 'soft', 'round']);
export const embeddingEnum = pgEnum('inlet_embedding', ['anywhere', 'listed', 'nowhere']);
export const typefaceEnum = pgEnum('inlet_typeface', ['sans', 'serif', 'mono']);

/**
 * A delivery's own status. Deliberately not `inlet_purge_status`, even though the values
 * match: a Slack column typed as a purge status is the kind of thing somebody has to
 * decode at three in the morning.
 */
export const deliveryStatusEnum = pgEnum('inlet_delivery_status', ['pending', 'sent', 'failed']);
