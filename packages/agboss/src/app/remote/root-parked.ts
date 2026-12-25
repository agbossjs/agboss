import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { parkedAsMarked, rootBarOf, type ParkedRootParts } from "../parked-roots.js";

/** How many parked rows one read of the sweep's look has. */
const PARKED_PAGE = 100;

/** What the look at the parked roots reads and moves. */
export interface ParkedLookParts {
  readonly queue: ParkedRootParts["rootQueue"] & Pick<RootExecutionQueueRepository, "findParked">;
  readonly leases: ParkedRootParts["leases"];
  readonly log: FrameworkLog;
}

/**
 * The sweep's look at the parked rows (#1890): one whose tree is not paused goes back to the queue — an `app.unpause` died after it
 * cleared the mark, or a cancel or a stop landed as the row was parked, which a worker ends the root by. A paused one is left
 * alone. A store that fails is told, and asked again at the next look.
 */
export async function unparkedLeftRoots({ queue, leases, log }: ParkedLookParts): Promise<void> {
  try {
    let page = await queue.findParked(PARKED_PAGE);
    for (;;) {
      for (const row of page.items)
        if ((await rootBarOf(leases, row)) !== "paused")
          await parkedAsMarked({ leases, rootQueue: queue }, row);
      if (page.nextCursor === undefined) return;
      page = await queue.findParked(PARKED_PAGE, page.nextCursor);
    }
  } catch (error) {
    log.warn("root-queue.failed", `the paused roots could not be looked at: ${String(error)}`, {});
  }
}
