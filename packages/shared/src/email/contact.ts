import { z } from 'zod';
import { isPlaceholderUserId, isRfc3339, utf8Bytes } from '../analytics-core.js';
import { sanitizeText } from '../text.js';
import { canonicalLanguage, canonicalTimezone } from './language.js';
import { normalizeAddress } from './address.js';
import { KEY_PATTERN, type Scalar } from './tags.js';

/** The validation of a contact's fields that more than one surface shares (EM-011, EM-014, EM-015). */

export const CONTACT_LIMITS = {
  attributeKeys: 100,
  attributeBytes: 16_384,
  attributeStringLength: 500,
  tags: 50,
  tagLength: 64,
  distinctAttributeKeys: 500,
  userIdLength: 128,
  nameLength: 200,
} as const;

export const emailAddressSchema = z.string().refine((value) => normalizeAddress(value) !== null, 'Give an address such as ada@example.com, without accents before the @.');

/** EM-451: stored in canonical form. */
export const languageSchema = z.string()
  .refine((value) => canonicalLanguage(value) !== null, 'Give a language that exists, such as fr or fr-CA.')
  .overwrite((value) => canonicalLanguage(value) ?? value);
export const timezoneSchema = z.string()
  .refine((value) => canonicalTimezone(value) !== null, 'Give a timezone that exists, such as Europe/Paris.')
  .overwrite((value) => canonicalTimezone(value) ?? value);

/** EM-012: the opaque ID of FD-016, compared as it is. */
export const contactUserIdSchema = z.string()
  .max(CONTACT_LIMITS.userIdLength, `A user ID has at most ${CONTACT_LIMITS.userIdLength} characters.`)
  .refine((value) => !isPlaceholderUserId(value), 'Give the ID of one person: this one stands for nobody.')
  .refine((value) => !/[\u0000-\u001F\u007F]/.test(value) && sanitizeText(value) === value, 'A user ID holds no control character.');

/** A first name, a last name, a company: one line, and null when nothing is left of it. */
export const contactNameSchema = z.string()
  .overwrite((value) => sanitizeText(value).replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ').trim())
  .max(CONTACT_LIMITS.nameLength, `At most ${CONTACT_LIMITS.nameLength} characters.`)
  .transform((value) => value || null);

export const attributeKeySchema = z.string().regex(KEY_PATTERN, 'A key begins with a letter and holds letters, digits and _, 64 characters at most.');
/** A string, a finite number, a boolean, or an RFC 3339 instant, which travels as a string. */
export const attributeValueSchema = z.union([
  z.string().max(CONTACT_LIMITS.attributeStringLength, `At most ${CONTACT_LIMITS.attributeStringLength} characters.`).overwrite(sanitizeText),
  z.number(),
  z.boolean(),
]);

const count = <T extends object>(attributes: T): boolean => Object.keys(attributes).length <= CONTACT_LIMITS.attributeKeys;
const tooMany = `At most ${CONTACT_LIMITS.attributeKeys} attributes.`;
/** The attributes a contact holds. */
export const attributesSchema = z.record(attributeKeySchema, attributeValueSchema)
  .refine(count, tooMany)
  .refine((attributes) => utf8Bytes(JSON.stringify(attributes)) <= CONTACT_LIMITS.attributeBytes, 'At most 16 KiB of attributes.');
/** EM-014: what a request says of them. Merged key by key, null removing one; check the result with `attributesSchema`. */
export const attributesPatchSchema = z.record(attributeKeySchema, attributeValueSchema.nullable()).refine(count, tooMany);

export type Attributes = z.infer<typeof attributesSchema>;

export function mergeAttributes(current: Attributes, patch: z.infer<typeof attributesPatchSchema>): Attributes {
  return Object.fromEntries(Object.entries({ ...current, ...patch }).filter((entry): entry is [string, Scalar] => entry[1] !== null));
}

export type AttributeType = 'string' | 'number' | 'boolean' | 'instant';

/** The type a database observes for a key (EM-015). */
export function attributeType(value: Scalar): AttributeType {
  if (typeof value !== 'string') return typeof value as 'number' | 'boolean';
  return isRfc3339(value) ? 'instant' : 'string';
}

export const tagSchema = z.string()
  .overwrite((value) => sanitizeText(value).trim())
  .min(1, 'A tag needs a name.')
  .max(CONTACT_LIMITS.tagLength, `A tag has at most ${CONTACT_LIMITS.tagLength} characters.`)
  .refine((value) => !/[\u0000-\u001F\u007F]/.test(value), 'A tag holds no line break or control character.');

/** What two tags are compared by. */
export const tagKey = (tag: string): string => tag.normalize('NFC').toLowerCase();

/** The tags of a contact, each once whatever its case, the first way of writing one kept. */
export const tagsSchema = z.array(tagSchema)
  .overwrite((tags) => [...new Map([...tags].reverse().map((tag) => [tagKey(tag), tag])).values()].reverse())
  .refine((tags) => tags.length <= CONTACT_LIMITS.tags, `At most ${CONTACT_LIMITS.tags} tags.`);
