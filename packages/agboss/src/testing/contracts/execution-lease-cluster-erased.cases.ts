import { expect } from "vitest";
import { InterruptMode } from "../../app/interrupt-types.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ContractCase, ProbeCheck } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import type { ClusterLeaseSet } from "./execution-lease-cluster-data.js";

type Instances = ContractInstances<ClusterLeaseSet>;

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** An operator's free text: a person's data, which neither the database nor the cluster may keep once erased. */
const REASON = "Alice Example asked for it: call her on +1 555 0100";

/** The hook the publishing case reads (#1596). */
const PUBLISHES: ProbeCheck<ClusterLeaseSet> = {
  name: "ClusterLeaseSet.marksPublishedDuring",
  isPresent: (set) => set.marksPublishedDuring !== undefined,
  without: "that a mark refused on an erased tree publishes nothing to the cluster (#1604)",
};

/** Every mark write of the tree through `set`'s cluster store, each refused with `ExecutionError.Erased`. */
async function everyMarkRefused(set: ClusterLeaseSet): Promise<void> {
  const writes: readonly (() => Promise<unknown>)[] = [
    () => set.cluster.requestPause(TREE, { mode: InterruptMode.Immediate, reason: REASON }),
    () => set.cluster.requestCancel(TREE),
    () => set.cluster.requestStop(TREE, InterruptMode.Immediate),
    () => set.cluster.unpause(TREE),
    () => set.cluster.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable }),
    () => set.cluster.latchHoldLift(TREE),
    () => set.cluster.clearFrameworkHold(TREE),
  ];
  for (const write of writes) await expect(write()).rejects.toBeInstanceOf(ExecutionError.Erased);
}

/**
 * The marks of an erased tree through a cluster lease store (#1604): the database's row refuses each — an operator's
 * pause with its free-text reason, a cancel, a stop, an unpause, the framework's hold raised, latched and cleared — with
 * `ExecutionError.Erased`, and the cluster is told nothing: no push of the refused mark, so no reason reaches it. The
 * erasure itself takes the tree's hold: an erased tree is listed held by neither store.
 */
export const CLUSTER_ERASED_MARK_CASES: readonly ContractCase<ClusterLeaseSet>[] = [
  {
    name: "#1604: an erased tree's marks through the cluster store are refused (ExecutionError.Erased) — the database row as markErased left it, no reason anywhere",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.cluster.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: "before" });
      await second.cluster.markErased(TREE);
      const marks = await first.database.markedOf(TREE);

      await everyMarkRefused(first);
      await everyMarkRefused(second);

      expect(await second.database.markedOf(TREE)).toEqual(marks);
      expect(await first.cluster.markedOf(TREE)).toEqual(marks);
      expect(marks).toEqual({ isCancelRequested: false, pause: { mode: InterruptMode.AfterStep } });
    },
  },
  {
    name: "#1604: an erased held tree is held by nobody — markErased through the cluster store clears the hold in the database row, and neither store lists it",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.cluster.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
      expect((await second.cluster.listFrameworkHolds({ limit: 10 })).items).toHaveLength(1);

      await second.cluster.markErased(TREE);

      expect((await first.cluster.pauseOf(TREE)).hold).toBeUndefined();
      expect((await first.database.pauseOf(TREE)).hold).toBeUndefined();
      expect((await first.cluster.listFrameworkHolds({ limit: 10 })).items).toEqual([]);
      expect((await second.database.listFrameworkHolds({ limit: 10 })).items).toEqual([]);
    },
  },
  {
    name: "#1604: an erased tree's refused marks publish nothing to the cluster",
    probe: PUBLISHES,
    run: async ({ first, second }: Instances): Promise<void> => {
      await second.cluster.markErased(TREE);
      const set = first;
      if (set.marksPublishedDuring === undefined)
        throw new Error("the case reads marksPublishedDuring");

      expect(await set.marksPublishedDuring(TREE, () => everyMarkRefused(second))).toBe(0);
    },
  },
];
