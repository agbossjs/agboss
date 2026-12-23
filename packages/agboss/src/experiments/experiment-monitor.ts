import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import { guardrailsOf } from "./defaults.js";
import {
  evaluateVariants,
  isStale,
  type VariantObservation,
  type VariantVerdict,
} from "./evaluator.js";
import type { ExperimentService } from "./experiment-service.js";
import type { ObservedHour } from "./observation.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import { ExperimentMode, PromotionMode } from "./types.js";

export interface ExperimentMonitorDeps {
  readonly repository: ExperimentRepository;
  readonly service: ExperimentService;
  readonly now: () => Date;
  /** The arm's runs by hour from the reflection rollups (#1664): `"control"` or a variant id; the hours of one arm merged. */
  readonly readHours: (experimentId: string, arm: string) => Promise<readonly ObservedHour[]>;
  /** Whether a worker of the build beat its liveness row lately (`BuildSplit`). */
  readonly hasLiveWorker: (buildId: string) => Promise<boolean>;
}

/** What one pass did. */
export interface MonitorReport {
  readonly aborted: readonly {
    experimentId: string;
    variantId: string;
    reasons: readonly string[];
  }[];
  readonly ready: readonly { experimentId: string; variantId: string }[];
  readonly promoted: readonly { experimentId: string; variantId: string }[];
  /** Experiments past `maxDuration`: flagged, never ended by it. */
  readonly stale: readonly string[];
}

/** The most active experiments one pass reads. */
const LISTED = 200;

const isOpen = (variant: ExperimentVariantRecord): boolean =>
  variant.status === "active" || variant.status === "ready-to-promote";

/**
 * The always-on rollback of online experiments (#1665 AC4): each pass evaluates every variant of every active experiment
 * against control and aborts, alone, the variant that crossed a guardrail or whose build has had no live worker for
 * `targetBuildOfflineGrace` — its queued roots go back to control, its siblings run on. A variant that is fit to promote is
 * marked `ready-to-promote` (`ManualGate`) or promoted (`AutoProgressive`); a shadow variant is never promoted.
 */
export class ExperimentMonitor {
  /** When a build was first seen without a live worker, by `"experiment/variant"`: this instance's own sight, forgotten when a worker beats. */
  readonly #offlineSince = new Map<string, number>();

  constructor(private readonly deps: ExperimentMonitorDeps) {}

  async tick(): Promise<MonitorReport> {
    const report = { aborted: [], ready: [], promoted: [], stale: [] } as {
      aborted: MonitorReport["aborted"][number][];
      ready: MonitorReport["ready"][number][];
      promoted: MonitorReport["promoted"][number][];
      stale: string[];
    };
    const records = await this.deps.repository.list({ status: "active", limit: LISTED });
    for (const record of records) {
      if (isStale(record, this.deps.now().getTime())) report.stale.push(record.experimentId);
      const offline = await this.#offlineOf(record);
      for (const variantId of offline) {
        await this.deps.service.abortVariant(record.experimentId, variantId, "guardrail");
        report.aborted.push({
          experimentId: record.experimentId,
          variantId,
          reasons: ["offline_build"],
        });
      }
      await this.#judged(record, new Set(offline), report);
    }
    return report;
  }

  /** The variants of a build split whose build has had no live worker for the grace. */
  async #offlineOf(record: ExperimentRecord): Promise<string[]> {
    if (record.mode !== ExperimentMode.BuildSplit) return [];
    const grace = guardrailsOf(record.guardrails ?? {}).targetBuildOfflineGrace;
    const now = this.deps.now().getTime();
    const gone: string[] = [];
    for (const variant of record.variants.filter(isOpen)) {
      const key = `${record.experimentId}/${variant.variantId}`;
      if (variant.buildId === undefined || (await this.deps.hasLiveWorker(variant.buildId))) {
        this.#offlineSince.delete(key);
        continue;
      }
      const since = this.#offlineSince.get(key) ?? now;
      this.#offlineSince.set(key, since);
      if (now - since >= grace) gone.push(variant.variantId);
    }
    return gone;
  }

  /** The verdicts of the open variants that are not already gone, and what each asks. */
  async #judged(
    record: ExperimentRecord,
    gone: ReadonlySet<string>,
    report: ReportParts,
  ): Promise<void> {
    const open = record.variants.filter(
      (variant) => isOpen(variant) && !gone.has(variant.variantId),
    );
    if (open.length === 0) return;
    const variants: Record<string, VariantObservation> = {};
    for (const variant of open)
      variants[variant.variantId] = {
        hours: await this.deps.readHours(record.experimentId, variant.variantId),
        maxSpendUsd: variant.maxSpendUsd,
      };
    const verdicts = evaluateVariants({
      nowMs: this.deps.now().getTime(),
      startedAtMs: record.createdAt.getTime(),
      guardrails: record.guardrails ?? {},
      criteria: record.criteria ?? {},
      control: await this.deps.readHours(record.experimentId, "control"),
      variants,
    });
    for (const variant of open)
      // a promotion ends the experiment: the variants after it are no longer its to judge
      if (await this.#acted(record, variant, verdicts[variant.variantId], report)) return;
  }

  async #acted(
    record: ExperimentRecord,
    variant: ExperimentVariantRecord,
    verdict: VariantVerdict | undefined,
    report: ReportParts,
  ): Promise<boolean> {
    const at = { experimentId: record.experimentId, variantId: variant.variantId };
    if (verdict?.kind === "rollback") {
      await this.deps.service.abortVariant(at.experimentId, at.variantId, "guardrail");
      report.aborted.push({ ...at, reasons: verdict.reasons.map((reason) => reason.code) });
    } else if (verdict?.kind === "promote" && record.mode !== ExperimentMode.ShadowMirror) {
      if (record.promotionMode === PromotionMode.AutoProgressive) {
        await this.deps.service.promote(at.experimentId, at.variantId);
        report.promoted.push(at);
        return true;
      }
      if (variant.status === "active") {
        await this.deps.service.markReady(at.experimentId, at.variantId);
        report.ready.push(at);
      }
    }
    return false;
  }
}

interface ReportParts {
  readonly aborted: { experimentId: string; variantId: string; reasons: readonly string[] }[];
  readonly ready: { experimentId: string; variantId: string }[];
  readonly promoted: { experimentId: string; variantId: string }[];
  readonly stale: string[];
}
