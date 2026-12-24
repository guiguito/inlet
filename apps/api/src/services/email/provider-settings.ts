import type { AppContext } from '../../context.js';
import type { ErrorDetail } from '@inlet/shared';
import { apiError } from '../../lib/errors.js';
import type { SettingsField } from './providers/contract.js';
import { adapterOf, adapters } from './providers/registry.js';

/** The settings form an adapter describes as data (EM-216): what a request fills in, checked and sorted by where it is kept. */

export type FormValues = Record<string, string | number | boolean | null>;
export type ReadSettings = { settings: Record<string, unknown>; credential: Record<string, string>; signingSecret: string | null };

/** The providers a person can add, with their forms. The test connection is there from the start (EM-202). */
export const providerForms = (ctx: AppContext) => [...adapters].filter(([, adapter]) => !adapter.simulated).map(([provider, adapter]) => ({ provider, ...adapter.form(ctx.env) }));

function problemOf(field: SettingsField, value: unknown): string | null {
  switch (field.kind) {
    case 'checkbox':
      return typeof value === 'boolean' ? null : 'Send true or false.';
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Send a number.';
      return (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max) ? `Send a number from ${field.min ?? 0} to ${field.max?.toLocaleString('en-US') ?? 'any'}.` : null;
    case 'select':
      return field.options?.some((option) => option.value === value) ? null : `Choose one of ${field.options?.map((option) => option.value).join(', ')}.`;
    case 'text':
      if (typeof value !== 'string' || value.length > 4_000 || /[\u0000-\u001F\u007F]/.test(value)) return 'Send one line of text.';
      // The whole value, so that a host built from it cannot be another (EM-207).
      return field.pattern && !new RegExp(`^(?:${field.pattern})$`).test(value) ? `${field.label}: this is not in the form expected${field.placeholder ? `, such as ${field.placeholder}` : ''}.` : null;
  }
}

/**
 * The values given, over those there are. `null` clears one. A secret is never repeated in a message, and
 * a credential of several parts is replaced whole: half of an old one and half of a new one is none.
 */
export function readSettings(ctx: AppContext, provider: string, given: FormValues, before?: ReadSettings): ReadSettings {
  const { fields, name } = adapterOf(provider).form(ctx.env);
  const problems: ErrorDetail[] = [];
  const at = (field: string) => `settings.${field}`;
  for (const key of Object.keys(given)) {
    if (!fields.some((field) => field.name === key)) problems.push({ path: at(key), code: 'unknown_field', message: `${name} has no setting named ${key}.` });
  }
  const read: ReadSettings = { settings: { ...before?.settings }, credential: { ...before?.credential }, signingSecret: before?.signingSecret ?? null };
  if (fields.some((field) => field.store === 'credential' && given[field.name] !== undefined)) read.credential = {};
  for (const field of fields) {
    let value = given[field.name];
    if (value === undefined) continue;
    if (typeof value === 'string') value = value.trim();
    if (value === '') value = null;
    const problem = value === null ? null : problemOf(field, value);
    if (problem) problems.push({ path: at(field.name), code: 'invalid', message: problem });
    else if (field.store === 'settings') {
      if (value === null) delete read.settings[field.name];
      else read.settings[field.name] = value;
    } else if (field.store === 'credential') {
      if (value !== null) read.credential[field.name] = String(value);
    } else read.signingSecret = value === null ? null : String(value);
  }
  for (const field of fields) {
    const excused = field.unless !== undefined && read.settings[field.unless] === true;
    const there = field.store === 'settings' ? read.settings[field.name] !== undefined : field.store === 'credential' ? read.credential[field.name] !== undefined : read.signingSecret !== null;
    if (field.required && !excused && !there && !problems.some((problem) => problem.path === at(field.name))) problems.push({ path: at(field.name), code: 'required', message: `${field.label} is needed.` });
  }
  if (problems.length > 0) throw apiError('validation_failed', problems[0]!.message, problems);
  return read;
}
