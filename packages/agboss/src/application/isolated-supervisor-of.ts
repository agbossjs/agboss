import type { QueueFairnessWiring } from "../app/remote/queue-fairness-wiring.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { driverOf } from "../storage/storage-assembly.js";
import { StorageRole } from "../storage/storage-driver.js";
import { claimsOf } from "./instance-claims.js";
import type { AssembledApplication } from "./assemble.js";
import type { Stoppable, WorkerParts } from "./instance-workers.js";

/** The temporary SQLite file the instance's database is, when it is one: what its forks open too (#1286b). */
function temporaryDatabasePathOf(assembled: AssembledApplication): string | undefined {
  const meta = assembled.storage?.database?.meta;
  const driver = driverOf(meta, StorageRole.Database);
  const settings: Record<string, unknown> = { ...driver?.settings };
  if (settings.isTemporary !== true) return undefined;
  return typeof settings.path === "string" ? settings.path : undefined;
}

/** Whether the instance runs `IsolatedWorker` children: in processes it starts, or in place in an eval attempt (#884). */
export const runsIsolatedChildren = (
  assembled: Pick<AssembledApplication, "isolatedWorker">,
  { isolated }: Pick<WorkerParts, "isolated">,
): boolean => assembled.isolatedWorker?.entry !== undefined || isolated?.isVirtual === true;

/**
 * The instance's supervisor of isolated workers (#1286b): only when the application sets
 * `isolatedWorker`, and never in a fork — a fork runs its one child and starts nothing.
 */
export function isolatedSupervisorOf(
  assembled: AssembledApplication,
  parts: WorkerParts,
  fairness?: QueueFairnessWiring,
): Stoppable {
  const entry = assembled.isolatedWorker?.entry;
  // an eval attempt forks nothing: its virtual worker runs the isolated children in place (#884)
  if (
    entry === undefined ||
    parts.isolated?.child !== undefined ||
    parts.isolated?.isVirtual === true
  )
    return { stop: () => Promise.resolve() };
  const { infrastructure, log } = parts;
  const started = Promise.all([
    lazyLoad(import("../app/remote/isolated-supervisor.js")),
    lazyLoad(import("../app/remote/isolated-fork.js")),
    lazyLoad(import("../app/remote/child-eligibility.js")),
  ]).then(([supervisor, fork, eligible]) =>
    supervisor.startIsolatedSupervisor({
      queue: infrastructure.childQueue,
      clock: infrastructure.clock,
      log,
      spec: {
        entry,
        profile: assembled.profileSelection,
        databasePath: temporaryDatabasePathOf(assembled),
        manifestPath: parts.build === undefined ? undefined : (parts.build.manifestPath ?? null),
      },
      launch: parts.isolated?.launch ?? fork.launchFork,
      slots: parts.stepSlots,
      eligibility: eligible.eligibilityOf(parts.ownBuild, claimsOf(parts)),
      deadline: parts.stepsAtStop.signal,
      startTimeout: assembled.isolatedWorker?.startTimeout,
      shutdownTimeout: assembled.shutdownTimeout,
      fairness,
    }),
  );
  return { stop: async () => (await started).stop() };
}
