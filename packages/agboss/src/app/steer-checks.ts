import { keyTextRuleOf } from "../core/errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import { invalidDto } from "../dto/errors.js";
import type { ValidationError } from "../core/error-families/effect-errors.js";
import { checkedCallers } from "../flow/context/context-values.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { GraphDeps } from "../graph/deps.js";
import type { SteerOptions } from "./steer-types.js";

/**
 * What `app.steer` checks before anything is read (#1529): its tenant and thread as keys' text, its actor
 * (required, `{ id, orgId? }` of keys' text, a non-blank id), its instruction (non-empty text, at most
 * `MAX_INSTRUCTION_BYTES` of UTF-8) and its agent (one `@Agent` of the workflow or of a child it launches).
 * A refusal names the field and the rule, never the value.
 */

const OPTIONS = "SteerOptions";

/** The longest instruction one directive carries, in bytes of UTF-8: a directive, not a document. */
export const MAX_INSTRUCTION_BYTES = 16_384;

/** What a checked call steers with. */
export interface CheckedSteer {
  readonly actor: PauseActor;
  readonly instruction: string;
  readonly targetAgent?: string | undefined;
}

function refused(path: string, reason: string): ValidationError.DtoInvalid {
  return invalidDto({ dto: OPTIONS, issues: [{ path, reason }] });
}

/** The actor: required, an object of keys' text with a non-blank id. */
function actorOf(tenantId: string, options: Partial<SteerOptions>): PauseActor {
  const { actor } = options;
  // a JavaScript caller's `null` is no actor either
  if (actor === undefined || (actor as unknown) === null)
    throw refused("actor", "who steers is required: { id, orgId? }");
  // an object whose id and organisation are keys' text, or `DtoInvalid` (a non-text id included)
  checkedCallers(OPTIONS, { tenantId, ownerId: options.ownerId, actor });
  if (actor.id.trim() === "") throw refused("actor.id", "who steers is named by a non-blank id");
  return actor.orgId === undefined ? { id: actor.id } : { id: actor.id, orgId: actor.orgId };
}

/** The instruction: non-empty text within the bound. */
function instructionOf(options: Partial<SteerOptions>): string {
  const { instruction } = options;
  if (typeof instruction !== "string" || instruction.trim() === "")
    throw refused("instruction", "a directive is non-empty text");
  if (Buffer.byteLength(instruction, "utf8") > MAX_INSTRUCTION_BYTES)
    throw refused(
      "instruction",
      `a directive is at most ${String(MAX_INSTRUCTION_BYTES)} bytes of UTF-8`,
    );
  return instruction;
}

/** Every `@Agent` the workflow runs, by name: its own and those of the children it launches, at any depth. */
export function agentsOf(
  deps: GraphDeps<string>,
  found = new Map<string, Class>(),
  seen = new Set<Class>(),
): Map<string, Class> {
  seen.add(deps.graph.type);
  for (const node of deps.graph.nodes.values()) {
    if (node.kind === ComponentKind.Agent) found.set(node.id, node.component);
    if (node.kind !== ComponentKind.Workflow || seen.has(node.component)) continue;
    const child = deps.childDepsOf?.(node.component);
    if (child !== undefined) agentsOf(child, found, seen);
  }
  return found;
}

/** The agent's name: the text given or the class's, when the workflow (or a child) runs it. */
function targetOf(deps: GraphDeps<string>, agent: SteerOptions["agent"]): string | undefined {
  if (agent === undefined) return undefined;
  const agents = agentsOf(deps);
  const name =
    typeof agent === "string"
      ? agents.has(agent)
        ? agent
        : undefined
      : [...agents].find(([, component]) => component === agent)?.[0];
  if (name === undefined)
    throw refused("agent", "names no @Agent of the workflow or of a child workflow it launches");
  return name;
}

/** The checked call: refused as `ValidationError.DtoInvalid` (or `InvalidThreadId`) before any store is read. */
export function checkedSteerOf(
  deps: GraphDeps<string>,
  thread: { readonly tenantId: string; readonly threadId: string },
  options: Partial<SteerOptions>,
): CheckedSteer {
  const rule = keyTextRuleOf(thread.threadId);
  if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
  const actor = actorOf(thread.tenantId, options);
  const instruction = instructionOf(options);
  const targetAgent = targetOf(deps, options.agent);
  return { actor, instruction, ...(targetAgent === undefined ? {} : { targetAgent }) };
}
