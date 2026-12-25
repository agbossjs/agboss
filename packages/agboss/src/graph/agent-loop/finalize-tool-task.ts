import type { AnyTool } from "../../tools/index.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { AgentLoopUpdate, ToolTask } from "./state.js";
import type { GuardedCall } from "./call-records.js";
import { withFiles } from "../../files/tool-files.js";
import type { StagedFiles } from "../../files/staged-files.js";
import { reportCallEnd } from "./call-end-events.js";
import type { AgentLoopDeps } from "./deps.js";
import type { CallSoFar } from "./tool-failure.js";
import { reportWithheld, savedOrWithheld, withheldSearches } from "./withheld-answer.js";
import { unknownCallOf } from "./repeat-guard.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import { storedCallOf } from "./stored-call.js";

/** Finalizes a guarded tool call: saves files, records withholding/end events, and returns the loop update. */
export async function finalizeToolTask(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  soFar: CallSoFar,
  ctx: {
    readonly guarded: GuardedCall;
    readonly outboundUnknown: ReadonlyMap<string, string> | undefined;
    readonly staged: StagedFiles;
    readonly event: { readonly tool: string; readonly agent: string };
    readonly searches: CallSoFar["searches"];
    readonly recordOf: (ended: GuardedCall) => ToolCallRecord;
  },
): Promise<AgentLoopUpdate> {
  const { guarded, staged, event } = ctx;
  const ending = { recordOf: ctx.recordOf, save: () => staged.save() };
  soFar.record = () => ending.recordOf(guarded);
  const filed = await withFiles(deps, tool, task, guarded, staged);
  const { ended, record } = await savedOrWithheld(deps, tool, task, filed, ending);
  if (ended.closed.isWithheld === true) reportWithheld(deps.log, tool, task.callId, ended.closed);
  await reportCallEnd(deps, { tool, task, event }, ended.closed);
  return endedTaskOf(tool, task, ended, {
    record,
    usage: soFar.usage,
    searches: ctx.searches,
    unknownCall: unknownCallOf(ended.output, ctx.outboundUnknown),
  });
}

export function endedTaskOf(
  tool: AnyTool,
  task: ToolTask,
  guarded: GuardedCall,
  ended: {
    readonly record: ToolCallRecord;
    readonly usage: readonly UsageRecord[];
    readonly searches: readonly RagCallBody[];
    readonly unknownCall?: { readonly callId?: string } | undefined;
  },
): AgentLoopUpdate {
  const { closed } = guarded;
  const { content, piiTokens, piiMasked } = closed;
  const results = {
    [task.callId]: storedCallOf(task, content, {
      ...guarded,
      searches: closed.isWithheld === true ? withheldSearches(ended.searches) : ended.searches,
      isAnswerWithheld: closed.isWithheld,
      unknownCall: ended.unknownCall,
    }),
  };
  // arguments its tool's input check refused: one more validation attempt of the step (#268 S93)
  const invalidArguments = tool.input.safeParse(task.args).success ? 0 : 1;
  return {
    results,
    callRecords: { [task.callId]: ended.record },
    usage: [...ended.usage, ...closed.usage],
    piiTokens: { ...piiTokens, ...guarded.tokens },
    piiMasked,
    invalidArguments,
    fileTranscripts: guarded.transcripts ?? {},
    guardrailDecisions: [...(guarded.decisions ?? [])],
  };
}
