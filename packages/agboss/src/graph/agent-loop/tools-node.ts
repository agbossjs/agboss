import { callOf } from "./call-output.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { recordReportedCost, type UsageRecord } from "../../finops/usage.js";
import { callerOfSpend } from "../../finops/explicit-caller.js";
import type { AnyTool, ToolInvocationContext, ToolOutput } from "../../tools/index.js";
import { readingAgent } from "./tool-pii.js";
import { toolNamed, type AgentLoopDeps } from "./deps.js";
import { callStepOf, endedCallRecordOf, type CallTimes, type GuardedCall } from "./call-records.js";
import { toolRecordOf } from "../../flow/runtime/tool-keys.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { callSearchesOf } from "./call-searches.js";
import { stoppedContent } from "./tool-stops.js";
import { StagedFiles } from "../../files/staged-files.js";
import { finalizeToolTask } from "./finalize-tool-task.js";
import type { CallSoFar } from "./tool-failure.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { toolMeshCallOf, type ToolMeshCall } from "./mesh-call.js";
import type { AgentLoopUpdate, ToolTask } from "./state.js";
import { currentFrame, inLoopFrame, inToolCallFrame } from "../../flow/context/frame.js";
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

/** Runs `guardedCall` inside the tool call frame and captures any unknown outbound call ids (#1843). */
async function runInGuardedFrame(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  staged: StagedFiles,
  frame: {
    readonly call: ReturnType<typeof callSignalOf>;
    readonly services: Parameters<typeof inToolCallFrame>[1];
    readonly run: (args: unknown) => Promise<ToolOutput<unknown>>;
  },
): Promise<{
  readonly guarded: GuardedCall;
  readonly outboundUnknown: ReadonlyMap<string, string> | undefined;
}> {
  let outboundUnknown: ReadonlyMap<string, string> | undefined;
  const guarded = await inToolCallFrame(
    task.callId,
    frame.services,
    async () => {
      const result = await guardedCall(deps, tool, task, staged, frame.run);
      outboundUnknown = currentFrame()?.unknownOutbound;
      return result;
    },
    frame.call.signal,
  ).finally(frame.call.release);
  return { guarded, outboundUnknown };
}

/** One tool call's task, in the frame it is given; `soFar` is what it did, for a failure to read. */
function runTask(
  deps: AgentLoopDeps,
): (task: ToolTask, soFar: CallSoFar, config?: RunnableConfig) => Promise<AgentLoopUpdate> {
  return (task, soFar, config) => runTaskOnce(deps, task, soFar, config);
}

async function runTaskOnce(
  deps: AgentLoopDeps,
  task: ToolTask,
  soFar: CallSoFar,
  config?: RunnableConfig,
): Promise<AgentLoopUpdate> {
  const tool = toolNamed(deps.agent, task.tool);
  const runCtx = extractRunContext(config, task.runId);
  if (tool === undefined) return {};
  throwIfCancelled(runCtx.run);
  const { usage } = soFar;
  const call = callSignalOf(tool, config, runCtx, deps.budgets.exhausted);
  const keep = (record: UsageRecord): void => {
    usage.push(...deps.budgets.tally([record]));
  };
  const reportUsage = (spent: UsageRecord): void => {
    keep({ ...spent, caller: callerOfSpend(spent, tool.costCaller ?? `tool:${tool.name}`) });
  };
  const found = callSearchesOf(deps.agent.name, task.callId);
  soFar.searches = found.searches;
  const event = { tool: task.tool, agent: deps.agent.name };
  await reportNodeEvent((b) => deps.observer?.onToolStart({ ...b, ...event, input: task.args }));
  agentStreamOf(config)?.toolCall(task.tool, task.turn ?? 1);
  const startedAt = runCtx.clock.now();
  const mesh = toolMeshCallOf(tool, deps.budgets, startedAt);
  const context = invocationOf(deps, tool, { signal: call.signal, clock: runCtx.clock }, keep);
  const { held, run } = heldCallOf(deps, tool, task, context);
  const staged = new StagedFiles();
  const services = { reportUsage, reportRetrieval: found.report, meshCall: mesh.services, held };
  const { guarded, outboundUnknown } = await runInGuardedFrame(deps, tool, task, staged, {
    call,
    services,
    run,
  });
  return finalizeToolTask(deps, tool, task, soFar, {
    guarded,
    outboundUnknown,
    staged,
    event,
    searches: found.searches,
    recordOf: (ended) =>
      recordOf(tool, task, ended, { startedAt, endedAt: runCtx.clock.now() }, mesh),
  });
}
