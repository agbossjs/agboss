import { callOf } from "./call-output.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { recordReportedCost, type UsageRecord } from "../../finops/usage.js";
import { callerOfSpend } from "../../finops/explicit-caller.js";
import type { AnyTool, ToolInvocationContext, ToolOutput } from "../../tools/index.js";
import { readingAgent } from "./tool-pii.js";
import { toolNamed, type AgentLoopDeps } from "./deps.js";
import { reportCallEnd } from "./call-end-events.js";
import { callStepOf, endedCallRecordOf, type CallTimes, type GuardedCall } from "./call-records.js";
import { withFiles } from "../../files/tool-files.js";
import { toolRecordOf } from "../../flow/runtime/tool-keys.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import { callSearchesOf } from "./call-searches.js";
import { stoppedContent } from "./tool-stops.js";
import { StagedFiles } from "../../files/staged-files.js";
import { savedOrWithheld, reportWithheld, withheldSearches } from "./withheld-answer.js";
import { storedCallOf } from "./stored-call.js";
import type { CallSoFar } from "./tool-failure.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { toolMeshCallOf, type ToolMeshCall } from "./mesh-call.js";
import type { AgentLoopUpdate, ToolTask } from "./state.js";
import { inLoopFrame, inToolCallFrame } from "../../flow/context/frame.js";
import { extractRunContext, throwIfCancelled } from "../../core/run-context.js";
import { callSignalOf } from "./call-signal.js";
import { reportNodeEvent } from "../../flow/observers/execution-event.js";
import { agentStreamOf } from "../../run/stream/agent-stream.js";

/**
 * The call in its frame, as it was prepared before its approval (#1295c): refused by a block rule
 * in its arguments, answered or stopped by a tool interceptor's `before` hook — all of them ended
 * without running the tool —, or run with the arguments that were checked, then through its `after`
 * hooks (#384) and its result closed (#120). Arguments that are no input of the tool give its error.
 */
async function guardedCall(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  staged: StagedFiles,
  run: (args: unknown) => Promise<ToolOutput<unknown>>,
): Promise<GuardedCall> {
  const progress = task.progress ?? { toolLoopIteration: 0, validationAttempts: 0 };
  const step = callStepOf(toolRecordOf(tool), task.callId, progress, deps.agent.name);
  // with the sensitive values: what is masked here is what the model reads, nobody looks at it again
  const set = deps.pii?.withValues(task.piiValues ?? []).withFieldKey(task.piiKey);
  const known = task.piiTokens ?? {};
  const { prepared } = task;
  const none = { piiTokens: {}, piiMasked: {}, isTruncated: false, usage: [] };
  const { closedCallOf, refusedByPolicyData } = await lazyLoad(import("./call-reminders.js"));
  if (prepared.kind === "refused") {
    const closed = { ...none, content: prepared.content, refusal: prepared.refusal };
    return { closed, step, reminders: { data: refusedByPolicyData(tool) } };
  }
  if (prepared.kind === "stopped") {
    const content = stoppedContent(prepared.stop);
    return { closed: { ...none, content }, step, stop: prepared.stop };
  }
  // the tool's own bound, else its workflow's `defaults.tools` (#336)
  const maxResultSize = tool.maxResultSize ?? deps.agent.maxResultSize;
  if (prepared.kind === "replied") {
    const reply = { kind: "ok", value: prepared.message } as const;
    const closing = { set, known, tool, prepared, maxResultSize, callId: task.callId };
    const { closed, reminders } = await closedCallOf(closing, { output: reply, isReply: true });
    return { closed, step, replied: prepared.message, reminders };
  }
  const output = await run(task.args);
  const { ranCallOf } = await lazyLoad(import("./ran-call.js"));
  const closing = { set, known, tool, prepared, maxResultSize, callId: task.callId };
  return ranCallOf(deps, task, closing, { output, step, staged });
}

/** The record of a guarded call (#395). */
function recordOf(
  tool: AnyTool,
  task: ToolTask,
  guarded: GuardedCall,
  times: CallTimes,
  mesh: ToolMeshCall,
): ToolCallRecord {
  const { closed, output, step, replied, stop } = guarded;
  const remote = mesh.remote() ?? task.prepared.remote;
  const call = {
    tool,
    step,
    args: task.args,
    isResultTruncated: closed.isTruncated,
    ...(closed.refusal === undefined ? {} : { refusal: closed.refusal }),
    ...(output === undefined ? {} : { output }),
    ...(replied === undefined ? {} : { replied }),
    ...(stop === undefined ? {} : { stop }),
    ...(remote === undefined ? {} : { remote }),
  };
  return endedCallRecordOf(call, times);
}

/**
 * One tool call = one task (`Send`): its result is stored under its call id as soon as it finishes,
 * so a crash later never repeats it. A call running when the process died runs again with the same
 * `callId` — part of its idempotency key (`executionContext.step.idempotencyKey`). The call runs in
 * its own frame; reported costs and the model spend of `ROUTER_FACTORY` routers land in the loop's
 * usage as the tool's.
 */
