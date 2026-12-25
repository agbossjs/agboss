import { waitOf, type Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  RateLimitLease,
  RateLimitRepository,
} from "../infrastructure/rate-limit.repository.js";
import type { ExperimentMonitor, MonitorReport } from "../experiments/experiment-monitor.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { TimerLook } from "./pause-timers.js";

/** The slot of the instance that monitors. */
const MONITOR_KEY = "@agboss/experiment-monitor";

/** The window its looks are counted in. */
const LOOKS_KEY = "@agboss/experiment-monitor-looks";

/** Between two looks at the experiments, and between two tries of an instance that does not monitor. */
export const LOOK_EVERY: Milliseconds = seconds(30);

/** How long the slot of an instance that died stays taken. */
export const MONITOR_LEASE: Milliseconds = seconds(90);

/** How a look at the experiments ended. */
export type LookOutcome = "done" | "failed";

/** What the watch is made of. */
export interface ExperimentWatchParts {
  readonly rateLimits: Pick<RateLimitRepository, "acquire" | "renew" | "release" | "addToWindow">;
  /** The clock of the slot. */
  readonly clock: Pick<Clock, "now">;
  readonly log: Pick<FrameworkLog, "warn">;
  readonly monitor: Pick<ExperimentMonitor, "tick">;
  /** Told how each look ended: while none is `done`, no guardrail is watched. */
  readonly onLooked?: ((outcome: LookOutcome) => void) | undefined;
  /** A canary: new code judges itself only while nobody else looks, and gives the slot back after each look. */
  readonly isReserve?: boolean | undefined;
}

/** Whether an instance of the cluster looked at the experiments lately: it asks for no slot, so it keeps none from an instance that would monitor. */
export const isLookedAt = async (
  rateLimits: Pick<RateLimitRepository, "addToWindow">,
): Promise<boolean> => ((await rateLimits.addToWindow(LOOKS_KEY, 0, MONITOR_LEASE)) ?? 0) > 0;

/** What a report asks an operator to know, each by what names it. */
function noticesOf(report: MonitorReport): ReadonlyMap<string, string> {
  const notices = new Map<string, string>();
  for (const { experimentId, variantId = "", message } of report.failed)
    notices.set(
      `failed/${experimentId}/${variantId}/${message}`,
      `experiment ${experimentId}${variantId === "" ? "" : `, variant ${variantId}`} could not be judged: ${message}`,
    );
  for (const { experimentId, variantId } of report.unknown)
    notices.set(
      `unknown/${experimentId}/${variantId}`,
      `runs of variant ${variantId} (experiment ${experimentId}) ended and no rollup counts them: they count as failed when a promotion is weighed`,
    );
  for (const { experimentId, variantId } of report.withoutControl)
    notices.set(
      `control/${experimentId}/${variantId}`,
      `variant ${variantId} (experiment ${experimentId}) has runs in hours control has none of: it is not promoted on them`,
    );
  for (const experimentId of report.stale)
    notices.set(
      `stale/${experimentId}`,
      `experiment ${experimentId} is past its maxDuration: end it with promote or abort`,
    );
  return notices;
}

/**
 * The look that runs the `ExperimentMonitor` (#1665, ADR-0048): one instance of the cluster at a time, the one that holds the slot.
 * It looks every `LOOK_EVERY`, in the background, so a slow look delays no pause timer; the slot is renewed with every look and
 * while one runs. When the instance stops the slot is free at once, when it dies after `MONITOR_LEASE`, and the next try of another
 * instance takes it. An instance whose look failed gives the slot back too and stands aside for one turn, so that another that can
 * look takes it, and a canary's look that hangs lets the slot run out. The slot saves work and is no fence: two instances that look at once change each experiment by
 * compare-and-set, once.
 */
export class ExperimentWatch implements TimerLook {
  readonly name = "experiments";
  #slot: RateLimitLease | undefined;
  /** When the slot is next asked for or renewed: `LOOK_EVERY` after the last time, a turn later after a look that failed. */
  #nextAt = Number.NEGATIVE_INFINITY;
  #looking: Promise<void> | undefined;
  /** What the last look said: each thing is said once, until it is over. */
  #said: ReadonlySet<string> = new Set();

  constructor(private readonly parts: ExperimentWatchParts) {}

  readonly run = async (): Promise<void> => {
    const now = this.parts.clock.now().getTime();
    if (now < this.#nextAt) return;
    this.#nextAt = now + LOOK_EVERY;
    if (this.parts.isReserve === true && this.#looking !== undefined) return;
    if (!(await this.#holdsSlot()) || this.#looking !== undefined) return;
    this.#looking = this.#looked().finally(() => {
      this.#looking = undefined;
    });
  };

  /** The instance stops: the look that runs ends, then the slot is another instance's. */
  readonly settled = async (): Promise<void> => {
    await this.#looking;
    await this.#gaveBack();
  };

  async #gaveBack(): Promise<void> {
    const slot = this.#slot;
    this.#slot = undefined;
    if (slot !== undefined) await this.parts.rateLimits.release(slot);
  }

  async #holdsSlot(): Promise<boolean> {
    const { rateLimits } = this.parts;
    const lease = waitOf(MONITOR_LEASE);
    if (this.parts.isReserve === true && (await isLookedAt(rateLimits))) return false;
    if (this.#slot !== undefined && (await rateLimits.renew(this.#slot, lease))) return true;
    this.#slot = undefined;
    this.#slot = await rateLimits.acquire(MONITOR_KEY, 1, lease);
    return this.#slot !== undefined;
  }

  async #looked(): Promise<void> {
    const { monitor, rateLimits, isReserve, onLooked } = this.parts;
    try {
      const report = await monitor.tick();
      await rateLimits.addToWindow(LOOKS_KEY, 1, MONITOR_LEASE);
      onLooked?.("done");
      this.#told(report);
      if (isReserve === true) await this.#gaveBack();
    } catch (error) {
      await this.#failed(error);
    }
  }

  /** Says that nobody watched the guardrails with this look, and leaves the next turn to another instance. */
  async #failed(error: unknown): Promise<void> {
    const { log, onLooked } = this.parts;
    onLooked?.("failed");
    this.#nextAt += LOOK_EVERY;
    log.warn(
      "experiment.unwatched",
      `the experiments could not be looked at, their guardrails are not watched until an instance can: ${String(error)}`,
    );
    // a slot that cannot be given back is not renewed either: it runs out after `MONITOR_LEASE`
    await this.#gaveBack().catch(() => undefined);
  }

  #told(report: MonitorReport): void {
    const { log } = this.parts;
    for (const { experimentId, variantId, reasons } of report.aborted)
      log.warn(
        "experiment.aborted",
        `variant ${variantId} of experiment ${experimentId} was aborted: ${reasons.join(", ")}`,
      );
    for (const { experimentId, variantId } of report.withdrawn)
      log.warn(
        "experiment.not-ready",
        `variant ${variantId} of experiment ${experimentId} is not ready to promote any more: its figures do not carry it`,
      );
    const notices = noticesOf(report);
    for (const [key, text] of notices)
      if (!this.#said.has(key)) log.warn("experiment.monitor", text);
    this.#said = new Set(notices.keys());
  }
}
