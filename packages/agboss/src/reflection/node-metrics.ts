import type { ErrorRecord } from "../core/error-record.js";
import { addedNode, NO_NODE } from "../infrastructure/reflection-rollup-merge.js";
import type { NodeRollupMetrics } from "../infrastructure/reflection-rollup-types.js";
import { latencyBucketsOf } from "./histogram.js";
import { nameOf } from "./names.js";
import type { ReflectedStep } from "./run-facts.js";
import { blocksOf, visitJudgingOf } from "./verdicts.js";

/** What each node of a run counted: its visits, retries, errors, tokens, spend and latency (#1664). */

/** The code of the limit a node's visits ran into, and of a spinning tool loop. */
export const MAX_VISITS_CODE = "limit.visits";
export const TOOL_SPIN_CODE = "limit.tool-spin";

/** Whether `error` is, or descends from, the error `code`. */
export const isCode = (error: ErrorRecord | undefined, code: string): boolean =>
  error !== undefined && (error.code === code || error.lineage.includes(code));

/** A step's duration in ms (a text that is no time reads as 0). */
export const stepMsOf = (step: ReflectedStep): number =>
  Date.parse(step.endedAt) - Date.parse(step.startedAt) || 0;

const micros = (usd: number): number => Math.round(usd * 1_000_000);

/** One visit as a node's metrics. */
function visitOf(step: ReflectedStep): NodeRollupMetrics {
  const judging = visitJudgingOf(step);
  return {
    ...NO_NODE,
    visits: 1,
    errors: step.error === undefined ? 0 : 1,
    judgeRetries: judging?.retries ?? 0,
    judgeFailures: judging?.hasFailed === true ? 1 : 0,
    maxVisitsHits: isCode(step.error, MAX_VISITS_CODE) ? 1 : 0,
    toolSpins: isCode(step.error, TOOL_SPIN_CODE) ? 1 : 0,
    guardrailBlocks: blocksOf(step).length,
    inputTokens: step.spend.inputTokens,
    cachedInputTokens: step.spend.cacheReadTokens,
    outputTokens: step.spend.outputTokens,
    spendMicros: micros(step.spend.totalUsd),
    latencyBuckets: latencyBucketsOf(stepMsOf(step)),
  };
}

/** The nodes of a run by name, or the first name no store may key by. */
export function nodesOf(
  steps: readonly ReflectedStep[],
): { readonly nodes: Record<string, NodeRollupMetrics> } | { readonly refused: string } {
  const nodes = new Map<string, NodeRollupMetrics>();
  for (const step of steps) {
    const name = nameOf(step.step.nodeId);
    if (name === undefined) return { refused: "a node has a name no rollup may key by" };
    nodes.set(name, addedNode(nodes.get(name) ?? NO_NODE, visitOf(step)));
  }
  return { nodes: Object.fromEntries(nodes) };
}
