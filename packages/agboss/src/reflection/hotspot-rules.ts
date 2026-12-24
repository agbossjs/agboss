import type { NodeSummary, WorkflowSummary } from "./summary.js";

/** When a node of a workflow is a hotspot (#1664): seven deterministic rules over the rollups' counters, no model call. */

/** What a hotspot is about. */
export type HotspotKind =
  | "judge-human-drift"
  | "tool-spin-hotspot"
  | "cycle-max-visits-saturation"
  | "cost-pareto-hotspot"
  | "latency-bottleneck"
  | "prompt-cache-miss"
  | "abandoned-pause-hotspot";

export type HotspotSeverity = "critical" | "high" | "medium";

/** The numbers a hotspot starts at; each one given to `detectHotspots` replaces its default. */
export interface HotspotThresholds {
  /** The finished runs of the workflow — and for a latency the node's visits — any rule but the judge's needs. Default 20. */
  readonly minRuns: number;
  /** A node's share of the workflow's spend: a hotspot from 0.4, `high` from 0.7. */
  readonly costShare: number;
  readonly costShareHigh: number;
  /** `high` already from this share (0.5) when the judge's retries per visit reach `costRetryRate` (0.15). */
  readonly costShareHighWithRetries: number;
  readonly costRetryRate: number;
  /** A node's p95 that is a `high` hotspot whatever the workflow's. Default 15 000 ms. */
  readonly latencyP95Ms: number;
  /** A node's p95 over its workflow's (0.5) with at least `latencyFloorMs` (1 000 ms). */
  readonly latencyShare: number;
  readonly latencyFloorMs: number;
  /** `high` from this share (0.75) with at least `latencyFloorHighMs` (2 500 ms). */
  readonly latencyShareHigh: number;
  readonly latencyFloorHighMs: number;
  /** How many times its own earlier window a node with no other to compare with costs a visit, or takes: 1.5, `high` from 2. */
  readonly growth: number;
  readonly growthHigh: number;
  /** The runs a tool spin or a saturated cycle ended at the node, of all runs: a hotspot from 0.05, `high` from 0.2. */
  readonly affectedRate: number;
  readonly affectedRateHigh: number;
  /** The judge's retries per visit. Default 1. */
  readonly judgeRetriesPerVisit: number;
  /** The input tokens (50 000) of which under `cachedShare` (0.25) came from the cache. */
  readonly cacheInputTokens: number;
  readonly cachedShare: number;
  /** The pauses opened (10) of which `pauseAbandonedRate` (0.25) expired or were abandoned. */
  readonly pausesOpened: number;
  readonly pauseAbandonedRate: number;
}

/** The defaults. */
export const HOTSPOT_THRESHOLDS: HotspotThresholds = Object.freeze({
  minRuns: 20,
  costShare: 0.4,
  costShareHigh: 0.7,
  costShareHighWithRetries: 0.5,
  costRetryRate: 0.15,
  latencyP95Ms: 15_000,
  latencyShare: 0.5,
  latencyFloorMs: 1000,
  latencyShareHigh: 0.75,
  latencyFloorHighMs: 2500,
  growth: 1.5,
  growthHigh: 2,
  affectedRate: 0.05,
  affectedRateHigh: 0.2,
  judgeRetriesPerVisit: 1,
  cacheInputTokens: 50_000,
  cachedShare: 0.25,
  pausesOpened: 10,
  pauseAbandonedRate: 0.25,
});

/** What a rule found: how bad, the numbers it read, and the one its kind is ranked by. */
export interface HotspotFinding {
  readonly severity: HotspotSeverity;
  readonly metrics: Readonly<Record<string, number>>;
  readonly impact: number;
}

/** What a rule judges: a node, its workflow, and the same node in the window before (absent when that one had too few runs). */
export interface JudgedNode {
  readonly node: NodeSummary;
  readonly workflow: WorkflowSummary;
  readonly earlier: NodeSummary | undefined;
}

type NodeRule = (judged: JudgedNode, limits: HotspotThresholds) => HotspotFinding | undefined;

const ratio = (part: number, whole: number): number => (whole > 0 ? part / whole : 0);

/** How bad a number is that is a hotspot from one bound and a high one from the next; `undefined` below both. */
function gradeOf(value: number, from: number, highFrom: number): "high" | "medium" | undefined {
  if (value <= 0) return undefined;
  if (value >= highFrom) return "high";
  return value >= from ? "medium" : undefined;
}

const toolSpin: NodeRule = ({ node: { toolSpins, visits }, workflow }, limits) => {
  const { totalRuns } = workflow.totals;
  const affectedRate = ratio(toolSpins, totalRuns);
  const severity = gradeOf(affectedRate, limits.affectedRate, limits.affectedRateHigh);
  if (severity === undefined) return undefined;
  return {
    severity,
    metrics: { toolSpins, visits, totalRuns, affectedRate },
    impact: affectedRate,
  };
};

const saturation: NodeRule = ({ node, workflow }, limits) => {
  const { maxVisitsHits, judgeRetries, visits } = node;
  const { totalRuns } = workflow.totals;
  const affectedRate = ratio(maxVisitsHits, totalRuns);
  const retriesPerVisit = ratio(judgeRetries, visits);
  const isRetried = judgeRetries > 0 && retriesPerVisit >= limits.judgeRetriesPerVisit;
  const severity =
    gradeOf(affectedRate, limits.affectedRate, limits.affectedRateHigh) ??
    (isRetried ? "medium" : undefined);
  if (severity === undefined) return undefined;
  return {
    severity,
    metrics: { maxVisitsHits, judgeRetries, visits, totalRuns, affectedRate, retriesPerVisit },
    impact: Math.max(affectedRate, retriesPerVisit),
  };
};

