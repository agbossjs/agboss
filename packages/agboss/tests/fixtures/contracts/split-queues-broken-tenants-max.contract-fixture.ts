import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget, patchStore } from "./split-queues-base.js";

/** Broken child queue: omits `listActiveTenants` (causes Math.max under-count on disjoint tenants) and breaks pagination. */
splitQueuesContract(
  brokenSplitTarget("broken: child queue omits listActiveTenants", (stores) => ({
    ...stores,
    childQueue: patchStore(stores.childQueue, {
      listActiveTenants: undefined,
    }),
  })),
);
