/**
 * The content contract of the email capability: pure, without a Node-only import, shared by the API,
 * MCP and the interface. Imported as `@inlet/shared/email` and never from the barrel.
 */
export * from './address.js';
export * from './language.js';
export * from './contact.js';
export * from './custom-events.js';
export * from './segments.js';
export * from './import-statuses.js';
export * from './brand.js';
export * from './blocks.js';
export * from './markdown.js';
export {
  CONDITION_DEPTH_MAX, evaluateTest, KEY_PATTERN, MERGE_TAGS, MESSAGE_KINDS,
  type ContentProblem, type MergeTag, type MessageKind, type ProblemCode, type Scalar, type TagContext, type TagValue, type Test,
} from './tags.js';
export type { Part } from './parts.js';
export { escapeHtml, safeAddress, type TemplateLink } from './links.js';
export { articleStyle, compileContent, type CompileContext, type CompiledContent, type CompileResult, type ImageUse } from './compile.js';
export * from './render.js';
export * from './check.js';
export * from './words.js';
export * from './default-messages.js';
export * from './webhooks.js';
export * from './reputation.js';
export * from './warmup.js';
export * from './sendings.js';
export * from './statistics.js';
export * from './schedule.js';
export * from './newsletter.js';
