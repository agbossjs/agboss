import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget, patchStore } from "./split-queues-base.js";

/** Broken child queue: `listDemandByRoot` ignores `query.buildId` and omits `nextCursor` (breaking pagination & truncation). */
splitQueuesContract(
  brokenSplitTarget("broken: listDemandByRoot ignores buildId and nextCursor", (stores) => ({
    ...stores,
    childQueue: patchStore(stores.childQueue, {
      listDemandByRoot: async (
        _query: {
          readonly buildId?: string | undefined;
          readonly primaryBuildId?: string | undefined;
        },
        page: {
          readonly limit: number;
          readonly after?: string | undefined;
          readonly maxRunningIds?: number | undefined;
        },
      ) => {
        const res = await stores.childQueue.listDemandByRoot?.({}, page);
        return { items: res?.items ?? [] };
      },
    }),
  })),
);
