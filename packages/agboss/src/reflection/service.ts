import { checkedTenant, TenantOperation } from "../app/tenant-gate.js";
import { Injectable } from "../components/decorators.js";
import { invalidDto } from "../dto/errors.js";
import { checkedTenantId } from "../flow/context/context-values.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import type {
  AnomalyBucketKind,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionScope,
} from "../infrastructure/reflection-rollup-types.js";
import type { HotspotReport, HotspotThresholds } from "./hotspot-detector.js";
import type * as Reads from "./service-reads.js";
import type { Percentiles, WorkflowSummary } from "./summary.js";

export type {
  HotspotEvidence,
  HotspotReport,
  HotspotThresholds,
  ReflectionHotspot,
} from "./hotspot-detector.js";
export type { NodeSummary, Percentiles, WorkflowSummary } from "./summary.js";

/** The read side of the reflection rollups (#1664): `$0`, no model call, no text of a person. */

/** The runs a summary covers. */
export interface ReflectionWindowRequest {
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
  readonly workflow?: string | undefined;
  readonly buildId?: string | undefined;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  /** Default: the primary baseline, or — with an `experimentId` or a `variantId` — the live canary slices too. */
  readonly scope?: ReflectionScope | undefined;
}

/** What a summary covers: one tenant's runs. */
export interface ReflectionSummaryRequest extends ReflectionWindowRequest {
  readonly tenantId: string;
}

/** The runs of every tenant, added up: an operator's view across tenants, never what a tenant is shown. */
export interface ReflectionAllTenantsRequest extends ReflectionWindowRequest {
  readonly allTenants: true;
  readonly tenantId?: undefined;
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

/** The execution a sample is read of. */
export interface ReflectionSampleRequest {
  readonly tenantId: string;
  readonly executionId: string;
}

const loadedReads = (): Promise<typeof Reads> => lazyLoad(import("./service-reads.js"));

/**
 * The reads, loaded on the first one, for a request that names its tenant: a JS caller that names none is refused
 * (`validation.tenant-required`) — the store reads every tenant's buckets for a filter without one.
 */
async function readsFor({ tenantId }: { readonly tenantId?: string | undefined }) {
  checkedTenant(true, TenantOperation.Reflection, tenantId);
  if (tenantId !== undefined) checkedTenantId(tenantId);
  return loadedReads();
}

/** Whether a request asks for every tenant's runs: `allTenants: true`, and no tenant beside it. */
function isOfAllTenants(request: { readonly tenantId?: unknown; readonly allTenants?: unknown }) {
  if (request.allTenants !== true) return false;
  if (request.tenantId === undefined) return true;
  throw invalidDto({
    dto: "ReflectionAllTenantsRequest",
    issues: [{ path: "allTenants", reason: "allTenants and tenantId exclude each other" }],
  });
}

/**
 * Reads the reflection rollups of the application (#1664): `deps: [ReflectionService]` in an `@Action` or a service — no
 * provider to list — or `app.reflection`. Each read is of one tenant; only `summarize` also adds up every tenant's runs.
 */
@Injectable({ deps: [ReflectionRollupRepository], effect: "reads" })
export class ReflectionService {
  /** @internal The container injects the application's rollup store: left out of the declarations. */
  constructor(private readonly store: ReflectionRollupRepository) {}

  /** The totals and the workflows of the buckets a request selects, one tenant's or — with `allTenants: true` — everyone's. */
  async summarize(
    request: ReflectionSummaryRequest | ReflectionAllTenantsRequest,
  ): Promise<ReflectionSummary> {
    const reads = await (isOfAllTenants(request) ? loadedReads() : readsFor(request));
    return reads.summaryIn(this.store, request);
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
    return (await readsFor(request)).hotspotsIn(this.store, request, thresholds);
  }

  /** The samples a request selects, newest first. */
  async listAnomalies(
    request: ReflectionAnomalyRequest,
  ): Promise<readonly ReflectionAnomalyEntry[]> {
    return (await readsFor(request)).anomaliesIn(this.store, request);
  }

  /** The newest sample of an execution with the structure of its run; no preview, no text. */
  async getSample(request: ReflectionSampleRequest): Promise<ReflectionSampleReport | undefined> {
    return (await readsFor(request)).sampleIn(this.store, request);
  }
}

/** The reads of {@link ReflectionService}, as `app.reflection` gives them. */
export type ReflectionReads = Pick<ReflectionService, keyof ReflectionService>;
