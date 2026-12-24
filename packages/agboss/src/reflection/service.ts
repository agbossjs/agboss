import { parsedStoredJson } from "../core/stored-json.js";
import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import type {
  AnomalyBucketKind,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionRollupBucket,
  ReflectionScope,
} from "../infrastructure/reflection-rollup-types.js";
import {
  hotspotsOf,
  type HotspotReport,
  type HotspotThresholds,
  type ReflectionHotspot,
} from "./hotspot-detector.js";
import { ADVICE } from "./hotspot-advice.js";
import {
  percentilesOf,
  totalOf,
  workflowsOf,
  workflowSummaryOf,
  type Percentiles,
  type WorkflowSummary,
} from "./summary.js";

export type {
  HotspotEvidence,
  HotspotReport,
  HotspotThresholds,
  ReflectionHotspot,
} from "./hotspot-detector.js";
export type { NodeSummary, Percentiles, WorkflowSummary } from "./summary.js";

/** The read side of the reflection rollups (#1664): `$0`, no model call, no text of a person. */

/** What a summary covers. */
export interface ReflectionSummaryRequest {
  readonly tenantId: string;
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
  readonly workflow?: string | undefined;
  readonly buildId?: string | undefined;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  /** Default: the primary baseline, or — with an `experimentId` or a `variantId` — the live canary slices too. */
  readonly scope?: ReflectionScope | undefined;
}

/** The summary of a window. */
export interface ReflectionSummary {
  readonly window: { readonly sinceMs?: number | undefined; readonly untilMs?: number | undefined };
  readonly scope: ReflectionScope;
  readonly totals: ReflectionBucketMetrics;
  readonly durationMs: Percentiles;
  readonly queueWaitMs: Percentiles;
  readonly errorCodeCounts: Readonly<Record<string, number>>;
  readonly workflows: readonly WorkflowSummary[];
}

/** What a list of samples covers. */
export interface ReflectionAnomalyRequest {
  readonly tenantId: string;
  readonly workflow?: string | undefined;
  readonly bucketKind?: AnomalyBucketKind | undefined;
  readonly sinceMs?: number | undefined;
  /** Default `"primary"`: no canary's and no shadow dry run's sample. */
  readonly scope?: ReflectionScope | undefined;
  readonly limit: number;
}

/** A sample as the service tells it: its identity and its numbers, never its structure's text, its preview or its thread's owner (often an e-mail address). */
export type ReflectionAnomalyEntry = Omit<
  ReflectionAnomalySample,
  "structuralSummaryJson" | "maskedPreviewPayload" | "expiresAt" | "ownerId"
>;

/** One sample with the structure of its run (names, a status, codes). */
export interface ReflectionSampleReport extends ReflectionAnomalyEntry {
  readonly structure: unknown;
}

/** The slices a summary reads: the ones asked for; naming an experiment or a variant is asking for the canaries. */
const scopeOf = (request: ReflectionSummaryRequest): ReflectionScope =>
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

/** Reads the rollups: injectable in a reflection workflow's `deps` (#1664). */
export class ReflectionService {
  constructor(private readonly store: ReflectionRollupRepository) {}

  /** The totals and the workflows of the buckets a request selects. */
  async summarize(request: ReflectionSummaryRequest): Promise<ReflectionSummary> {
    const scope = scopeOf(request);
    const buckets = await this.store.queryBuckets({ ...request, scope });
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

  /**
   * The hotspots of the window, the most severe first: deterministic rules over the counters, no model call. A threshold
   * given replaces its default ({@link HotspotThresholds}). `workflows` tells which had too few runs to be judged: no hotspot
   * there is `insufficient-data`, not health. With a `sinceMs`, the window of the same length before it is read as well.
   */
  async detectHotspots(
    request: ReflectionSummaryRequest,
    thresholds: Partial<HotspotThresholds> = {},
  ): Promise<HotspotReport> {
    const scope = scopeOf(request);
    const buckets = await this.store.queryBuckets({ ...request, scope });
    const found = workflowsOf(buckets);
    const { workflow } = request;
    const isSeen = workflow === undefined || found.length > 0;
    const workflows = isSeen ? found : [workflowSummaryOf(workflow, [])];
    const earlier = await this.#earlierOf({ ...request, scope }, buckets);
    const report = hotspotsOf(workflows, thresholds, earlier);
    const hotspots: ReflectionHotspot[] = [];
    for (const hotspot of report.hotspots)
      hotspots.push({
        ...hotspot,
        buildId: request.buildId,
        sampleExecutionIds: await this.#runsOf(hotspot, request),
      });
    return { hotspots, workflows: report.workflows };
  }

  /** The window of the same length before the one asked for; nothing when that one has no start or holds nothing. */
  async #earlierOf(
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
    return workflowsOf(await this.store.queryBuckets(earlier));
  }

  /** The newest runs the reservoir kept of `hotspot`'s kind and node. */
  async #runsOf(
    { kind, workflow, node }: ReflectionHotspot,
    request: ReflectionSummaryRequest,
  ): Promise<readonly string[]> {
    const bucketKind = ADVICE[kind].samples;
    if (bucketKind === undefined) return [];
    const samples = await this.store.listAnomalies({
      tenantId: request.tenantId,
      workflow,
      bucketKind,
      sinceMs: request.sinceMs,
      scope: scopeOf(request),
      limit: RING_AT_MOST,
    });
    return samples
      .filter((sample) => isOf(request, sample))
      .filter((sample) => node === undefined || sample.primaryNode === node)
      .slice(0, RUNS_NAMED)
      .map((sample) => sample.executionId);
  }

  /** The samples a request selects, newest first. */
  async listAnomalies(
    request: ReflectionAnomalyRequest,
  ): Promise<readonly ReflectionAnomalyEntry[]> {
    const samples = await this.store.listAnomalies(request);
    return samples.map(entryOf);
  }

  /** The newest sample of an execution with the structure of its run; no preview, no text. */
  async getSample(request: {
    readonly tenantId: string;
    readonly executionId: string;
  }): Promise<ReflectionSampleReport | undefined> {
    const sample = await this.store.findAnomalyByExecutionId(request.tenantId, request.executionId);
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
}
