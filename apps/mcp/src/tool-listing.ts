import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListPromptsRequestSchema, ListToolsRequestSchema, type ListPromptsResult, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import type { InletClient } from './client.js';

/**
 * Email EM-155, Customer Support SU-154: a project without a database of a type is shown only the tools that lead
 * to one, because a long list costs every agent that never uses the capability.
 */
export type ListingGate = {
  /** Under a project, where its databases are listed, such as `email-databases`. */
  path: string;
  always: ReadonlySet<string>;
  /** Whether a tool or a prompt is of this type. */
  owns: (name: string) => boolean;
};

/** Every email tool says so in its name (Email PRD 8.3), so a new one needs no entry anywhere. */
export const isEmailTool = (name: string): boolean => /(^|_)(emails?|newsletters?)(_|$)/.test(name);
export const EMAIL_GATE: ListingGate = { path: 'email-databases', always: new Set(['create_email_database', 'list_email_databases']), owns: isEmailTool };

/**
 * Decides the list each time it is asked for, on stdio as over HTTP: the project may have gained
 * a database since. `McpServer` computes the list itself, so its handler is wrapped as it
 * is installed; the tools stay registered, and calling one that is not listed answers what the API
 * answers. `tool.disable()` would refuse the call instead, and is one state for a whole server.
 */
export function listToolsOnlyWhereUsed(server: McpServer, client: InletClient, gates: ListingGate[]): void {
  const install = server.server.setRequestHandler.bind(server.server) as (schema: unknown, handler: (...args: unknown[]) => unknown) => void;
  const listing = async <Answer>(list: () => unknown, only: (answer: Answer, shown: (one: { name: string }) => boolean) => Answer): Promise<Answer> => {
    const [answer, closed] = await Promise.all([list() as Answer | Promise<Answer>, unused(client, gates)]);
    return only(answer, ({ name }) => !closed.some(({ owns, always }) => owns(name) && !always.has(name)));
  };
  server.server.setRequestHandler = ((schema: unknown, handler: (...args: unknown[]) => unknown) =>
    install(
      schema,
      schema === ListToolsRequestSchema
        ? (...args: unknown[]) => listing<ListToolsResult>(() => handler(...args), (answer, shown) => ({ ...answer, tools: answer.tools.filter(shown) }))
        : // A prompt names the tools to use, so it goes with them.
          schema === ListPromptsRequestSchema
          ? (...args: unknown[]) => listing<ListPromptsResult>(() => handler(...args), (answer, shown) => ({ ...answer, prompts: answer.prompts.filter(shown) }))
          : handler,
    )) as typeof server.server.setRequestHandler;
}

/** The types of which the key's one project has no database, by one read of the projects. A type that cannot be read hides nothing. */
async function unused(client: InletClient, gates: ListingGate[]): Promise<ListingGate[]> {
  const projects = client.request<{ id: string }[]>('GET', '/v1/projects');
  const hidden = await Promise.all(
    gates.map(async ({ path }) => {
      try {
        for (const { id } of await projects) {
          if ((await client.request<unknown[]>('GET', `/v1/projects/${id}/${path}`)).length > 0) return false;
        }
        return true;
      } catch {
        return false;
      }
    }),
  );
  return gates.filter((_, i) => hidden[i]);
}
