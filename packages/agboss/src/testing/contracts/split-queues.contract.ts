import { afterEach, beforeEach, describe } from "vitest";
import { fairnessWiringOf } from "../../app/remote/queue-fairness-wiring.js";
import { clusterDemandOf } from "../../application/cluster-demand.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { TEST_START, VirtualClock } from "../clock.js";
import { instanceContextOf } from "./instance-context.js";
import { registerSplitCapCases } from "./split-queues-cap.cases.js";
import { registerSplitDemandCases } from "./split-queues-demand.cases.js";
import type {
  SplitQueueEnv,
  SplitQueuesContractTarget,
  SplitQueueStores,
} from "./split-queues-helpers.js";
import { registerSplitTenantsCases } from "./split-queues-tenants.cases.js";

export type { SplitQueuesContractTarget, SplitQueueStores };

/**
 * Published contract suite for split-backend queues (#786, #1616):
 * 1. Cross-backend `countDemand` (`listDemandByRoot` + `filterChildDemandRoots`, cases 1–6)
 * 2. Cross-backend `maxConcurrentPerTenant` & `TenantLeastInFlight` (`activeCountsByTenant` + `externalActiveByTenant`, cases 7–11)
 * 3. Cross-backend `countActiveTenants` (`listActiveTenants` bounded paged union, cases 12–14)
 */
export function splitQueuesContract(target: SplitQueuesContractTarget): void {
  describe(`split queues contract (${target.name})`, () => {
    let env: SplitQueueEnv;
    let closeWorld: (() => void | Promise<void>) | undefined;

    beforeEach(async () => {
      const clock = new VirtualClock(new Date(TEST_START));
      await target.reset?.();
      const built = await target.world(instanceContextOf(clock, "instance-1"));
      const { stores } = built;
      closeWorld = built.close === undefined ? undefined : () => built.close?.();
      env = {
        clock,
        stores,
        childLeases: built.childLeases ?? stores.leases,
        demandOf: (query = {}, options = {}, log?: FrameworkLog) =>
          clusterDemandOf(
            {
              ...stores,
              executionLeases: stores.leases,
              clock,
              ...(log === undefined ? {} : { log }),
            },
            query,
            options,
          ),
        makeFairness: (
          settings: Parameters<typeof fairnessWiringOf>[0],
          override?: {
            rootQueue?: RootExecutionQueueRepository;
            childQueue?: ChildExecutionQueueRepository;
          },
        ) =>
          fairnessWiringOf(settings, {
            executionLeases: stores.leases,
            rootQueue: override?.rootQueue ?? stores.rootQueue,
            childQueue: override?.childQueue ?? stores.childQueue,
            clock,
          }),
      };
    });

    afterEach(async () => {
      await closeWorld?.();
    });

    registerSplitDemandCases(() => env);
    registerSplitCapCases(() => env);
    registerSplitTenantsCases(() => env);
  });
}
