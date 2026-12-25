import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractCase } from "./define.js";
import { rowsOf, type FairnessSubject } from "./queue-fairness-subject.js";

type Store = RootExecutionQueueRepository;

const WEIGHTED: QueueClaimFairness = { strategy: QueueBalancingStrategy.TenantWeighted };

/** What happens to the parked root next, and what `A` is served first after it. */
const ENDS = [
  {
    how: "queued again and parked as a queued one after it",
    then: async (store: Store): Promise<void> => {
      expect(await store.unparkByTenantIdAndExecutionId("A", "A-1")).toBe(true);
      expect(await store.parkByTenantIdAndExecutionId("A", "A-1")).toBe(true);
      expect(await store.unparkByTenantIdAndExecutionId("A", "A-1")).toBe(true);
    },
    next: "A-1",
  },
  {
    how: "cancelled while it is parked",
    then: async (store: Store): Promise<void> => {
      expect(await store.withdrawQueuedByExecutionId("A", "A-1")).toBe(true);
    },
    next: "A-3",
  },
];

/**
 * #1890 beside #1616: `A` was charged a quarter for A-1 and a whole claim for A-2; then A-1 is parked. With the quarter back `A` is
 * served after three of B's roots; after four when it kept the charge, after two when it got it back twice.
 */
export const parkedFairnessCases = (
  roots: FairnessSubject<Store>,
): readonly ContractCase<Store>[] =>
  ENDS.map(({ how, then, next }) => ({
    name: `fair claim (#1616): a claimed root that is parked gives its tenant the charge back exactly once: ${how} (#1890)`,
    run: async ({ first, second }) => {
      const rows = [...rowsOf("A", 1, 0, 4), ...rowsOf("A", 2, 1, 1, 2), ...rowsOf("B", 6, 10, 4)];
      for (const row of rows) await roots.save(first, row);
      const onlyA = { ...WEIGHTED, excludeTenantIds: ["B"] };
      expect(await roots.claim(first, onlyA)).toBe("A-1");
      const stored = await first.findByTenantIdAndExecutionId("A", "A-1");
      // no claim was made at the fallback, so a store that keeps no `claimedAt` parks nothing
      const claimedAt = stored?.claimedAt ?? new Date(0);
      expect(await roots.claim(first, onlyA)).toBe("A-2");

      expect(await first.parkByTenantIdAndExecutionId("A", "A-1", claimedAt)).toBe(true);
      // the worker does not know whether its park was written, and asks again
      expect(await second.parkByTenantIdAndExecutionId("A", "A-1", claimedAt)).toBe(false);
      await then(second);
      expect(await second.parkByTenantIdAndExecutionId("A", "A-1", claimedAt)).toBe(false);
      expect(await second.requeueIfClaimed("A", "A-1", claimedAt)).toBe(false);

      for (const id of ["B-1", "B-2", "B-3", next])
        expect(await roots.claim(first, WEIGHTED)).toBe(id);
    },
  }));
