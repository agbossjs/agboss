import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget, patchStore } from "./split-queues-base.js";

/** Broken DB store: `filterChildDemandRoots` always reports every root as accepting queued children and unleased running. */
splitQueuesContract(
  brokenSplitTarget("broken: filterChildDemandRoots ignores fences and status", (stores) => ({
    ...stores,
    records: patchStore(stores.records, {
      filterChildDemandRoots: (trees: readonly { tenantId: string; rootExecutionId: string }[]) =>
        Promise.resolve(
          trees.map(({ tenantId, rootExecutionId }) => ({
            tenantId,
            rootExecutionId,
            acceptsQueuedChildren: true,
            isRunning: true,
          })),
        ),
    }),
  })),
);
