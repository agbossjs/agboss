import { z } from "zod";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { schemaOf } from "../dto/schema.js";
import { tokenName, type Class } from "./injection.js";
import { componentOf, type ToolMeta } from "./metadata.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";
import { toolNames, type ToolClasses } from "./assemble-checks.js";
import { resultSizeViolations } from "./assemble-tools.js";
import { linkedToolOf, modelToolNameOf } from "./tool-links.js";

/**
 * The rules of a tool's model-facing links (#1527), all at once: every sibling a tool's
 * `preferInstead` names is bound to each agent that lists the tool — a link to a tool its agent's
 * model cannot call is advice it can never follow (`[tool.missing-preferred-tool]`) —, and every
 * `parameterPrompts` key is a top-level field of the tool's input (`[tool.unknown-parameter-prompt]`).
 * An empty text (a `when`, a prompt) is refused under the same code: it would read as half a sentence.
 */

/** The `@Tool` record of a class; none for an external task or a class of another kind. */
const toolMetaOf = (cls: Class): ToolMeta | undefined => {
  const component = componentOf(cls);
  return component?.kind === "tool" ? component.meta : undefined;
};

const isText = (text: unknown): boolean => typeof text === "string" && text.trim() !== "";

/** The links of one tool on one agent that point nowhere its model can call. */
function linkViolations(agent: AgentMeta, cls: Class, meta: ToolMeta): RuleViolation[] {
  const bound = new Set<Class>(agent.tools ?? []);
  return (meta.preferInstead ?? []).flatMap((link, index) => {
    const sibling = linkedToolOf(link);
    const name = modelToolNameOf(sibling);
    const where = `${agent.name}: ${tokenName(cls)} (${meta.name}) preferInstead[${String(index)}]`;
    if (!isText(link.when))
      return [
        violation(
          "tool.missing-preferred-tool",
          `${where} has no "when" — say when to prefer ${tokenName(sibling)}`,
          [agent.name, meta.name],
        ),
      ];
    if (name === undefined)
      return [
        violation(
          "tool.missing-preferred-tool",
          `${where} names ${tokenName(sibling)}, which is not a @Tool or an @ExternalTask`,
          [agent.name, meta.name],
        ),
      ];
    if (bound.has(sibling)) return [];
    return [
      violation(
        "tool.missing-preferred-tool",
        `${where} prefers ${tokenName(sibling)} (${name}), which is not in the tools of ${agent.name} — add it to the agent's tools or remove the link`,
        [agent.name, meta.name, name],
      ),
    ];
  });
}

/** The top-level field names of a tool's input. */
function inputFieldsOf(meta: ToolMeta): ReadonlySet<string> {
  const schema = schemaOf(meta.input);
  return new Set(schema instanceof z.ZodObject ? Object.keys(schema.shape) : []);
}

/** The `parameterPrompts` keys of one tool that name no field of its input, or hold no text. */
function promptViolations(cls: Class, meta: ToolMeta): RuleViolation[] {
  const entries = Object.entries(meta.parameterPrompts ?? {});
  if (entries.length === 0) return [];
  const fields = inputFieldsOf(meta);
  const where = `${tokenName(cls)} (${meta.name}) parameterPrompts`;
  return entries.flatMap(([key, prompt]) => {
    if (!fields.has(key))
      return [
        violation(
          "tool.unknown-parameter-prompt",
          `${where}.${key}: ${meta.input.name} has no field "${key}" — its fields: ${[...fields].join(", ") || "none"}`,
          [meta.name],
        ),
      ];
    if (!isText(prompt))
      return [
        violation(
          "tool.unknown-parameter-prompt",
          `${where}.${key} is empty — give the words the model reads, or remove the key`,
          [meta.name],
        ),
      ];
    return [];
  });
}

/** Every link and parameter prompt rule the workflow's agents' tools break, each tool's prompts once. */
export function toolLinkViolations(agents: readonly AgentMeta[]): RuleViolation[] {
  const prompted = new Set<Class>();
  const found: RuleViolation[] = [];
  for (const agent of agents)
    for (const cls of agent.tools ?? []) {
      const meta = toolMetaOf(cls);
      if (meta === undefined) continue;
      found.push(...linkViolations(agent, cls, meta));
      if (prompted.has(cls)) continue;
      prompted.add(cls);
      found.push(...promptViolations(cls, meta));
    }
  return found;
}

/** The model-facing names of a workflow's tools, every rule of its tools checked at once (#336, #1527). */
export const checkedToolNames = (
  bundle: WorkflowMeta,
  tools: ToolClasses,
  agents: readonly AgentMeta[],
): Map<Class, string> =>
  toolNames(tools, [...resultSizeViolations(bundle, tools), ...toolLinkViolations(agents)]);
