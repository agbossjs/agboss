import { callOf, offloadedOutput } from "./call-output.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { recordReportedCost, type UsageRecord } from "../../finops/usage.js";
import { callerOfSpend } from "../../finops/explicit-caller.js";
import type { AnyTool, ToolInvocationContext, ToolOutput } from "../../tools/index.js";
import { readingAgent, type ClosedResult } from "./tool-pii.js";
import { toolNamed, type AgentLoopDeps } from "./deps.js";
import { reportCallEnd } from "./call-end-events.js";
import { callStepOf, endedCallRecordOf, type CallTimes } from "./call-records.js";
import { withFiles } from "../../files/tool-files.js";
import type { GuardrailDecisionRecord } from "../../flow/runtime/step-records.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import { toolRecordOf } from "../../flow/runtime/tool-keys.js";
import type { StepRecord } from "../../flow/context/execution-context.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import { callSearchesOf } from "./call-searches.js";
import { afterCall, interceptorsOf } from "./tool-interception.js";
import { keepStopCause, type ToolCallStop } from "./tool-stops.js";
import { storedCallOf } from "./stored-call.js";
import type { CallSoFar } from "./tool-failure.js";
import type { CallReminders } from "./call-reminders.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { toolMeshCallOf, type ToolMeshCall } from "./mesh-call.js";
import type { AgentLoopUpdate, StoredToolFiles, ToolTask } from "./state.js";
import { inLoopFrame, inToolCallFrame } from "../../flow/context/frame.js";
import { extractRunContext, throwIfCancelled } from "../../core/run-context.js";
import { callSignalOf } from "./call-signal.js";
import { reportNodeEvent } from "../../flow/observers/execution-event.js";
import { agentStreamOf } from "../../run/stream/agent-stream.js";

/**
 * A guarded call: its result for the model, how its interceptors ended it (#384) and what the tool
 * gave — none when it was refused, answered by an interceptor or stopped — and its step (#395).
 */
interface GuardedCall {
  /** The files of the result its model reads, and the transcriptions made for them (#899). */
  readonly files?: StoredToolFiles;
  readonly transcripts?: Readonly<Record<string, string>>;
  /** The tokens its files' masked transcriptions introduced, and the guardrails' decisions on them. */
  readonly tokens?: PiiTokenMap;
  readonly decisions?: readonly GuardrailDecisionRecord[];
  readonly closed: ClosedResult;
  readonly step: StepRecord;
  readonly output?: ToolOutput<unknown>;
  /** An interceptor's `reply` message: the tool never ran. */
  readonly replied?: string;
  readonly stop?: ToolCallStop;
  /** Its trusted guides and its data's frame (#1527); none for a stopped call (the step fails). */
  readonly reminders?: CallReminders;
}

/** What the model would read of a stopped call: the loop fails the step before it reads it. */
const stoppedContent = (stop: ToolCallStop): string =>
  `Tool error: the call was stopped by ${stop.interceptor}: ${stop.reason}`;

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
  run: (args: unknown) => Promise<ToolOutput<unknown>>,
): Promise<GuardedCall> {
  const progress = task.progress ?? { toolLoopIteration: 0, validationAttempts: 0 };
  const step = callStepOf(toolRecordOf(tool), task.callId, progress, deps.agent.name);
  const set = deps.pii?.withFieldKey(task.piiKey);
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
    const closing = { set, tool, prepared, maxResultSize };
    const { closed, reminders } = await closedCallOf(closing, { output: reply, isReply: true });
    return { closed, step, replied: prepared.message, reminders };
  }
  const chain = interceptorsOf(deps, tool);
  const keep = (error: unknown): void => {
    keepStopCause(task.runId, task.callId, error);
  };
  const output = await run(task.args);
  const scope = { agent: deps.agent.name, callId: task.callId };
  const call =
    prepared.kind === "invalid"
      ? ({ kind: "ran", output, guides: [] } as const)
      : await afterCall(chain, tool, { input: task.args, output }, keep, scope);
  if (call.kind === "stopped") {
    const content = stoppedContent(call.stop);
    return { closed: { ...none, content }, step, stop: call.stop };
  }
  const closing = { set, tool, prepared, maxResultSize };
  const ran = { output: call.output, hookGuides: call.guides, isReply: false };
  const { closed, reminders } = await closedCallOf(closing, ran);
  return { closed, step, output: call.output, reminders };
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
    const soFar: CallSoFar = { usage: [], untallied: [], searches: [] };
    const call = () =>
      run(task, soFar, config).catch(async (error: unknown) => {
        const { failedTaskOf } = await lazyLoad(import("./tool-failure.js"));
        return failedTaskOf(deps, task, error, { ...soFar, signal: config?.signal });
      });
    return task.progress === undefined ? call() : inLoopFrame(task.progress, call);
  };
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
    const context: ToolInvocationContext = {
      signal: call.signal,
      clock: runCtx.clock,
      maxResultSize: tool.maxResultSize ?? deps.agent.maxResultSize,
      reportCost: (usd) => {
        keep(recordReportedCost(tool, usd));
      },
    };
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
    const guarded = await inToolCallFrame(
      task.callId,
      { reportUsage, reportRetrieval: found.report, meshCall: mesh.services },
      () =>
        guardedCall(deps, tool, task, (args) =>
          readingAgent(deps, task, () => offloadedOutput(deps, callOf(tool, task, context, args))),
        ),
      call.signal,
    ).finally(call.release);
    soFar.untallied = guarded.closed.usage;
    soFar.record = () =>
      recordOf(tool, task, guarded, { startedAt, endedAt: runCtx.clock.now() }, mesh);
    const ended = await withFiles(deps, tool, task, guarded);
    soFar.untallied = [];
    const { closed } = ended;
    const record = recordOf(tool, task, ended, { startedAt, endedAt: runCtx.clock.now() }, mesh);
    await reportCallEnd(deps, { tool, task, event }, closed);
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
    [task.callId]: storedCallOf(task, content, { ...guarded, searches: ended.searches }),
  };
  // arguments its tool's input check refused: one more validation attempt of the step (#268 S93)
  const invalidArguments = tool.input.safeParse(task.args).success ? 0 : 1;
  const callRecords = { [task.callId]: ended.record };
  const usage = [...ended.usage, ...closed.usage];
  const fileTranscripts = guarded.transcripts ?? {};
  return {
    results,
    callRecords,
    usage,
    piiTokens: { ...piiTokens, ...guarded.tokens },
    piiMasked,
    invalidArguments,
    fileTranscripts,
    guardrailDecisions: [...(guarded.decisions ?? [])],
  };
}
