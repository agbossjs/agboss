import { totalCost } from "../../../finops/cost-report.js";
import { lazyLoad } from "../../../infrastructure/clock.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { FileSource } from "../../../files/model-files.js";
import { inputFilesOf } from "../../../files/input-files.js";
import type { FileRuntime } from "../../../files/visit-files.js";
import { readerMemoryOf } from "../history.js";
import { reportNodeEvent } from "../../observers/execution-event.js";
import type { ExecutionStateType } from "../state.js";
import { withSpend } from "../carried-spend.js";
import { isGraphInterrupt } from "../../../langchain-adapter/graph.js";
import { loopInputOf, loopResultOf, type AgentLoopGraph } from "../../../graph/agent-loop/index.js";
import type { GraphDeps } from "../../../graph/deps.js";
import type { RuntimeNode } from "../graph-model.js";
import type { NodeRunner } from "../node-runner.js";
import { stepNodeIdOf, visitNumberOf } from "../step-frame.js";
import { readInput, type NodeValue } from "../scope.js";
import { boundaryInputOf, type BoundaryInput } from "./boundary-input.js";
import { isLastLevel } from "../soft-stop.js";
import type { AnswerFileReading } from "../../../files/file-runtime.js";
import type { LoopFiles, LoopPii } from "../../../graph/agent-loop/runner.js";
import { currentFrame } from "../../context/frame.js";
import { extractRunContext } from "../../../core/run-context.js";
import { AgentStream, withAgentStream, type StepSite } from "../../../run/stream/agent-stream.js";

/** The files of the agent's input its model reads (#899), and the transcriptions the execution has. */
async function loopFilesOf(
  deps: GraphDeps<string>,
  node: RuntimeNode,
  state: ExecutionStateType,
  runtime: FileRuntime | undefined,
): Promise<LoopFiles> {
  const wanted = deps.config.agents[node.id]?.files?.sources ?? [];
  const input = wanted.includes(FileSource.Input) ? inputFilesOf(node.fields, state.scope) : [];
  // the files of the turns the agent remembers (#899 §3): a lazy load, the root import stays light
  const history =
    wanted.includes(FileSource.History) && runtime !== undefined
      ? await lazyLoad(import("../../../files/history-files.js")).then(({ historySourcesOf }) =>
          historySourcesOf(readerMemoryOf(state, node.id).history, runtime),
        )
      : [];
  return { sources: [...input, ...history], transcripts: state.fileTranscripts };
}

/** The loop's start state of one visit: the thread's memory, the input, its PII and its files. */
async function visitStartOf(
  node: RuntimeNode,
  state: ExecutionStateType,
  input: string,
  pii: LoopPii,
  deps: GraphDeps<string>,
  runtime: FileRuntime | undefined,
) {
  return loopInputOf(state, node.id, input, pii, await loopFilesOf(deps, node, state, runtime));
}

/** An agent's loops: its own, and the last level's of a recursive workflow (#264). */
export interface AgentLoops {
  readonly loop: AgentLoopGraph;
  readonly files?: AnswerFileReading;
  /** Its recursive variants left out of the response schema (`soft-stop.ts`). */
  readonly lastLevel?: AgentLoopGraph;
}

/**
 * The stream of this visit (#1006): where it is — node, visit, execution (and item) —, and whether
 * its text is held back: an agent with a blocking output check (an output guardrail, a PII policy
 * with a block rule) shows nothing before its checks passed. None without `onStream`.
 */
function visitStreamOf(
  node: RuntimeNode,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
  deps: GraphDeps<string>,
): AgentStream | undefined {
  const { stream } = extractRunContext(config, state.runId).run;
  if (stream === undefined) return undefined;
  return new AgentStream(stream, siteOf(node, state), holdsBack(node, deps));
}

/** Where the visit is: its node, its visit number, the execution (and the item) that makes it. */
function siteOf(node: RuntimeNode, state: ExecutionStateType): StepSite {
  const frame = currentFrame();
  const item = frame?.step.itemIndex;
  const execution = frame?.execution.executionId ?? state.runId;
  return {
    agent: stepNodeIdOf(node),
    visit: frame?.step.visitNumber ?? visitNumberOf(node, state),
    branch: item === undefined ? execution : `${execution}:${String(item)}`,
  };
}

/** Whether the agent has a blocking output check: an output guardrail, a PII block rule. */
const holdsBack = (node: RuntimeNode, deps: GraphDeps<string>): boolean =>
  (deps.guardrails?.outputOf(node.id) ?? []).length > 0 ||
  deps.pii?.policiesOf(node.id).blocks === true;

