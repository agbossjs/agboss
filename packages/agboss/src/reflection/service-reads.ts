import { parsedStoredJson } from "../core/stored-json.js";
import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import type {
  ReflectionAnomalySample,
  ReflectionRollupBucket,
  ReflectionScope,
} from "../infrastructure/reflection-rollup-types.js";
import { ADVICE } from "./hotspot-advice.js";
import {
  hotspotsOf,
  type HotspotReport,
  type HotspotThresholds,
  type ReflectionHotspot,
} from "./hotspot-detector.js";
import type {
  ReflectionAllTenantsRequest,
  ReflectionAnomalyEntry,
  ReflectionAnomalyRequest,
  ReflectionSampleReport,
  ReflectionSampleRequest,
  ReflectionSummary,
  ReflectionSummaryRequest,
  ReflectionWindowRequest,
} from "./service.js";
import {
  percentilesOf,
  totalOf,
  workflowsOf,
  workflowSummaryOf,
  type WorkflowSummary,
} from "./summary.js";

/** What the `ReflectionService` answers from the rollup store (#1664), apart from it so that the root loads none of it. */

/** The slices a summary reads: the ones asked for; naming an experiment or a variant is asking for the canaries. */
const scopeOf = (request: ReflectionWindowRequest): ReflectionScope =>
  request.scope ??
  (request.experimentId === undefined && request.variantId === undefined
    ? "primary"
    : "include-canaries");

const entryOf = (sample: ReflectionAnomalySample): ReflectionAnomalyEntry => ({
  tenantId: sample.tenantId,
  anomalyId: sample.anomalyId,
  executionId: sample.executionId,
  threadId: sample.threadId,
  workflow: sample.workflow,
  buildId: sample.buildId,
  profile: sample.profile,
  experimentId: sample.experimentId,
  variantId: sample.variantId,
  isShadowDryRun: sample.isShadowDryRun === true,
  bucketKind: sample.bucketKind,
  recordedAt: sample.recordedAt,
  primaryNode: sample.primaryNode,
  errorCode: sample.errorCode,
  spinPattern: sample.spinPattern,
  spendMicros: sample.spendMicros,
  durationMs: sample.durationMs,
});

/** The samples read per kind of a workflow — a ring's most, so all of them — and the runs a hotspot names. */
const RING_AT_MOST = 200;
const RUNS_NAMED = 5;

/** Whether `sample` is one of the slice and the window `request` covers; the store filtered the scope. */
const isOf = (request: ReflectionSummaryRequest, sample: ReflectionAnomalySample): boolean =>
  (["buildId", "experimentId", "variantId"] as const).every(
    (field) => request[field] === undefined || request[field] === sample[field],
  ) &&
  (request.untilMs === undefined || sample.recordedAt.getTime() < request.untilMs);

/** The totals and the workflows of the buckets `request` selects; the service has checked whose they are. */
export async function summaryIn(
  store: ReflectionRollupRepository,
  request: ReflectionSummaryRequest | ReflectionAllTenantsRequest,
): Promise<ReflectionSummary> {
  const scope = scopeOf(request);
  const buckets = await store.queryBuckets({ ...request, scope });
  const totals = totalOf(buckets);
  return {
    window: { sinceMs: request.sinceMs, untilMs: request.untilMs },
    scope,
    totals,
    durationMs: percentilesOf(totals.durationBuckets),
    queueWaitMs: percentilesOf(totals.queueWaitBuckets),
    errorCodeCounts: totals.errorCodeCounts,
    workflows: workflowsOf(buckets),
  };
}

/** The newest runs the reservoir kept of `hotspot`'s kind and node. */
async function runsOf(
  store: ReflectionRollupRepository,
  { kind, workflow, node }: ReflectionHotspot,
  request: ReflectionSummaryRequest,
): Promise<readonly string[]> {
  const bucketKind = ADVICE[kind].samples;
  if (bucketKind === undefined) return [];
  const samples = await store.listAnomalies({
    tenantId: request.tenantId,
    workflow,
    bucketKind,
    sinceMs: request.sinceMs,
    scope: scopeOf(request),
    experimentId: request.experimentId,
    variantId: request.variantId,
    limit: RING_AT_MOST,
  });
  return samples
    .filter((sample) => isOf(request, sample))
    .filter((sample) => node === undefined || sample.primaryNode === node)
    .slice(0, RUNS_NAMED)
    .map((sample) => sample.executionId);
}

/** The window of the same length before the one asked for; nothing when that one has no start or holds nothing. */
async function earlierOf(
  store: ReflectionRollupRepository,
  request: ReflectionSummaryRequest & { readonly scope: ReflectionScope },
  buckets: readonly ReflectionRollupBucket[],
): Promise<readonly WorkflowSummary[]> {
  const { sinceMs } = request;
  if (sinceMs === undefined || buckets.length === 0) return [];
  const lastMs = buckets.reduce(
    (last, one) => Math.max(last, one.bucketStartMs + one.bucketWidthMs),
    sinceMs,
  );
  const lengthMs = (request.untilMs ?? lastMs) - sinceMs;
  const earlier = { ...request, sinceMs: sinceMs - lengthMs, untilMs: sinceMs };
  return workflowsOf(await store.queryBuckets(earlier));
}

/** The hotspots of the window `request` selects, the most severe first, each with the runs that show it, and what the window could tell. */
export async function hotspotsIn(
  store: ReflectionRollupRepository,
  request: ReflectionSummaryRequest,
  thresholds: Partial<HotspotThresholds>,
): Promise<HotspotReport> {
  const scoped = { ...request, scope: scopeOf(request) };
  const buckets = await store.queryBuckets(scoped);
  const found = workflowsOf(buckets);
  const { workflow } = request;
  const isSeen = workflow === undefined || found.length > 0;
  const workflows = isSeen ? found : [workflowSummaryOf(workflow, [])];
  const report = hotspotsOf(workflows, thresholds, await earlierOf(store, scoped, buckets));
  const hotspots: ReflectionHotspot[] = [];
  for (const hotspot of report.hotspots)
    hotspots.push({
      ...hotspot,
      buildId: request.buildId,
      sampleExecutionIds: await runsOf(store, hotspot, request),
    });
  return { hotspots, workflows: report.workflows };
}

/** The samples `request` selects, newest first, their structure and preview left out. */
export async function anomaliesIn(
  store: ReflectionRollupRepository,
  request: ReflectionAnomalyRequest,
): Promise<readonly ReflectionAnomalyEntry[]> {
  const samples = await store.listAnomalies(request);
  return samples.map(entryOf);
}

/** The newest sample of an execution with the structure of its run. */
export async function sampleIn(
  store: ReflectionRollupRepository,
  request: ReflectionSampleRequest,
): Promise<ReflectionSampleReport | undefined> {
  const sample = await store.findAnomalyByExecutionId(request.tenantId, request.executionId);
  if (sample === undefined) return undefined;
  return {
    ...entryOf(sample),
    structure: parsedStoredJson({
      what: "reflection anomaly sample",
      text: sample.structuralSummaryJson,
      ids: { execution: sample.executionId },
    }),
  };
}
