import type { BuiltApp } from "../app/create-app.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { WorkerParts } from "./instance-workers.js";

/** A worker that stops. */
interface Stoppable {
  readonly stop: () => Promise<void>;
}

const NONE: Stoppable = { stop: () => Promise.resolve() };

/**
 * The instance's claims of queued roots (#1614, ADR-0045): every workflow of the instance runs the roots queued for it, and
 * nothing is claimed in the fork of an isolated worker, which runs its one child. Loaded and started with the child workers,
 * for the roles that run the background.
 */
export function rootWorkersOf(
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  interruption: AbortSignal,
): Stoppable {
  if (parts.isolated?.child !== undefined || workflows.length === 0) return NONE;
  const { infrastructure, log } = parts;
  // one after the other: two loads at once of modules that share an import cycle wait on each other under a module runner
  const started = (async () => {
    const workers = await lazyLoad(import("../app/remote/root-workers.js"));
    const eligible = await lazyLoad(import("../app/remote/root-eligibility.js"));
    return workers.startRootWorkers({
      queue: infrastructure.rootQueue,
      childQueue: infrastructure.childQueue,
      records: infrastructure.records,
      clock: infrastructure.clock,
      log,
      capacity: parts.stepSlots,
      interruption,
      runners: new Map(workflows.map((one) => [one.deps.config.name, one.runQueued])),
      eligibility: eligible.rootEligibilityOf(parts.ownBuild),
    });
  })();
  return { stop: async () => (await started).stop() };
}
