import { ComponentKind } from "../../flow/runtime/records.js";
import { ToolCallStatus, type ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { AT, failureOf, stepOf } from "./execution-history-calls-data.js";

/** The tool calls of every status that gives no output, and one whose output is `null` (#1923). */
export const toolCallsOf = (text: string): ToolCallRecord[] => {
  const callOf = (status: ToolCallStatus, index: number): ToolCallRecord => ({
    step: stepOf("desk-agent", ComponentKind.Tool, 1, `call-${String(index)}`),
    input: { text },
    output: undefined,
    status,
    isResultTruncated: false,
    ...AT,
  });
  return [
    ...[ToolCallStatus.Failed, ToolCallStatus.TimedOut, ToolCallStatus.InvalidArguments].map(
      (status, index) => ({ ...callOf(status, index), error: failureOf("step.tool", text) }),
    ),
    { ...callOf(ToolCallStatus.Refused, 3), error: failureOf("tool.refused", text) },
    { ...callOf(ToolCallStatus.Blocked, 4), error: failureOf("step.tool-blocked", text) },
    callOf(ToolCallStatus.Declined, 5),
    { ...callOf(ToolCallStatus.Succeeded, 6), output: null },
  ];
};
