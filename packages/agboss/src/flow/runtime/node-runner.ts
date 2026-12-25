import { takeLostSpend } from "./lost-spend-store.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { FrameServices } from "../context/frame.js";
import type { EndedChildRecord } from "./child-records.js";
import type { RuntimeNode } from "./graph-model.js";
import { countedServiceSpend, type ExecutionLimits } from "./limits.js";
import type { ApprovalRecord } from "../../pause/index.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import type { CompensationEntry } from "../compensation.js";
import type { NodeValue } from "./scope.js";
import type { UnsettledCallEntry } from "../../graph/agent-loop/tool-data.js";
import type { ToolCallRecord } from "./tool-calls.js";
import type { RagCallRecord } from "./rag-calls.js";
import type { ActionCallRecord } from "./action-calls.js";
import type { A2ACallRecord } from "./a2a-calls.js";
import type {
  GuardrailDecisionRecord,
  JudgeVerdictRecord,
  UndoSkippedRecord,
} from "./step-records.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";

/**
 * What one visit of a node gave the execution (#272 → Runtime): its value (written to the scope by
 * the edge taken), the route a router chose, the finish output, what it read and what it spent.
 */
export interface NodeOutcome {
  /** The node's output (a start's input, an agent's answer, an action's result). */
  readonly value?: NodeValue;
  /** The node id a router chose. */
  readonly route?: string;
  /** The routes (node ids) a router of `chooseMany([…])` chose to launch (#273). */
  readonly launch?: readonly string[];
  /** A finish: the execution's output DTO. */
  readonly finish?: { readonly output: unknown };
  /** The `valueId`s the node read (the `builtFrom` of what it writes). */
  readonly read: readonly string[];
  readonly usage?: readonly UsageRecord[];
  readonly approvals?: readonly ApprovalRecord[];
  /** The PII tokens its model boundary made (#120): added to the execution's by key. */
  readonly piiTokens?: PiiTokenMap;
  /** The transcriptions of files its model was given (#899): kept for the rest of the execution. */
  readonly fileTranscripts?: Readonly<Record<string, string>>;
  /** An agent's tool calls in call order (#395). */
  readonly toolCalls?: readonly ToolCallRecord[];
  /** An agent's searches of knowledge bases in the order they ran (#887). */
  readonly retrievals?: readonly RagCallRecord[];
  /** The visit's action call and its code's calls to A2A agents (#1586). */
  readonly actionCalls?: readonly ActionCallRecord[];
  readonly a2aCalls?: readonly A2ACallRecord[];
  /** An agent's judges' verdicts; an agent's or a model router's guardrails' decisions (#395 C3). */
  readonly judgeVerdicts?: readonly JudgeVerdictRecord[];
  readonly guardrailDecisions?: readonly GuardrailDecisionRecord[];
  /** A child workflow's open undoable entries its finish moved up to this step (#1281b). */
  readonly compensations?: readonly CompensationEntry[];
  /**
   * An eval's replay (#863) answered the step from `.agboss/eval-cache/`: no model was called, its `usage` is empty.
   * Only the replay hook sets it; a recorded outcome never carries it.
   */
  readonly isReplayed?: true;
  /** The node is an undo action that did not run, because it would undo another execution's work (#1621): it gives no value. */
  readonly undoSkipped?: UndoSkippedRecord;
  /** Calls whose outcome is unknown or whose answer was withheld (#1843). */
  readonly unsettledCalls?: readonly UnsettledCallEntry[];
}

/** Runs one node: an agent's loop, a router's decision, an action's or a finish's handler, … */
export type NodeRunner = (
  state: ExecutionStateType,
  config?: RunnableConfig,
) => Promise<NodeOutcome>;

/** A node of the LangGraph graph: the execution state in, the keys it owns out. */
export type GraphNode = (
  state: ExecutionStateType,
  config?: RunnableConfig,
) => Promise<ExecutionStateUpdate>;

