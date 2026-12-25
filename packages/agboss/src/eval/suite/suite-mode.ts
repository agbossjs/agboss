import type { EvalSuiteMeta } from "./eval-suite.decorator.js";
import { ToolEvalMode } from "./node-case.js";

/**
 * How the attempts of a suite of a workflow meet what lies outside the process (#884, decisions 101.6 and
 * 109.2): the mode written, else `Cassette` when a `toolCassette` is given, else `Sandbox` — never `Live`
 * unasked. A suite of one node has a default of its own (`Mock`).
 */
export const workflowModeOf = (
  meta: Pick<EvalSuiteMeta, "toolEvalMode" | "toolCassette">,
): ToolEvalMode =>
  meta.toolEvalMode ??
  (meta.toolCassette === undefined ? ToolEvalMode.Sandbox : ToolEvalMode.Cassette);
