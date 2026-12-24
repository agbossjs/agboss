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
  /** The runs a cost hotspot and the visits a latency hotspot need. Default 10. */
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
  /** Tool spins per visit: `critical` from 0.05, `high` from 0.01 or from `spinCount` (3) spins. */
  readonly spinRateCritical: number;
  readonly spinRate: number;
  readonly spinCount: number;
  /** Visits that hit the limit, per visit. Default 0.1. */
  readonly visitsLimitRate: number;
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
  minRuns: 10,
  costShare: 0.4,
  costShareHigh: 0.7,
  costShareHighWithRetries: 0.5,
  costRetryRate: 0.15,
  latencyP95Ms: 15_000,
  latencyShare: 0.5,
  latencyFloorMs: 1000,
  latencyShareHigh: 0.75,
  latencyFloorHighMs: 2500,
  spinRateCritical: 0.05,
  spinRate: 0.01,
  spinCount: 3,
  visitsLimitRate: 0.1,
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

type NodeRule = (
  node: NodeSummary,
  workflow: WorkflowSummary,
  limits: HotspotThresholds,
) => HotspotFinding | undefined;

const ratio = (part: number, whole: number): number => (whole > 0 ? part / whole : 0);

const toolSpin: NodeRule = ({ toolSpins, visits }, _workflow, limits) => {
  const spinRate = ratio(toolSpins, visits);
  if (toolSpins === 0 || (spinRate < limits.spinRate && toolSpins < limits.spinCount))
    return undefined;
  return {
    severity: spinRate >= limits.spinRateCritical ? "critical" : "high",
    metrics: { toolSpins, visits, spinRate },
    impact: spinRate,
  };
};

const saturation: NodeRule = ({ maxVisitsHits, judgeRetries, visits }, _workflow, limits) => {
  const hitRate = ratio(maxVisitsHits, visits);
  const retriesPerVisit = ratio(judgeRetries, visits);
  const isHit = maxVisitsHits > 0 && hitRate >= limits.visitsLimitRate;
  const isRetried = judgeRetries > 0 && retriesPerVisit >= limits.judgeRetriesPerVisit;
  if (!isHit && !isRetried) return undefined;
  return {
    severity: "high",
    metrics: { maxVisitsHits, judgeRetries, visits, hitRate, retriesPerVisit },
    impact: Math.max(hitRate, retriesPerVisit),
  };
};

const costPareto: NodeRule = ({ spendMicros, judgeRetries, visits }, { totals }, limits) => {
  const spendShare = ratio(spendMicros, totals.totalSpendMicros);
  if (spendMicros === 0 || totals.totalRuns < limits.minRuns || spendShare < limits.costShare)
    return undefined;
  const retryRate = ratio(judgeRetries, visits);
  const isRetried =
    spendShare >= limits.costShareHighWithRetries && retryRate >= limits.costRetryRate;
  return {
    severity: spendShare >= limits.costShareHigh || isRetried ? "high" : "medium",
    metrics: { spendMicros, spendShare, visits, retryRate },
    impact: spendShare,
  };
};

const latency: NodeRule = ({ latencyMs, visits }, workflow, limits) => {
  const nodeP95Ms = latencyMs.p95;
  const workflowP95Ms = workflow.durationMs.p95;
  const share = ratio(nodeP95Ms, workflowP95Ms);
  const isSlow = nodeP95Ms >= limits.latencyP95Ms;
  const reaches = (part: number, floorMs: number): boolean =>
    workflowP95Ms > 0 && share >= part && nodeP95Ms >= floorMs;
  if (visits < limits.minRuns || !(isSlow || reaches(limits.latencyShare, limits.latencyFloorMs)))
    return undefined;
  const isHigh = isSlow || reaches(limits.latencyShareHigh, limits.latencyFloorHighMs);
  return {
    severity: isHigh ? "high" : "medium",
    metrics: { nodeP95Ms, workflowP95Ms, visits, share },
    impact: nodeP95Ms,
  };
};

const cacheMiss: NodeRule = ({ inputTokens, cachedInputTokens }, _workflow, limits) => {
  const cachedShare = ratio(cachedInputTokens, inputTokens);
  if (inputTokens < limits.cacheInputTokens || cachedShare >= limits.cachedShare) return undefined;
  return {
    severity: "medium",
    metrics: { inputTokens, cachedInputTokens, cachedShare },
    impact: inputTokens - cachedInputTokens,
  };
};

const abandonedPause: NodeRule = ({ pauseOpened, pauseExpiredOrAbandoned }, _workflow, limits) => {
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
