import type { Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { minutes } from "../units/index.js";
import type { PauseReflection } from "./pause-reflection.js";
import type { TimerLook } from "./pause-timers.js";

/**
 * The look for stalled pauses (#1664): a pause without a reminder that has waited for longer than
 * `Reflection.periodic({ stalledPauseAfter })` is told to the reflection rollups, once. A pause with a reminder to come is the
 * reminder look's to tell of. It reads one page of open pauses a minute and goes on where it stopped, so every open pause is seen
 * once per `ceil(open / STALLED_PAGE)` minutes, and no backlog of any size holds the timers.
 */

/** How often the look reads a page. */
export const STALLED_LOOK_EVERY = minutes(1);

/** How many open pauses one look reads. */
export const STALLED_PAGE = 200;

/** What the look reads and whom it tells. */
export interface StalledSources {
  readonly pauses: Pick<PausedExecutionRepository, "findPageOfAllTenants">;
  /** The roots' records: the workflow a tree belongs to. */
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  /** The names of this instance's workflows: another application's pauses on a shared store are left alone. */
  readonly bundles: ReadonlySet<string>;
  /** The tree's marks: nobody can answer a pause of a held tree, so it does not stall (#1458). */
  readonly leases?: Pick<ExecutionLeaseRepository, "pauseOf"> | undefined;
  readonly clock: Pick<Clock, "now">;
  readonly stalledAfterMs: number;
  readonly stalled: (pause: PauseRecord, at: Date) => void;
}

const keyOf = (pause: PauseRecord): string => `${pause.tenantId}\0${pause.pauseId}`;

/** One instance's look: where it stopped, and the pauses it need not look at again while they are open. */
export class StalledLook {
  #nextAtMs = Number.NEGATIVE_INFINITY;
  #cursor: string | undefined;
  /** The pauses told of, or not this application's: of the round before, and of this one. */
  #done = new Set<string>();
  #doneNow = new Set<string>();

  constructor(private readonly sources: StalledSources) {}

  async run(): Promise<void> {
    const nowMs = this.sources.clock.now().getTime();
    if (nowMs < this.#nextAtMs) return;
    this.#nextAtMs = nowMs + STALLED_LOOK_EVERY;
    const page = await this.sources.pauses.findPageOfAllTenants(
      { statuses: [PauseStatus.Pending] },
      STALLED_PAGE,
      this.#cursor,
    );
    for (const pause of page.pauses) {
      const key = keyOf(pause);
      if (this.#done.has(key) || (await this.#isDone(pause, nowMs))) this.#doneNow.add(key);
    }
    this.#cursor = page.next;
    if (page.next !== undefined) return;
    // a round is over: what it did not meet is closed
    this.#done = this.#doneNow;
    this.#doneNow = new Set();
  }

  /** Tells of `pause` when it stalled; whether there is nothing more to do for it. */
  async #isDone(pause: PauseRecord, nowMs: number): Promise<boolean> {
    const { records, bundles, leases, stalledAfterMs, stalled } = this.sources;
    const stalledMs = pause.askedAt.getTime() + stalledAfterMs;
    if (pause.remindAt !== undefined || stalledMs > nowMs) return false;
    const { tenantId, rootExecutionId } = pause;
    const record = await records.findByTenantIdAndRunId(tenantId, rootExecutionId);
    if (record === undefined || !bundles.has(record.workflow)) return true;
    const marks = await leases?.pauseOf({ tenantId, rootExecutionId });
    if (marks?.hold !== undefined) return false;
    stalled(pause, new Date(stalledMs));
    return true;
  }
}

/** The stalled look as a look of the pause timers. */
export function stalledLookOf(
  infrastructure: Pick<
    Infrastructure,
    "pausedExecutions" | "records" | "clock" | "executionLeases"
  >,
  reflection: PauseReflection,
  bundles: ReadonlySet<string>,
): TimerLook {
  const look = new StalledLook({
    pauses: infrastructure.pausedExecutions,
    records: infrastructure.records,
    leases: infrastructure.executionLeases,
    clock: infrastructure.clock,
    bundles,
    stalledAfterMs: reflection.stalledAfterMs,
    stalled: reflection.stalled,
  });
  return { name: "stalled-pauses", run: () => look.run() };
}
