import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { hours } from "../units/index.js";

/** How often one instance tells again of an answer that still waits. */
const TOLD_EVERY = hours(1);
/** What an instance remembers at most: past it the pause told longest ago is forgotten, and told once more if it still waits. */
const REMEMBERED = 10_000;

/**
 * What an instance tells of the recorded answers it leaves to another build (#1614): a warning per pause, again every hour while it finds
 * the answer waiting, with since when. A pause is forgotten once its answer is taken or closed (`forget`), or when nobody looked at it
 * for two hours: its execution ended, or moves elsewhere.
 */
export class LeftAnswerWarnings {
  /** When each pause was told last, the oldest first. */
  readonly #toldAt = new Map<string, number>();

  constructor(
    private readonly log: FrameworkLog,
    private readonly clock: Pick<Clock, "now">,
    /** Counts a pause the first time it is told. */
    private readonly onFirst: (() => void) | undefined,
  ) {}

  tell(pause: PauseRecord, why: string): void {
    const now = this.clock.now().getTime();
    const { pauseId, rootExecutionId: executionId, tenantId, step, resolvedAt } = pause;
    const last = this.#toldAt.get(pauseId);
    // Stryker disable next-line ConditionalExpression: equivalent: when last is undefined, now - last is NaN and NaN < TOLD_EVERY is false
    if (last !== undefined && now - last < TOLD_EVERY) return;
    this.#toldAt.delete(pauseId);
    this.#forgetOld(now);
    this.#toldAt.set(pauseId, now);
    const since = resolvedAt === undefined ? "" : `, recorded at ${resolvedAt.toISOString()},`;
    this.log.warn(
      "recovery.incompatible",
      `the answer to ${step} of execution ${executionId}${since} ${why}`,
      { executionId, tenantId },
    );
    if (last === undefined) this.onFirst?.();
  }

  /** The pause's answer waits no longer. */
  forget(pauseId: string): void {
    this.#toldAt.delete(pauseId);
  }

  #forgetOld(now: number): void {
    for (const [pauseId, at] of this.#toldAt) {
      if (now - at < 2 * TOLD_EVERY && this.#toldAt.size < REMEMBERED) return;
      this.#toldAt.delete(pauseId);
    }
  }
}
