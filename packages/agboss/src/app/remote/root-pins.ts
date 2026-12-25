import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootClaimEligibility } from "../../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { minutes, type Milliseconds } from "../../units/index.js";

/**
 * How long a root pinned to this build waits before the build gives up a start it cannot make: longer than the builds' snapshots
 * are cached (`RANK_REFRESH_EVERY`), so a build that has just registered is known by then.
 */
export const PIN_GRACE: Milliseconds = minutes(1);

/** What the look at the pinned roots needs of the root worker. */
export interface PinParts {
  readonly queue: Pick<RootExecutionQueueRepository, "releaseUnstartablePins">;
  readonly clock: Pick<Clock, "now">;
  readonly log: FrameworkLog;
  readonly eligibility?: (() => Promise<RootClaimEligibility>) | undefined;
  /** Releases the roots queued for a variant after its abort released the others; how many. */
  readonly releaseAborted?: (() => Promise<number>) | undefined;
}

/** The roots of the variants that were aborted, given back to control. */
async function releasedAborted({ log, releaseAborted }: PinParts): Promise<void> {
  const released = (await releaseAborted?.()) ?? 0;
  if (released === 0) return;
  log.warn(
    "experiment.pins-released",
    `${String(released)} roots were queued for a variant that had been aborted: they run on control`,
    {},
  );
}

/**
 * Gives back the queued roots pinned to this build that it cannot start (#1665): they were queued under a snapshot whose start this
 * build does not have, no other build may claim them, so they would wait for ever unseen. They run on control, and count for no variant.
 */
export async function releasedPins(parts: PinParts): Promise<void> {
  const { queue, clock, log, eligibility } = parts;
  try {
    await releasedAborted(parts);
    const mine = await eligibility?.();
    if (mine?.selfBuildId === undefined) return;
    const released = await queue.releaseUnstartablePins(
      mine,
      new Date(clock.now().getTime() - PIN_GRACE),
    );
    if (released === 0) return;
    log.warn(
      "experiment.pins-released",
      `${String(released)} queued roots pinned to build ${mine.selfBuildId} cannot be started by it: they run on control`,
      {},
    );
  } catch (error) {
    log.warn("root-queue.failed", `the pinned roots were not looked at: ${String(error)}`, {});
  }
}
