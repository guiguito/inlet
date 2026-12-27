import { z } from 'zod';
import { attributeKeySchema, attributeValueSchema } from './contact.js';

/** What a backend reports of a contact (EM-630): a name, and a few values beside it. */

export const CUSTOM_EVENT_LIMITS = { params: 25, names: 500, /** Told apart for each name, in the list of names: more are made of data, and stay on the events. */ paramsPerName: 100, months: 13 } as const;

/** Beginning with `email_` or `inlet_`, a name is Inlet's own. */
export const CUSTOM_EVENT_NAME_PATTERN = /^(?!email_|inlet_)[a-z][a-z0-9_]{0,63}$/;
export const customEventNameSchema = z.string().regex(CUSTOM_EVENT_NAME_PATTERN, 'The name of an event begins with a small letter and holds small letters, digits and _, 64 characters at most. Those beginning with email_ or inlet_ are reserved.');

export const customEventParamsSchema = z.record(attributeKeySchema, attributeValueSchema)
  .refine((params) => Object.keys(params).length <= CUSTOM_EVENT_LIMITS.params, `At most ${CUSTOM_EVENT_LIMITS.params} parameters.`);
export type CustomEventParams = z.infer<typeof customEventParamsSchema>;