export function makeToolNode(
  deps: AgentLoopDeps,
): (task: ToolTask, config?: RunnableConfig) => Promise<AgentLoopUpdate> {
  const run = runTask(deps);
  return (task, config) => {
    const soFar: CallSoFar = { usage: [], searches: [] };
    const call = () =>
      run(task, soFar, config).catch(async (error: unknown) => {
        const { failedTaskOf } = await lazyLoad(import("./tool-failure.js"));
        return failedTaskOf(deps, task, error, { ...soFar, signal: config?.signal });
      });
    return task.progress === undefined ? call() : inLoopFrame(task.progress, call);
  };
}

/** What the tool is called with: its signal and clock, its result's bound, and where a cost it reports goes. */
const invocationOf = (
  deps: AgentLoopDeps,
  tool: AnyTool,
  at: Pick<ToolInvocationContext, "signal" | "clock">,
  keep: (record: UsageRecord) => void,
): ToolInvocationContext => ({
  ...at,
  maxResultSize: tool.maxResultSize ?? deps.agent.maxResultSize,
  reportCost: (usd) => {
    keep(recordReportedCost(tool, usd));
  },
});

/** The call itself, and what the tool is given, its tokens read back: its log entries may quote it (#1763). */
function heldCallOf(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  context: ToolInvocationContext,
) {
  let given: unknown = task.args;
  const run = (args: unknown): Promise<ToolOutput<unknown>> => {
    given = args;
    return readingAgent(deps, task, () => callOf(tool, task, context, args));
  };
  return { held: () => given, run };
}

/** One tool call's task, in the frame it is given; `soFar` is what it did, for a failure to read. */
function runTask(
  deps: AgentLoopDeps,
): (task: ToolTask, soFar: CallSoFar, config?: RunnableConfig) => Promise<AgentLoopUpdate> {
  return async (task, soFar, config) => {
    const tool = toolNamed(deps.agent, task.tool);
    const runCtx = extractRunContext(config, task.runId);
    if (tool === undefined) return {};
    throwIfCancelled(runCtx.run);
    const { usage } = soFar;
    const caller = tool.costCaller ?? `tool:${tool.name}`;
    const call = callSignalOf(tool, config, runCtx, deps.budgets.exhausted);
    // a service's spend counted the moment it is reported (#338), and kept for the loop's usage
    const keep = (record: UsageRecord): void => {
      usage.push(...deps.budgets.tally([record]));
    };
    const context = invocationOf(deps, tool, { signal: call.signal, clock: runCtx.clock }, keep);
    const reportUsage = (spent: UsageRecord): void => {
      keep({ ...spent, caller: callerOfSpend(spent, caller) });
    };
    const found = callSearchesOf(deps.agent.name, task.callId); // its knowledge bases' searches (#887)
    soFar.searches = found.searches;
    const event = { tool: task.tool, agent: deps.agent.name };
    await reportNodeEvent((b) => deps.observer?.onToolStart({ ...b, ...event, input: task.args }));
    // the loop calls the tool itself, so no LangChain tool callback fires: stream it (#848)
    agentStreamOf(config)?.toolCall(task.tool, task.turn ?? 1);
    const startedAt = runCtx.clock.now();
    const mesh = toolMeshCallOf(tool, deps.budgets, startedAt); // its remote calls' (#398)
    const { held, run } = heldCallOf(deps, tool, task, context);
    const staged = new StagedFiles();
    const guarded = await inToolCallFrame(
      task.callId,
      { reportUsage, reportRetrieval: found.report, meshCall: mesh.services, held },
      () => guardedCall(deps, tool, task, staged, run),
      call.signal,
    ).finally(call.release);
    const ending = {
      recordOf: (ended: GuardedCall) =>
        recordOf(tool, task, ended, { startedAt, endedAt: runCtx.clock.now() }, mesh),
      save: () => staged.save(),
    };
    soFar.record = () => ending.recordOf(guarded);
    const filed = await withFiles(deps, tool, task, guarded, staged);
    const { ended, record } = await savedOrWithheld(deps, tool, task, filed, ending);
    if (ended.closed.isWithheld === true) reportWithheld(deps.log, tool, task.callId, ended.closed);
    await reportCallEnd(deps, { tool, task, event }, ended.closed);
    return endedTaskOf(tool, task, ended, { record, usage, searches: found.searches });
  };
}

/** What an ended task stores: its result and record by call id, its spend, PII and validation. */
function endedTaskOf(
  tool: AnyTool,
  task: ToolTask,
  guarded: GuardedCall,
  ended: {
    readonly record: ToolCallRecord;
    readonly usage: readonly UsageRecord[];
    readonly searches: readonly RagCallBody[];
  },
): AgentLoopUpdate {
  const { closed } = guarded;
  const { content, piiTokens, piiMasked } = closed;
  const results = {
    [task.callId]: storedCallOf(task, content, {
      ...guarded,
      searches: closed.isWithheld === true ? withheldSearches(ended.searches) : ended.searches,
      isAnswerWithheld: closed.isWithheld,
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
