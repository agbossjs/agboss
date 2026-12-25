import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget, patchStore } from "./split-queues-base.js";

/** Broken queues: `listActiveTenants` namespaces child ids (breaks overlapping union) and drops root `nextCursor` (breaks pagination/cap). */
splitQueuesContract(
  brokenSplitTarget("broken: listActiveTenants namespaces ids and drops cursor", (stores) => ({
    ...stores,
    rootQueue: patchStore(stores.rootQueue, {
      listActiveTenants: async (page: {
        readonly limit: number;
        readonly after?: string | undefined;
      }) => {
        const res = await stores.rootQueue.listActiveTenants?.(page);
        return { items: res?.items ?? [] };
      },
    }),
    childQueue: patchStore(stores.childQueue, {
      listActiveTenants: async (page: {
        readonly limit: number;
        readonly after?: string | undefined;
      }) => {
        const res = await stores.childQueue.listActiveTenants?.(page);
        return { items: (res?.items ?? []).map((id) => `child:${id}`) };
      },
    }),
  })),
);
