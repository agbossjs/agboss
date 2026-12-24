import { reportNodeEvent } from "../../flow/observers/execution-event.js";
import type { AnyTool } from "../../tools/index.js";
import type { ClosedResult } from "./tool-pii.js";
import type { AgentLoopDeps } from "./deps.js";
import { reportInvalidInput } from "./retry-event.js";
import { ANSWER_WITHHELD } from "./withheld-answer.js";
import type { ToolTask } from "./state.js";

/**
 * What an observer is told when a tool call ends (#848): `onToolEnd` with what the model reads of the
 * result, then — for arguments its tool's input check refused — `onAgentRetry`.
 */
export async function reportCallEnd(
  deps: AgentLoopDeps,
  call: {
    readonly tool: AnyTool;
    readonly task: ToolTask;
    readonly event: { readonly tool: string; readonly agent: string };
  },
  closed: ClosedResult,
): Promise<void> {
  await reportNodeEvent((base) =>
    deps.observer?.onToolEnd({
      ...base,
      ...call.event,
      output: closed.isWithheld === true ? ANSWER_WITHHELD : closed.content,
      isResultTruncated: closed.isTruncated,
    }),
  );
  await reportInvalidInput(deps, call.tool, call.task);
}
