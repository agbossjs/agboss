import { expect } from "vitest";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { seconds } from "../../units/index.js";
import type { ContractCase, ProbeCheck } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import type { ClusterLeaseSet } from "./execution-lease-cluster-data.js";

type Instances = ContractInstances<ClusterLeaseSet>;

const LEASE = seconds(30);
const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** The hook the publishing cases read (#1596). */
const PUBLISHES: ProbeCheck<ClusterLeaseSet> = {
  name: "ClusterLeaseSet.marksPublishedDuring",
  isPresent: (set) => set.marksPublishedDuring !== undefined,
  without:
    "that a cancel bound to a hold's epoch the database refuses publishes nothing to the cluster (#1552, #1596)",
};

/** How many times the cluster was told the tree's marks while `act` ran, by the set's hook. */
const publishedDuring = (set: ClusterLeaseSet, act: () => Promise<void>): Promise<number> => {
  if (set.marksPublishedDuring === undefined)
    throw new Error("the case reads marksPublishedDuring");
  return set.marksPublishedDuring(TREE, act);
};

/** A cancel bound to `epoch` that the database must refuse: it answers false. */
const refusedCancel = (set: ClusterLeaseSet, epoch: number) => async (): Promise<void> => {
  expect(await set.cluster.requestCancel(TREE, undefined, { expectedHoldEpoch: epoch })).toBe(
    false,
  );
};

/**
 * A cancel bound to a hold's epoch (#1552) through the cluster (#1596): the database's row decides it, and a refusal
 * changes nothing anywhere — not the row's marks, not the mirrored lease, and nothing is pushed to the cluster, whose
 * push wakes every watcher of the tree for a cancel that never happened.
 */
export const CLUSTER_BOUND_CANCEL_CASES: readonly ContractCase<ClusterLeaseSet>[] = [
  {
    name: "#1596: a refused bound cancel writes nothing — the database row's marks and the mirrored lease are as they were, the tree not cancelled",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.cluster.acquire("default", "root-1", LEASE);
      const raised = await first.cluster.raiseFrameworkHold(TREE, {
        reason: HoldReason.NoCompatibleBuild,
      });
      await first.cluster.latchHoldLift(TREE);
      const before = {
        marks: await first.database.markedOf(TREE),
        lease: await first.database.mirroredLeaseOf(TREE),
      };

      await refusedCancel(second, raised.holdEpoch)();
      await refusedCancel(second, raised.holdEpoch + 1)();

      expect({
        marks: await second.database.markedOf(TREE),
        lease: await second.database.mirroredLeaseOf(TREE),
      }).toEqual(before);
      expect(await second.cluster.isCancelRequested(TREE)).toBe(false);
    },
  },
  {
    name: "#1596: a refused bound cancel publishes nothing to the cluster — never held, its lift latched, held again past its epoch; a granted one publishes once",
    probe: PUBLISHES,
    run: async ({ first, second }: Instances): Promise<void> => {
      expect(await publishedDuring(first, refusedCancel(second, 1))).toBe(0);
      const raised = await first.cluster.raiseFrameworkHold(TREE, {
        reason: HoldReason.RestoredValueInvalid,
      });
      await first.cluster.latchHoldLift(TREE);
      expect(await publishedDuring(first, refusedCancel(second, raised.holdEpoch))).toBe(0);
      await first.cluster.clearFrameworkHold(TREE);
      const again = await first.cluster.raiseFrameworkHold(TREE, {
        reason: HoldReason.RestoredValueInvalid,
      });
      expect(await publishedDuring(second, refusedCancel(first, raised.holdEpoch))).toBe(0);

      const granted = await publishedDuring(second, async () => {
        expect(
          await first.cluster.requestCancel(TREE, undefined, {
            expectedHoldEpoch: again.holdEpoch,
          }),
        ).toBe(true);
      });

      expect(granted).toBe(1);
      expect(await second.cluster.isCancelRequested(TREE)).toBe(true);
    },
  },
];
