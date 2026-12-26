import { expect } from "vitest";
import { InterruptMode } from "../../app/interrupt-types.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ContractCase } from "./define.js";
import {
  LEASE,
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  nothingHeld,
  ownersTrees,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";
import { steerRecordingOf } from "./execution-lease-steer.cases.js";

/**
 * A collected tree stays collected (#1689 review): the lease sweep records the tree's last token when it removes the lease
 * row, so the tree is never taken again — no token restarts at 1 for a zombie of the old token 1 to write under — and,
 * once its fence row went too, no operator's mark, steer or erasure writes a keyless fence row for it again, and a tenant's
 * listing does not show it as a tree no key names.
 */

const tenantsTrees = async (store: ExecutionLeaseRepository): Promise<string[]> =>
  rootsOf(
    (await store.treesOfScope({ kind: ErasureKind.Tenant, tenantId: TENANT }, { limit: 50 })).items,
  );

export const LEASE_FENCE_GC_COLLECTED_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689 restart: a tree whose lease row the sweep removed is never taken again — not after the lease GC, not after the fence GC — and the old holder's calls find no lease",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const lease = await endedTree(first, "restart");
      await leasesSwept(instances);

      expect(await second.acquire(TENANT, "restart", LEASE)).toBeUndefined();
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["restart"]);
      expect(await second.acquire(TENANT, "restart", LEASE)).toBeUndefined();
      expect(await first.acquire(TENANT, "restart", LEASE)).toBeUndefined();
      expect(await first.renew(lease, LEASE)).toBeUndefined();
    },
  },
  {
    name: "#1689 erasure listing: a collected tree is not listed again as a tree no key names (a tenant's listing), so an owner's or a thread's erasure reports no false 'not selected' tree",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "listed");
      await leasesSwept(instances);
      expect(await tenantsTrees(first)).toEqual(["listed"]);

      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["listed"]);

      expect(await tenantsTrees(first)).toEqual([]);
      expect(await ownersTrees(first, "owner-of-listed")).toEqual([]);
    },
  },
  {
    name: "#1689 re-review: a claim under a collected tree and a hold of it write no fence row — the claim is no new id, the hold is refused",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "claimed-again");
      await leasesSwept(instances);
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual([
        "claimed-again",
      ]);
      const tree = { tenantId: TENANT, rootExecutionId: "claimed-again" };

      expect(
        await first.claimExecutionId({
          tenantId: TENANT,
          executionId: "claimed-again/late-child",
          rootExecutionId: "claimed-again",
          ownerId: "owner-of-claimed-again",
          threadId: "thread-of-claimed-again",
        }),
      ).toBe(false);
      await expect(
        first.raiseFrameworkHold(tree, {
          reason: HoldReason.CheckpointUnreadable,
          heldByBuildId: "build-a",
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ExecutionError.Erased &&
          error.details?.effect === "raiseFrameworkHold" &&
          error.details.rootExecutionId === "claimed-again",
      );
      expect(await tenantsTrees(second)).toEqual([]);
      expect(await ownersTrees(second, "owner-of-claimed-again")).toEqual([]);
    },
  },
  {
    name: "#1689 operator marks: a cancel, a stop, a pause, a steer and an erasure's mark of a collected tree write no fence row for it again",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "marked");
      await leasesSwept(instances);
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["marked"]);
      const tree = { tenantId: TENANT, rootExecutionId: "marked" };

      // a collected tree is over: the cancel is answered, and nothing is written
      expect(await first.requestCancel(tree)).toBe(true);
      // one bound to a hold (#1552) is not: nobody holds a collected tree, at any epoch
      expect(await first.requestCancel(tree, undefined, { expectedHoldEpoch: 1 })).toBe(false);
      expect(await first.requestStop(tree, InterruptMode.Immediate)).toBe(true);
      await first.requestPause(tree, { mode: InterruptMode.Immediate, reason: "late" });
      expect(await first.recordSteer(tree, steerRecordingOf("late-steer"))).toStrictEqual({
        superseded: undefined,
      });
      // nothing newly erased: a collected tree holds nothing
      expect(
        await first.markErased({ ...tree, ownerId: "owner-of-marked", threadId: undefined }),
      ).toBe(false);

      expect(await tenantsTrees(second)).toEqual([]);
      expect(await ownersTrees(second, "owner-of-marked")).toEqual([]);
      expect(await second.pendingSteerOf(tree)).toBeUndefined();
      expect(await second.acquire(TENANT, "marked", LEASE)).toBeUndefined();
    },
  },
];
