import { z } from "zod";
import { namesOfSchema } from "../../pii/object-keys.js";
import type { AnyTool } from "../../tools/index.js";
import type { AgentDefinition } from "./deps.js";

/** The names a tool's input declares, once per tool; a schema with no JSON form declares none. */
const toolNames = new WeakMap<object, ReadonlySet<string>>();

function namesOfTool({ input }: Pick<AnyTool, "input">): ReadonlySet<string> {
  const names =
    toolNames.get(input) ??
    namesOfSchema(z.toJSONSchema(input, { io: "input", unrepresentable: "any" }));
  toolNames.set(input, names);
  return names;
}

/** The names of the arguments of the agent's tools and answers: its model is sent them with each call, so none is searched for PII. */
export const declaredNamesOf = ({
  tools,
  answerTools,
}: Pick<AgentDefinition, "tools" | "answerTools">): ReadonlySet<string> =>
  new Set([
    ...tools.flatMap((tool) => [...namesOfTool(tool)]),
    ...answerTools.tools.flatMap(({ definition }) => [...namesOfSchema(definition)]),
  ]);

/** The names one tool's input declares; none for a tool not known here. */
export const declaredNamesOfTool = (
  tool: Pick<AnyTool, "input"> | undefined,
): ReadonlySet<string> => (tool === undefined ? new Set() : namesOfTool(tool));
