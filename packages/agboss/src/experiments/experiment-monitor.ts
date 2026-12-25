import {
  evaluateVariants,
  isStale,
  type VariantObservation,
  type VariantVerdict,
} from "./evaluator.js";
import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import { isEnded, isOpen, isServing, isSplit, nextStepOf } from "./experiment-changes.js";
import type { ExperimentService } from "./experiment-service.js";
import {
  emptyReport,
  idOf,
  messageOf,
  type MonitorReport,
  type ReportParts,
  unknownIn,
} from "./monitor-report.js";
import type { ObservedHour } from "./observation.js";
import { fallenOf, isSettled } from "./readiness.js";
import { overspentOf, type SpendDeps } from "./spend-watch.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import { CONTROL, PromotionMode } from "./types.js";
import { RunnableWatch, type RunnableDeps } from "./runnable-watch.js";
import { minutes, type Milliseconds } from "../units/index.js";

export type { MonitorReport } from "./monitor-report.js";

/** How many executions of the variant are held and wait for a person: one the framework lifts by itself is no failure of the variant. */
export type HeldCount = (record: ExperimentRecord, variantId: string) => number;

export interface ExperimentMonitorDeps extends RunnableDeps, SpendDeps {
  readonly repository: Pick<ExperimentRepository, "list">;
  readonly service: Pick<
    ExperimentService,
    "abortVariant" | "markReady" | "promote" | "step" | "withdrawReady"
  >;
  /** The arm's runs by hour from the reflection rollups (#1664): `"control"` or a variant id; the hours of one arm merged. */
  readonly readHours: (record: ExperimentRecord, arm: string) => Promise<readonly ObservedHour[]>;
  /** The executions the framework holds now, read once a look: how many of them count against a variant (`maxHoldCount`). */
  readonly readHolds: () => Promise<HeldCount>;
  /** How long after its end an hour may still get a run: longer than the rollups' own repeat waits; default 15 min. */
  readonly settling?: Milliseconds | undefined;
}

/** One pass: what it found, and the holds it saw. */
interface Look {
  readonly report: ReportParts;
  readonly holds: () => Promise<HeldCount>;
}

/** The rollups count what a crashed instance left ten minutes after it ended (#1664), on their next look. */
const SETTLING_DEFAULT = minutes(15);

/** The experiments one page reads. */
const PAGE = 100;

/**
 * The always-on rollback of online experiments (#1665 AC4): each pass evaluates every variant of every active experiment
 * against control and aborts, alone, the variant that crossed a guardrail, whose build has had no live worker for
 * `targetBuildOfflineGrace`, or whose profile no worker can build — its queued roots go back to control, its siblings run on. A
 * variant that is fit to promote, on a weight it has had for the observation window, is marked `ready-to-promote` (`ManualGate`), or
 * goes to its next step and, after the last, is promoted (`AutoProgressive`); a shadow variant is never promoted. A winner that
 * serves until its experiment is closed is still aborted when nobody can run it: its roots would wait for ever. An experiment that
 * cannot be read or changed is reported and stops no other.
 */
export class ExperimentMonitor {
  readonly #runnable: RunnableWatch;

  constructor(private readonly deps: ExperimentMonitorDeps) {
    this.#runnable = new RunnableWatch(deps);
  }

  async tick(): Promise<MonitorReport> {
    const look = { report: emptyReport(), holds: this.#holdsOnce() };
    let after: ExperimentRecord | undefined;
    do {
      const page: readonly ExperimentRecord[] = await this.deps.repository.list({
        statuses: ["active", "promoted"],
        limit: PAGE,
        after,
      });
      for (const record of page) if (!isEnded(record)) await this.#looked(record, look);
      after = page.length < PAGE ? undefined : page.at(-1);
    } while (after !== undefined);
    return look.report;
  }

  /** The holds as one look sees them, read when a variant first asks. */
  #holdsOnce(): () => Promise<HeldCount> {
    let read: Promise<HeldCount> | undefined;
    return () => (read ??= this.deps.readHolds());
  }

