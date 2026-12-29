import type { BuiltApp } from "../app/create-app.js";
import { executionLeasesOf } from "../app/execution-leases.js";
import { leasingOf } from "../infrastructure/contracts.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ChildrenWaitParts } from "../app/remote/children-wait.js";
import type { QueueFairnessWiring } from "../app/remote/queue-fairness-wiring.js";
import { releasedOfAborted } from "./aborted-rows.js";
import { claimsOf } from "./instance-claims.js";
import { leaveRootOf } from "./left-work.js";
import type { WorkerParts } from "./instance-workers.js";

/** The root workers: their stop, and why they did not start when they did not (#1609: the instance's probes report it). */
export interface RootWorkersHandle {
  readonly stop: () => Promise<void>;
  /** The failure of the workers' start, `undefined` while they started or are starting. */
  readonly startFailure: () => string | undefined;
}

const STOPPED = { stop: (): Promise<void> => Promise.resolve() };
const NONE: RootWorkersHandle = { ...STOPPED, startFailure: () => undefined };

/**
 * The instance's claims of queued roots (#1614, ADR-0045): every workflow of the instance runs the roots queued for it, and
 * nothing is claimed in the fork of an isolated worker, which runs its one child. Loaded and started with the child workers,
 * for the roles that run the background. `children`: which queued children this instance runs, for its roots wait for no other.
 */
export function rootWorkersOf(
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  interruption: AbortSignal,
  fairness?: QueueFairnessWiring,
  children: Pick<ChildrenWaitParts, "runsChildren" | "runsIsolated"> = {},
): RootWorkersHandle {
  if (parts.isolated?.child !== undefined || workflows.length === 0) return NONE;
  const { infrastructure, log } = parts;
  const leasing = leasingOf(infrastructure);
  let failure: string | undefined;
  const started = Promise.all([
    lazyLoad(import("../app/remote/root-workers.js")),
    lazyLoad(import("../app/remote/root-eligibility.js")),
    lazyLoad(import("../app/remote/child-eligibility.js")),
  ])
    .then(([workers, eligible, ofChildren]) =>
      workers.startRootWorkers({
        queue: infrastructure.rootQueue,
        childQueue: infrastructure.childQueue,
        childEligibility: ofChildren.eligibilityOf(parts.ownBuild, claimsOf(parts)),
        ...children,
        records: infrastructure.records,
        leases: {
          // only shadows are probed here (`root-stuck.ts`, #1665): a shadow has no record or undoable steps
          ...executionLeasesOf(leasing.repository, leasing.clock, {
            onLost: () => Promise.resolve(),
          }),
          markedOf: (tree) => infrastructure.executionLeases.markedOf(tree),
        },
        clock: infrastructure.clock,
        log,
        capacity: parts.stepSlots,
        interruption,
        runners: new Map(workflows.map((one) => [one.deps.config.name, one.runQueued])),
        eligibility: eligible.rootEligibilityOf(parts.ownBuild, claimsOf(parts)),
        codec: infrastructure.payloadCodec,
        releaseAborted: () => releasedOfAborted(infrastructure),
        fairness,
        onLeft: leaveRootOf(parts.refuser),
        heldRoots: parts.auditLog?.heldLeases?.roots,
      }),
    )
    .catch((error: unknown) => {
      // a start that failed (its module, its parts) claims nothing: logged and reported unhealthy by the instance's probes,
      // never an unhandled rejection that ends the process
      failure = `the root workers did not start: ${String(error)}`;
      log.error("root-queue.start-failed", failure);
      return STOPPED;
    });
  return { stop: async () => (await started).stop(), startFailure: () => failure };
}
