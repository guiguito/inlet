import { canonicalJson, parseContext, type CompiledConfig, type ConfigExplanation, type JsonValue } from '@inlet/shared';
import type { AppContext } from '../context.js';
import type { ConfigDatabaseRow } from '../db/schema.js';
import { compiledVersion, compileVersion, type CompiledVersion } from './config-delivery.js';
import { templateOf } from './config-draft.js';

/**
 * What a context receives, computed now and counted nowhere (Remote Config RC-060): for the preview of a config database, and for
 * the context panel of a conversation (Customer Support SU-102). No country is derived: the context's own is used, or none.
 */

export type PreviewSource = 'draft' | 'active' | number;

/** RC-060. The context is read as a fetch reads it (RC-041), whoever wrote it. */
export async function previewConfig(ctx: AppContext, database: ConfigDatabaseRow, source: PreviewSource, body: unknown, held?: CompiledVersion) {
  const { context, warnings } = parseContext(body);
  const number = source === 'draft' ? null : source === 'active' ? database.activeVersionNumber : source;
  let compiledConfig: CompiledConfig | null = null;
  if (source === 'draft') {
    compiledConfig = compileVersion(await templateOf(ctx, database, 'draft'), 0).config;
  } else if (number !== null) {
    // The compiled version the fetch path holds, so a preview of the active version is the fetch's evaluation.
    compiledConfig = (held ?? (await compiledVersion(ctx, database.id, number))).config;
  }
  const explained: ConfigExplanation = compiledConfig ? compiledConfig.explain(context, Date.now()) : { values: {}, experiments: {}, parameters: [], conditions: [], problems: [] };
  return { source, version: number, live: compiledConfig?.live ?? [], ...explained, warnings };
}

export type PreviewedParameter = {
  key: string;
  value: JsonValue;
  defaultValue: JsonValue;
  /** A condition may give the default itself, which is no difference. */
  differs: boolean;
  /** The name of the condition that gave the value; null for the default. */
  condition: string | null;
};

/** The active version, `held` when the caller has read it, beside its defaults. Nothing published: no version and no parameters, as a fetch answers. */
export async function previewActive(ctx: AppContext, database: ConfigDatabaseRow, context: unknown, held?: CompiledVersion): Promise<{ version: number | null; parameters: PreviewedParameter[] }> {
  const { version, parameters } = await previewConfig(ctx, database, 'active', context, held);
  if (version === null) return { version, parameters: [] };
  const defaults = new Map((held ?? (await compiledVersion(ctx, database.id, version))).template.parameters.map((parameter) => [parameter.key, parameter.default]));
  return {
    version,
    parameters: parameters.map(({ key, value, source }) => {
      const defaultValue = defaults.get(key)!;
      return { key, value, defaultValue, differs: canonicalJson(value) !== canonicalJson(defaultValue), condition: source.kind === 'condition' ? source.name : null };
    }),
  };
}