  /** One experiment looked at; what goes wrong with it is reported and is its own. */
  async #looked(record: ExperimentRecord, look: Look): Promise<void> {
    const { experimentId } = record;
    const { report } = look;
    try {
      const gone = await this.#abortedUnrunnable(record, report);
      if (record.status !== "active") return;
      // before anything of a rollup is read: a cap holds whatever becomes of those
      for (const variant of await overspentOf(this.deps, record, gone, report)) {
        gone.add(variant.variantId);
        await this.#aborted(record, variant, ["spend"], report);
      }
      if (isStale(record, this.deps.now().getTime())) report.stale.push(experimentId);
      await this.#judged(record, gone, look);
    } catch (error) {
      report.failed.push({ experimentId, message: messageOf(error) });
    }
  }

  /** Aborts the variants nobody can run; which. */
  async #abortedUnrunnable(record: ExperimentRecord, report: ReportParts): Promise<Set<string>> {
    const gone = new Set<string>();
    for (const variant of record.variants) {
      if (!isServing(record, variant)) continue;
      const reason = await this.#runnable.reasonAgainst(record, variant);
      if (reason === undefined) continue;
      gone.add(variant.variantId);
      await this.#aborted(record, variant, [reason], report);
    }
    return gone;
  }

  /** The verdicts of the open variants that are not already gone, and what each asks. */
  async #judged(record: ExperimentRecord, gone: ReadonlySet<string>, look: Look): Promise<void> {
    const { report } = look;
    const open = record.variants.filter(
      (variant) => isOpen(variant) && !gone.has(variant.variantId),
    );
    if (open.length === 0) return;
    const control = await this.deps.readHours(record, CONTROL);
    const variants = await this.#read(record, open, look);
    const verdicts = evaluateVariants({
      nowMs: this.deps.now().getTime(),
      startedAtMs: record.createdAt.getTime(),
      guardrails: record.guardrails ?? {},
      criteria: record.criteria ?? {},
      variantCount: record.variants.length,
      settling: this.deps.settling ?? SETTLING_DEFAULT,
      control,
      variants,
    });
    report.unknown.push(...unknownIn(verdicts, record));
    for (const { variantId } of fallenOf(open, verdicts)) {
      await this.deps.service.withdrawReady(record.experimentId, variantId);
      report.withdrawn.push(idOf(record, { variantId }));
    }
    await this.#actedOn(record, open, verdicts, report);
  }

  /** What the verdicts ask, every rollback before any promotion: a promotion ends the others, whatever was found against them. */
  async #actedOn(
    record: ExperimentRecord,
    open: readonly ExperimentVariantRecord[],
    verdicts: Readonly<Record<string, VariantVerdict>>,
    report: ReportParts,
  ): Promise<void> {
    for (const kind of ["rollback", "no-control-data", "promote"] as const)
      for (const variant of open) {
        const verdict = verdicts[variant.variantId];
        if (verdict?.kind === kind && (await this.#acted(record, variant, verdict, report))) return;
      }
  }

  /**
   * The hours of the `open` variants; one that cannot be read is reported and left out: the others are judged all the same. Holds that
   * cannot be read are reported and unknown: they stop no rollback, and every promotion.
   */
  async #read(
    record: ExperimentRecord,
    open: readonly ExperimentVariantRecord[],
    { report, holds }: Look,
  ): Promise<Record<string, VariantObservation>> {
    const { experimentId } = record;
    const variants: Record<string, VariantObservation> = {};
    const held = await holds().catch((error: unknown) => {
      report.failed.push({ experimentId, message: messageOf(error) });
      return undefined;
    });
    for (const { variantId } of open)
      try {
        const heldRuns = held?.(record, variantId) ?? "unknown";
        variants[variantId] = { hours: await this.deps.readHours(record, variantId), heldRuns };
      } catch (error) {
        report.failed.push({ experimentId, variantId, message: messageOf(error) });
      }
    return variants;
  }

  /** What the verdict asks, done; `true` when it promoted the variant: the others are no longer the experiment's to judge. */
  async #acted(
    record: ExperimentRecord,
    variant: ExperimentVariantRecord,
    verdict: VariantVerdict,
    report: ReportParts,
  ): Promise<boolean> {
    if (verdict.kind === "rollback") {
      const reasons = verdict.reasons.map((reason) => reason.code);
      await this.#aborted(record, variant, reasons, report);
      return false;
    }
    if (verdict.kind === "no-control-data") {
      report.withoutControl.push(idOf(record, variant));
      return false;
    }
    return isSplit(record) && isSettled(record, variant, this.deps.now())
      ? this.#advanced(record, variant, report)
      : false;
  }

  async #advanced(
    record: ExperimentRecord,
    variant: ExperimentVariantRecord,
    report: ReportParts,
  ): Promise<boolean> {
    const at = idOf(record, variant);
    const { service } = this.deps;
    if (record.promotionMode !== PromotionMode.AutoProgressive) {
      if (variant.status !== "active") return false;
      await service.markReady(at.experimentId, at.variantId);
      report.ready.push(at);
      return false;
    }
    if (nextStepOf(variant) !== undefined) {
      await service.step(at.experimentId, at.variantId, variant.weightBps);
      report.stepped.push(at);
      return false;
    }
    await service.promote(at.experimentId, at.variantId);
    report.promoted.push(at);
    return true;
  }

  async #aborted(
    record: ExperimentRecord,
    variant: ExperimentVariantRecord,
    reasons: readonly string[],
    report: ReportParts,
  ): Promise<void> {
    await this.deps.service.abortVariant(record.experimentId, variant.variantId, "guardrail");
    report.aborted.push({ ...idOf(record, variant), reasons });
  }
}
