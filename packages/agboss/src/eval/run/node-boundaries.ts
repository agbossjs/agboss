import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { nameOf } from "../../components/name-of.js";
import type { EvalGiven, GivenTool } from "../suite/node-case.js";

/**
 * What lies outside an isolated node run (#862): the tool cassette a `ToolEvalMode.Cassette` suite
 * reads, and the `given` a case writes, brought to one list of answers per boundary.
 */

/** What every tool cassette file says it is. */
export const TOOL_CASSETTE_KIND = "agboss.tool-cassette";

/** The version of the tool cassette's shape: a reader refuses one it does not know. */
export const TOOL_CASSETTE_SCHEMA_VERSION = 1;

/** What a recorded call crossed: a suite of one node records tool calls only, a suite of a workflow any (#884). */
export type ToolCassetteBoundary = "tool" | "mcp" | "rag" | "action" | "a2a" | "channel";

const BOUNDARIES: ReadonlySet<unknown> = new Set<ToolCassetteBoundary>([
  "tool",
  "mcp",
  "rag",
  "action",
  "a2a",
  "channel",
]);

const isBoundary = (value: unknown): value is ToolCassetteBoundary => BOUNDARIES.has(value);

/**
 * One recorded call: the component by name, what it was called with and what it gave. The name is the component's —
 * an MCP server's tool is `<server>__<tool>`, a call of an A2A agent `<agent>.<operation>` (`execute`, `send`, …), a
 * channel's `<channel>.send` or `<channel>.poll`. A call with no `input` answers any call of its name.
 */
export interface ToolCassetteCall {
  readonly boundary: ToolCassetteBoundary;
  readonly name: string;
  readonly input?: unknown;
  readonly output: unknown;
}

/**
 * Frozen boundary answers of a run (`*.tool-cassette.json`, apart from a model cassette): the calls in the
 * order recorded.
 */
export interface ToolCassette {
  readonly kind: typeof TOOL_CASSETTE_KIND;
  readonly schemaVersion: typeof TOOL_CASSETTE_SCHEMA_VERSION;
  readonly calls: readonly ToolCassetteCall[];
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One call read from a parsed value; `undefined` when it is not a recorded one. */
function recordedCallOf(call: unknown): ToolCassetteCall | undefined {
  if (!isRecord(call) || !isBoundary(call.boundary)) return undefined;
  if (typeof call.name !== "string" || !("output" in call)) return undefined;
  return {
    boundary: call.boundary,
    name: call.name,
    ...("input" in call ? { input: call.input } : {}),
    output: call.output,
  };
}

/** A cassette read from a parsed value; the reason it is not one otherwise (never a value of it). */
export function toolCassetteOf(value: unknown): ToolCassette | string {
  if (!isRecord(value) || value.kind !== TOOL_CASSETTE_KIND)
    return `kind is not "${TOOL_CASSETTE_KIND}"`;
  if (value.schemaVersion !== TOOL_CASSETTE_SCHEMA_VERSION)
    return `schemaVersion is not ${String(TOOL_CASSETTE_SCHEMA_VERSION)}`;
  const { calls } = value;
  if (!Array.isArray(calls)) return "calls is not a list";
  const recorded: ToolCassetteCall[] = [];
  for (const [index, call] of calls.entries()) {
    const read = recordedCallOf(call);
    if (read === undefined) return `calls[${String(index)}] is not a recorded call`;
    recorded.push(read);
  }
  return { kind: TOOL_CASSETTE_KIND, schemaVersion: TOOL_CASSETTE_SCHEMA_VERSION, calls: recorded };
}

/** The cassette file `path` (relative to `baseDir`), or the reason it cannot be used. */
export function readToolCassette(baseDir: string, path: string): ToolCassette {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(baseDir, path), "utf8"));
  } catch {
    throw new Error(`eval.tool-cassette-unreadable: ${path} is missing or is not JSON`);
  }
  const cassette = toolCassetteOf(parsed);
  if (typeof cassette === "string")
    throw new Error(`eval.tool-cassette-invalid: ${path}: ${cassette}`);
  return cassette;
}

/** The cassette's calls as the answers a node's tools give, by the agent's own tool classes. */
export function givenFromCassette(
  cassette: ToolCassette,
  tools: readonly Class[],
): readonly GivenTool[] {
  const byName = new Map(tools.map((tool) => [nameOf(tool), tool]));
  const answers = new Map<Class, unknown[]>();
  for (const call of cassette.calls) {
    if (call.boundary !== "tool")
      throw new Error(
        `eval.tool-cassette-invalid: ${call.boundary} ${call.name}: a suite of one node reads tool calls only`,
      );
    const tool = byName.get(call.name);
    if (tool === undefined)
      throw new Error(`eval.tool-cassette-unknown-tool: ${call.name} is not a tool of the node`);
    answers.set(tool, [...(answers.get(tool) ?? []), call.output]);
  }
  return [...answers].map(([tool, returns]) => ({ tool, returns }));
}

/** The tool classes of an agent's `tools` (an answer tool or a task is not one). */
export const toolClassesOf = (tools: readonly Class[] | undefined): readonly Class[] =>
  (tools ?? []).filter((tool) => componentOf(tool)?.kind === "tool");

/** The instant `given.now` names, or `undefined` for none. */
export function givenInstantOf(given: EvalGiven | undefined): Date | undefined {
  if (given?.now === undefined) return undefined;
  const at = given.now instanceof Date ? given.now : new Date(given.now);
  if (Number.isNaN(at.getTime()))
    throw new Error("eval.given-now-invalid: given.now is not an instant");
  return at;
}