/** What a visit adds to the execution's appended channels: its spend, decisions, PII tokens and tool calls. */
export interface VisitRecords {
  readonly usage: UsageRecord[];
  readonly approvals: ApprovalRecord[];
  readonly piiTokens: PiiTokenMap;
  readonly toolCalls: ToolCallRecord[];
  readonly retrievals: RagCallRecord[];
  readonly actionCalls: ActionCallRecord[];
  readonly a2aCalls: A2ACallRecord[];
}

export const recordsOf = (outcome: NodeOutcome): VisitRecords => ({
  usage: [...(outcome.usage ?? [])],
  approvals: [...(outcome.approvals ?? [])],
  piiTokens: outcome.piiTokens ?? {},
  toolCalls: [...(outcome.toolCalls ?? [])],
  retrievals: [...(outcome.retrievals ?? [])],
  actionCalls: [...(outcome.actionCalls ?? [])],
  a2aCalls: [...(outcome.a2aCalls ?? [])],
});

/** What a visit's code reported besides its outcome: services' spend, ended child executions. */
export interface Reported {
  readonly usage: UsageRecord[];
  readonly children: EndedChildRecord[];
  /** The action's visit and the calls to A2A agents the step's code made (#1586), in the order they ended. */
  readonly actionCalls: ActionCallRecord[];
  readonly a2aCalls: A2ACallRecord[];
  /** A failed child's PII tokens (#120): kept with its error. */
  piiTokens: PiiTokenMap;
  /** A failed child's entries its automatic undo closed (#340): kept with its error. */
  readonly compensations: CompensationEntry[];
}

const budgetServicesOf = (limits: ExecutionLimits): Partial<FrameServices> => ({
  remainingBudget: () => {
    const left = limits.budgets.remaining();
    return Number.isFinite(left) ? left : undefined;
  },
  remainingTokens: () => {
    const left = limits.budgets.remainingTokens();
    return Number.isFinite(left) ? left : undefined;
  },
  breachIf: (extra) => limits.budgets.breachIf(extra),
  countersNow: (now) => limits.budgets.countersNow(now),
  reserveBudget: (idempotencyKey, costUsd, counters) => {
    limits.budgets.reserve(idempotencyKey, costUsd, counters);
  },
  releaseBudgetReservation: (idempotencyKey) => {
    limits.budgets.releaseReservation(idempotencyKey);
  },
});

/** What a visit's code reports through its frame's services, and the services that collect it. */
export function reportingOf(
  limits: ExecutionLimits,
  node: RuntimeNode,
  path: readonly string[],
  config?: RunnableConfig,
): { readonly reported: Reported; readonly services: FrameServices } {
  const reported: Reported = {
    usage: [...takeLostSpend(config)], // an earlier pass's (#1872), counted by it
    children: [],
    actionCalls: [],
    a2aCalls: [],
    piiTokens: {},
    compensations: [],
  };
  const services: FrameServices = {
    reportUsage: (record: UsageRecord): void => {
      reported.usage.push(countedServiceSpend(limits, node, path, record));
    },
    tally: (record, isLate) => countedServiceSpend(limits, node, path, record, isLate),
    recordChild: (record: EndedChildRecord): void => {
      reported.children.push(record);
    },
    recordActionCall: (record: ActionCallRecord): void => {
      reported.actionCalls.push(record);
    },
    recordA2ACall: (record: A2ACallRecord): void => {
      reported.a2aCalls.push(record);
    },
    keepPiiTokens: (tokens: PiiTokenMap): void => {
      reported.piiTokens = { ...reported.piiTokens, ...tokens };
    },
    keepCompensations: (entries: readonly CompensationEntry[]): void => {
      reported.compensations.push(...entries);
    },
    ...budgetServicesOf(limits),
  };
  return { reported, services };
}

/**
 * A question role's step (#659), its runner loaded with its first visit: the root import stays
 * lean (#205), and a workflow without questions never loads it.
 */
export function lazyQuestionRunner(
  node: RuntimeNode,
  deps: GraphDeps<string>,
  budgets: BudgetMeter,
): NodeRunner {
  let loaded: Promise<NodeRunner> | undefined;
  return async (state, config) => {
    loaded ??= lazyLoad(import("./runners/question.js")).then((found) =>
      found.questionRunner(node, deps, budgets),
    );
    return (await loaded)(state, config);
  };
}
