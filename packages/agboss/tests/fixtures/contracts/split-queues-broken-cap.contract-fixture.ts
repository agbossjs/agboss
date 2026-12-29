import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget, patchStore } from "./split-queues-base.js";

/** Broken queues: `activeCountsByTenant` ignores waiting marks, and claims ignore `externalActiveByTenant`. */
splitQueuesContract(
  brokenSplitTarget("broken: claims ignore externalActiveByTenant and waiting mark", (stores) => ({
    ...stores,
    rootQueue: patchStore(stores.rootQueue, {
      activeCountsByTenant: async () => {
        const counts = new Map(
          (await stores.rootQueue.activeCountsByTenant?.()) ?? new Map<string, number>(),
        );
        const page = await stores.rootQueue.findRunningByStatus(100);
        for (const row of page.items)
          if (row.isWaiting === true) counts.set(row.tenantId, (counts.get(row.tenantId) ?? 0) + 1);
        return counts;
      },
      claimNextQueued: (
        eligibility: unknown,
        codecs: unknown,
        fairness: Record<string, unknown> | undefined,
        refused: Parameters<typeof stores.rootQueue.claimNextQueued>[3],
      ) => {
        const stripped =
          fairness === undefined ? undefined : { ...fairness, externalActiveByTenant: undefined };
        return stores.rootQueue.claimNextQueued(
          eligibility as Parameters<typeof stores.rootQueue.claimNextQueued>[0],
          codecs as Parameters<typeof stores.rootQueue.claimNextQueued>[1],
          stripped as Parameters<typeof stores.rootQueue.claimNextQueued>[2],
          refused,
        );
      },
      hasQueuedUnderCap: (fairness: Record<string, unknown>) =>
        stores.rootQueue.hasQueuedUnderCap?.({
          ...fairness,
          externalActiveByTenant: undefined,
        } as Parameters<NonNullable<typeof stores.rootQueue.hasQueuedUnderCap>>[0]) ??
        Promise.resolve(false),
    }),
  })),
);
