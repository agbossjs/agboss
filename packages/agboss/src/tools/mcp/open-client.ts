import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { McpError } from "../../core/error-families/remote-errors.js";
import { schemaDifferences } from "./compat.js";
import type { McpFacade } from "./facade.js";

interface ListedTool {
  readonly name: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

/** Where a server's tools differ from the declared ones: our tools' names and the kind of difference, never the server's own words. */
export function contractProblems(
  facades: readonly McpFacade[],
  listed: readonly ListedTool[],
): string[] {
  const byName = new Map(listed.map((tool) => [tool.name, tool]));
  return facades.flatMap((facade) => {
    const remote = byName.get(facade.mcp.tool);
    const where = `${facade.name} (${facade.mcp.server}.${facade.mcp.tool})`;
    if (remote === undefined) return [`${where}: tool not found on the server`];
    const input = schemaDifferences(
      z.toJSONSchema(facade.input, { io: "input" }),
      remote.inputSchema,
    );
    const output =
      remote.outputSchema === undefined
        ? []
        : schemaDifferences(z.toJSONSchema(facade.output), remote.outputSchema);
    return [
      ...(input.length === 0 ? [] : [`${where}: input differs`]),
      ...(output.length === 0 ? [] : [`${where}: output differs`]),
    ];
  });
}

/** Every tool the server lists, page by page (#1609); a cursor it gives again ends the reading. */
async function listedTools(client: Client): Promise<ListedTool[]> {
  const tools: ListedTool[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor === undefined || read.has(cursor)) return tools;
    read.add(cursor);
  }
}

/** A client connected to a server, with the tools the server lists. */
export async function openClient(
  transport: Transport,
  identity: { readonly name: string; readonly version: string },
): Promise<{ client: Client; tools: ListedTool[] }> {
  const client = new Client({ name: identity.name, version: identity.version });
  try {
    await client.connect(transport);
    return { client, tools: await listedTools(client) };
  } catch {
    await client.close().catch(() => undefined);
    // the server's own words are never in the error; no tool was called on the way
    throw new McpError.Unavailable({ isNotExecuted: true });
  }
}
