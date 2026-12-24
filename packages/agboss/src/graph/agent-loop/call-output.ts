import type { AnyTool, ToolInvocationContext, ToolOutput } from "../../tools/index.js";
import type { AgentLoopDeps } from "./deps.js";
import { runTool } from "./run-tool.js";
import type { ToolTask } from "./state.js";
import { questionResultOf } from "./tool-interception.js";

/** The error of arguments that are no input of the tool: paths and reasons only, never a value. */
export function invalidInputOf(tool: AnyTool, args: unknown): ToolOutput<unknown> {
  const checked = tool.input.safeParse(args);
  if (checked.success) return { kind: "error", message: "invalid input" };
  const issues = checked.error.issues.map(
    (issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
  );
  return { kind: "error", message: `invalid input: ${issues.join("; ")}` };
}

/**
 * What a call gives: the error of arguments that are no input of the tool, without running it
 * (#1295c); a question's (#712) without running the tool, else the tool's run.
 */
export const callOf = (
  tool: AnyTool,
  task: ToolTask,
  context: ToolInvocationContext,
  args: unknown,
): Promise<ToolOutput<unknown>> =>
  task.prepared.kind === "invalid" && tool.question === undefined
    ? Promise.resolve(invalidInputOf(tool, task.args))
    : questionResultOf(tool, task, () => runTool(tool, args, context));

/**
 * A tool's output whose inline files the cap (#1316) can take; with no store for what is over it, or with a digest that is not the
 * bytes', it throws the refusal: the tool has run, so its answer is withheld (#1763). Nothing is offloaded yet: the hooks after the
 * tool read the bytes inline, and the files of an answer that is withheld are never written.
 */
export function offloadableOutput(
  deps: Pick<AgentLoopDeps, "inlineFiles">,
  output: ToolOutput<unknown>,
): ToolOutput<unknown> {
  if (output.kind === "ok") deps.inlineFiles?.check(output.value);
  return output;
}
