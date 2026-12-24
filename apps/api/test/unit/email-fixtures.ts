import {
  compileContent, DEFAULT_BRAND, editionSchema, renderTemplate,
  type Brand, type CompileContext, type CompiledTemplate, type ContentProblem, type Edition, type RenderedMessage, type Sender, type TemplateValues,
} from '@inlet/shared/email';

export const brand: Brand = { ...DEFAULT_BRAND, name: 'Harbour', light: { ...DEFAULT_BRAND.light, accent: '#C2410C' } };
export const sender: Sender = { name: 'Harbour Notes', address: 'hello@harbour.example', replyTo: null, postalAddress: '1 Quay Street\n56000 Vannes' };

export const context = (over: Partial<CompileContext> = {}): CompileContext => ({ kind: 'transactional', language: 'en', brand, sender, ...over });

export const edition = (over: Record<string, unknown>): Edition => editionSchema.parse({ format: 'blocks', subject: 'Hello', preheader: 'Soon', ...(over.format ? {} : { blocks: [] }), ...over });
export const text = (value: string): Edition => edition({ blocks: [{ type: 'text', text: value }] });

export function compile(value: Edition, over: Partial<CompileContext> = {}): CompiledTemplate {
  const result = compileContent(value, context(over));
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  // What the database keeps is JSON, so every test renders what came back from it.
  return JSON.parse(JSON.stringify(result.template)) as CompiledTemplate;
}

export function problems(value: Edition, over: Partial<CompileContext> = {}): ContentProblem[] {
  const result = compileContent(value, context(over));
  return result.ok ? [] : result.problems;
}

export const LINKS: TemplateValues = {
  list_name: 'Weekly', unsubscribe_url: 'https://go.example/u/1?t=a&s=b', preferences_url: 'https://go.example/p/1', confirm_url: 'https://go.example/c/1', web_version_url: 'https://go.example/w/1',
};

export function render(value: Edition, values: TemplateValues = {}, over: Partial<CompileContext> = {}): RenderedMessage {
  const result = renderTemplate(compile(value, over), { ...LINKS, ...values });
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.message;
}
