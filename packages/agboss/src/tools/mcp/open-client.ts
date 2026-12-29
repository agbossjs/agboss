import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { McpError } from "../../core/error-families/remote-errors.js";
import { systemClock, timeoutError, timeoutOn } from "../../infrastructure/clock.js";
import { untilAborted } from "../../models/calls/per-attempt.js";
import { minutes } from "../../units/index.js";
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

/** The most pages of `tools/list` read of one server: one that gives ever new cursors would be read without end (#1609). */
const MAX_LIST_PAGES = 1000;

/** The most tools one server may list in all its pages: they are kept as long as its session lives. */
const MAX_LISTED_TOOLS = 10_000;

/** How long the handshake and every page of the list may take together; each request has the SDK's own 60 s too. */
const OPENING_TIMEOUT = minutes(2);

const listsTooMuch = (limit: string): Error =>
  new McpError.Contract({ message: `the MCP server lists more than ${limit}` });

/** Every tool the server lists, page by page (#1609), within the limits; a cursor it gives again ends the reading. */
async function listedTools(client: Client, signal: AbortSignal): Promise<ListedTool[]> {
  const tools: ListedTool[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
    if (tools.length + page.tools.length > MAX_LISTED_TOOLS)
      throw listsTooMuch(`${String(MAX_LISTED_TOOLS)} tools`);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor === undefined || read.has(cursor)) return tools;
    read.add(cursor);
    if (read.size === MAX_LIST_PAGES)
      throw listsTooMuch(`${String(MAX_LIST_PAGES)} pages of tools`);
  }
}

/** A client connected to a server, with the tools the server lists; given up after `OPENING_TIMEOUT` or once `closing` aborts. */
export async function openClient(
  transport: Transport,
  identity: { readonly name: string; readonly version: string },
  closing: AbortSignal,
): Promise<{ client: Client; tools: ListedTool[] }> {
  const client = new Client({ name: identity.name, version: identity.version });
  const deadline = timeoutOn(systemClock, OPENING_TIMEOUT, timeoutError);
  const signal = AbortSignal.any([closing, deadline.signal]);
  const opened = async (): Promise<ListedTool[]> => {
    await client.connect(transport, { signal });
    return listedTools(client, signal);
  };
  try {
    // raced too: not every wait of the SDK's handshake heeds the signal
    return { client, tools: await untilAborted(opened(), signal) };
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof McpError.Contract) throw error;
    // the server's own words are never in the error; no tool was called on the way
    throw new McpError.Unavailable({ isNotExecuted: true });
  } finally {
    deadline.release();
  }
}