/**
 * An agent: its own loop (a subgraph — model turns, the move boundary, approvals, tool calls, its
 * answer, judges) on its input message (#270 Q51), its `sensitive` fields masked (#120); its input
 * guardrails run in the loop, its output guardrails on the answer it leaves with. Its value is its
 * answer through an answer tool (S6), or a text agent's reply as `WorkflowFinishTextDto`. A pause
 * inside (`interrupt`) pauses the execution; on resume the loop continues from its own checkpoint.
 */
export function agentRunner(
  node: RuntimeNode,
  loops: AgentLoops,
  deps: GraphDeps<string>,
): NodeRunner {
  return async (state, config) =>
    agentVisit({ node, loops, deps, state, config }, boundaryInputOf(node, state, deps.pii));
}

/** What one visit of an agent runs on: its node, its loops, the graph's deps, the state and the run's config. */
export interface AgentVisitSite {
  readonly node: RuntimeNode;
  readonly loops: AgentLoops;
  readonly deps: GraphDeps<string>;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
}

/**
 * LangGraph 1.4.17 disables `skipDoneTasks` whenever `"checkpoint_id" in config.configurable`,
 * even when its value is `undefined`, which makes a nested agent loop rerun already-finished
 * parallel tools after a crash (#1852). Omit the key when its value is `undefined`.
 */
function loopConfigOf(
  config: RunnableConfig | undefined,
  streamed: AgentStream | undefined,
): RunnableConfig | undefined {
  const next = withAgentStream(config, streamed);
  const configurable = next?.configurable;
  if (
    configurable === undefined ||
    !("checkpoint_id" in configurable) ||
    configurable.checkpoint_id !== undefined
  )
    return next;
  const rest = { ...configurable };
  delete rest.checkpoint_id;
  return { ...next, configurable: rest };
}

/**
 * One visit of an agent over the input message it reads (and what of PII it hands on): the visit
 * `agentRunner` makes, and the one `testAgent` makes over the message a test gives (#995).
 */
export async function agentVisit(
  site: AgentVisitSite,
  boundary: BoundaryInput,
): ReturnType<NodeRunner> {
  const { node, loops, deps, state, config } = site;
  const name = stepNodeIdOf(node);
  // the soft stop (#264): on the last level, the loop without the recursive variants
  const loop =
    loops.lastLevel !== undefined && isLastLevel(deps.graph) ? loops.lastLevel : loops.loop;
  const { input, pii } = boundary;
  await reportNodeEvent((base) => deps.observer?.onAgentStart({ ...base, name, input }));
  const streamed = visitStreamOf(node, state, config, deps);
  const start = await visitStartOf(node, state, input, pii, deps, loops.files?.runtime);
  const after = await loop.invoke(start, loopConfigOf(config, streamed)).catch((error: unknown) => {
    streamed?.fail();
    throw error;
  });
  const result = loopResultOf(after);
  // loaded on first use: the files of an answer are rare, the root import stays light (#205)
  const { guardedAnswer } = await lazyLoad(import("./answer-guard.js"));
  const guarded = await guardedAnswer(
    node.id,
    result,
    { loop: pii, tokens: result.piiTokens },
    deps,
    { reading: loops.files, state },
  ).catch((thrown: unknown) => {
    streamed?.fail();
    // the loop ended well: only this failure still holds what it spent (#899)
    throw isGraphInterrupt(thrown) ? thrown : withSpend(thrown, result.usage);
  });
  // every check of the answer passed: what was held back goes out now (#1006)
  streamed?.release(guarded.text);
  const value: NodeValue = result.answer ?? { value: { text: result.reply } };
  const usage = [...result.usage, ...guarded.usage];
  await reportNodeEvent((base) =>
    deps.observer?.onAgentEnd({ ...base, name, output: value, costUsd: totalCost(usage) }),
  );
  const read = readInput(deps.graph, node, state).read;
  const { approvals, piiTokens, toolCalls, retrievals, a2aCalls, judgeVerdicts } = result;
  const guardrailDecisions = [...result.guardrailDecisions, ...guarded.decisions];
  const records = { toolCalls, retrievals, a2aCalls, judgeVerdicts, guardrailDecisions };
  return {
    value,
    read,
    usage,
    approvals,
    piiTokens,
    fileTranscripts: result.fileTranscripts,
    ...(result.unsettledCalls.length === 0 ? {} : { unsettledCalls: result.unsettledCalls }),
    ...records,
  };
}