/** Whether the workflow has another node to compare a share with: alone, a node's share is always all of it. */
const isComparable = (workflow: WorkflowSummary, counts: (node: NodeSummary) => boolean): boolean =>
  Object.values(workflow.nodes).filter(counts).length > 1;

/** A node alone in its workflow, held to its own earlier window. */
function grownOf(
  now: number,
  before: number | undefined,
  limits: HotspotThresholds,
): { readonly severity: "high" | "medium"; readonly growth: number } | undefined {
  const growth = ratio(now, before ?? 0);
  const severity = gradeOf(growth, limits.growth, limits.growthHigh);
  return severity === undefined ? undefined : { severity, growth };
}

/** The spend a visit of the workflow's only paid node, held to its own earlier window. */
const costGrowth: NodeRule = ({ node: { spendMicros, visits }, earlier }, limits) => {
  const spendPerVisit = ratio(spendMicros, visits);
  const before = earlier && ratio(earlier.spendMicros, earlier.visits);
  const grown = grownOf(spendPerVisit, before, limits);
  if (grown === undefined) return undefined;
  const { severity, growth } = grown;
  return { severity, metrics: { spendMicros, spendPerVisit, visits, growth }, impact: growth };
};

const costShare: NodeRule = ({ node, workflow }, limits) => {
  const { spendMicros, judgeRetries, visits } = node;
  const spendShare = ratio(spendMicros, workflow.totals.totalSpendMicros);
  if (spendMicros === 0 || spendShare < limits.costShare) return undefined;
  const retryRate = ratio(judgeRetries, visits);
  const isRetried =
    spendShare >= limits.costShareHighWithRetries && retryRate >= limits.costRetryRate;
  return {
    severity: spendShare >= limits.costShareHigh || isRetried ? "high" : "medium",
    metrics: { spendMicros, spendShare, visits, retryRate },
    impact: spendShare,
  };
};

const costPareto: NodeRule = (judged, limits) =>
  isComparable(judged.workflow, (one) => one.spendMicros > 0)
    ? costShare(judged, limits)
    : costGrowth(judged, limits);

/** How bad the node's p95 is beside its workflow's. */
function shareGradeOf(
  nodeP95Ms: number,
  share: number,
  limits: HotspotThresholds,
): "high" | "medium" | undefined {
  if (share >= limits.latencyShareHigh && nodeP95Ms >= limits.latencyFloorHighMs) return "high";
  return share >= limits.latencyShare && nodeP95Ms >= limits.latencyFloorMs ? "medium" : undefined;
}

const latency: NodeRule = ({ node, workflow, earlier }, limits) => {
  const { visits, latencyMs } = node;
  if (visits < limits.minRuns) return undefined;
  const nodeP95Ms = latencyMs.p95;
  const workflowP95Ms = workflow.durationMs.p95;
  const share = ratio(nodeP95Ms, workflowP95Ms);
  const isCompared = isComparable(workflow, (one) => one.visits >= limits.minRuns);
  const grown =
    isCompared || nodeP95Ms < limits.latencyFloorMs
      ? undefined
      : grownOf(nodeP95Ms, earlier?.latencyMs.p95, limits);
  const relative = isCompared ? shareGradeOf(nodeP95Ms, share, limits) : grown?.severity;
  const severity = nodeP95Ms >= limits.latencyP95Ms ? "high" : relative;
  if (severity === undefined) return undefined;
  return {
    severity,
    metrics: { nodeP95Ms, workflowP95Ms, visits, share, ...(grown && { growth: grown.growth }) },
    impact: nodeP95Ms,
  };
};

const cacheMiss: NodeRule = ({ node: { inputTokens, cachedInputTokens } }, limits) => {
  const cachedShare = ratio(cachedInputTokens, inputTokens);
  if (inputTokens === 0 || inputTokens < limits.cacheInputTokens) return undefined;
  if (cachedShare >= limits.cachedShare) return undefined;
  return {
    severity: "medium",
    metrics: { inputTokens, cachedInputTokens, cachedShare },
    impact: inputTokens - cachedInputTokens,
  };
};

const abandonedPause: NodeRule = ({ node: { pauseOpened, pauseExpiredOrAbandoned } }, limits) => {
  const abandonedRate = ratio(pauseExpiredOrAbandoned, pauseOpened);
  if (pauseOpened < limits.pausesOpened || abandonedRate < limits.pauseAbandonedRate)
    return undefined;
  return {
    severity: "high",
    metrics: { pauseOpened, pauseExpiredOrAbandoned, abandonedRate },
    impact: abandonedRate,
  };
};

/** Every node rule by its kind, in the order kinds of one severity are ranked. */
export const NODE_RULES: readonly (readonly [HotspotKind, NodeRule])[] = [
  ["tool-spin-hotspot", toolSpin],
  ["cycle-max-visits-saturation", saturation],
  ["abandoned-pause-hotspot", abandonedPause],
  ["cost-pareto-hotspot", costPareto],
  ["latency-bottleneck", latency],
  ["prompt-cache-miss", cacheMiss],
];
