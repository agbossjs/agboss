import { expect } from "vitest";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { liftBoundToEpochCase } from "./execution-lease-hold-epoch.cases.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

type Instances = ContractInstances<ExecutionLeaseRepository>;

const LEASE = seconds(30);
const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

async function takenBy(store: ExecutionLeaseRepository): Promise<ExecutionLease> {
  const held = await store.acquire("default", "root-1", LEASE);
  if (held === undefined) throw new Error("the first acquire of a free tree must take its lease");
  return held;
}

/**
 * The framework's hold of a tree (#1458, `raiseFrameworkHold` / `listFrameworkHolds`, the `hold` of `pauseOf`):
 * its own slot beside the operator's pause on the tree's fence row. Raising it is durable once it resolves,
 * rises `holdEpoch` and fences the root lease's token (`Immediate`); a repeat on a held tree changes nothing
 * and keeps the first reason; a `reclaim` while it is set inherits the fence; it leaves the operator's pause
 * and the lease as they were. What the fence refuses is the fencing stores' contract.
 */
export const LEASE_HOLD_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1458: pauseOf has no hold for a tree never held; raiseFrameworkHold is read by both instances with its reason, build, epoch 1 and no liftAt — and fences the row's current token",
    run: async ({ first, second }: Instances): Promise<void> => {
      expect((await first.pauseOf(TREE)).hold).toBeUndefined();
      const held = await takenBy(first);

      const raised = await second.raiseFrameworkHold(TREE, {
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "build-a",
      });

      expect(raised).toMatchObject({
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "build-a",
        liftAt: null,
        holdEpoch: 1,
      });
      expect(typeof raised.heldAt).toBe("number");
      expect((await first.pauseOf(TREE)).hold).toEqual(raised);
      expect((await first.pauseOf(TREE)).fencedThroughToken).toBe(held.token);
      expect((await first.pauseOf(TREE)).pause).toBeUndefined();
      expect((await first.pauseOf({ ...TREE, rootExecutionId: "root-2" })).hold).toBeUndefined();
      expect((await first.pauseOf({ ...TREE, tenantId: "acme" })).hold).toBeUndefined();
    },
  },
  {
    name: "#1458: a repeat on a held tree changes nothing — the first reason, heldAt and epoch stay; the hold is no lease operation (the holder renews and releases, the next take is token + 1, above the fence)",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      const held = await takenBy(first);
      const raised = await second.raiseFrameworkHold(TREE, {
        reason: HoldReason.RequiredInputMissing,
      });
      await clock.advance(seconds(5));

      const again = await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.RestoredValueInvalid,
        heldByBuildId: "other",
      });

      expect(again).toEqual(raised);
      expect(await first.renew(held, LEASE)).toBe(LEASE);
      await first.release(held);
      const next = await second.acquire("default", "root-1", LEASE);
      expect(next).toMatchObject({ token: held.token + 1 });
      expect((await second.pauseOf(TREE)).fencedThroughToken).toBe(held.token);
    },
  },
  {
    name: "#1458: the hold and an operator's pause are two slots — setting one leaves the other, the fence only rises (GREATEST), and an AfterStep pause raises none",
    run: async ({ first, second }: Instances): Promise<void> => {
      const held = await takenBy(first);
      await first.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: "maintenance" });
      expect((await first.pauseOf(TREE)).fencedThroughToken).toBeUndefined();

      await second.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable });

      const marks = await first.pauseOf(TREE);
      expect(marks.pause).toEqual({ reason: "maintenance", mode: InterruptMode.AfterStep });
      expect(marks.hold?.reason).toBe(HoldReason.CheckpointUnreadable);
      expect(marks.fencedThroughToken).toBe(held.token);
      await second.unpause(TREE);
      expect((await first.pauseOf(TREE)).hold?.reason).toBe(HoldReason.CheckpointUnreadable);
      expect((await first.pauseOf(TREE)).fencedThroughToken).toBe(held.token);
    },
  },
  {
    name: "#1859: markedOf answers the hold and the pause beside the cancel and stop marks as soon as each write resolved, on both instances, and none of them once each is cleared",
    run: async ({ first, second }: Instances): Promise<void> => {
      const hold = await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.CheckpointUnreadable,
      });
      expect(await second.markedOf(TREE)).toMatchObject({ isCancelRequested: false, hold });
      await second.requestPause(TREE, { mode: InterruptMode.AfterStep });
      const pause = { mode: InterruptMode.AfterStep };
      expect(await first.markedOf(TREE)).toMatchObject({ isCancelRequested: false, hold, pause });

      await first.clearFrameworkHold(TREE);
      const paused = await second.markedOf(TREE);
      expect([paused.hold, paused.pause]).toEqual([undefined, pause]);
      await second.unpause(TREE);
      const { isCancelRequested, stop, pause: left } = await first.markedOf(TREE);
      expect([isCancelRequested, stop, left]).toEqual([false, undefined, undefined]);
    },
  },
  {
    name: "#1458: a reclaim while the hold is set inherits the fence — fencedThroughToken is the reclaimed token, read from both instances",
    run: async ({ first, second }: Instances): Promise<void> => {
      const held = await takenBy(first);
      await first.yield(held);
      await second.raiseFrameworkHold(TREE, { reason: HoldReason.RequiredInputMissing });
      expect((await second.pauseOf(TREE)).fencedThroughToken).toBe(held.token);

      const fenced = await first.reclaim(held, LEASE);

      expect(fenced).toMatchObject({ token: held.token + 1 });
      expect((await second.pauseOf(TREE)).fencedThroughToken).toBe(fenced?.token);
    },
  },
  {
    name: "#1458: a hold before the tree's first acquire is a seed row — the first take is token 1, no takeover",
    run: async ({ first, second }: Instances): Promise<void> => {
      await second.raiseFrameworkHold(TREE, { reason: HoldReason.RestoredValueInvalid });

      const taken = await first.acquire("default", "root-1", LEASE);

      expect(taken).toMatchObject({ token: 1 });
      expect(taken?.takenOverFrom).toBeUndefined();
      expect((await first.pauseOf(TREE)).hold?.holdEpoch).toBe(1);
    },
  },
  {
    name: "#1458: clearFrameworkHold removes the hold — pauseOf has none, the fence stays, a clear of a tree not held is a no-op, and a hold raised again is epoch 2",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.clearFrameworkHold(TREE);
      expect(await first.pauseOf(TREE)).toEqual({});
      const held = await takenBy(first);
      await first.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable });

      await second.clearFrameworkHold(TREE);

      const marks = await first.pauseOf(TREE);
      expect(marks.hold).toBeUndefined();
      expect(marks.fencedThroughToken).toBe(held.token);
      const again = await second.raiseFrameworkHold(TREE, {
        reason: HoldReason.RequiredInputMissing,
      });
      expect(again).toMatchObject({ reason: HoldReason.RequiredInputMissing, holdEpoch: 2 });
      expect((await first.listFrameworkHolds({ limit: 10 })).items).toHaveLength(1);
    },
  },
  {
    name: "#1458: latchHoldLift latches the lift's start once — none for a tree not held; the first instant stays for every retry, from either instance, and the hold stays set until it is cleared; a hold raised again latches anew",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      expect(await first.latchHoldLift(TREE)).toBeUndefined();
      const raised = await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.CheckpointUnreadable,
      });

      await clock.advance(seconds(10));
      const latched = await second.latchHoldLift(TREE);
      await clock.advance(seconds(10));
      const retried = await first.latchHoldLift(TREE);

      expect(latched).toMatchObject({ holdEpoch: 1, heldAt: raised.heldAt });
      expect(latched?.liftAt).toBe(raised.heldAt + 10_000);
      expect(retried).toEqual(latched);
      expect((await first.pauseOf(TREE)).hold).toEqual(latched);
      await second.clearFrameworkHold(TREE);
      expect(await first.latchHoldLift(TREE)).toBeUndefined();
      await first.raiseFrameworkHold(TREE, { reason: HoldReason.RequiredInputMissing });
      await clock.advance(seconds(3));
      expect((await second.latchHoldLift(TREE))?.holdEpoch).toBe(2);
      expect((await first.pauseOf(TREE)).hold?.liftAt).toBe(raised.heldAt + 23_000);
    },
  },
  liftBoundToEpochCase,
  {
    name: "#1458: listFrameworkHolds pages the held trees in (tenantId, rootExecutionId) order with a cursor, filters by tenant, reason and build, and lists nothing for trees never held",
    run: async ({ first, second }: Instances): Promise<void> => {
      expect(await first.listFrameworkHolds({ limit: 10 })).toEqual({ items: [] });
      await first.raiseFrameworkHold(
        { tenantId: "acme", rootExecutionId: "b" },
        { reason: HoldReason.RequiredInputMissing, heldByBuildId: "build-1" },
      );
      await second.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: "a" },
        { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-2" },
      );
      await second.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: "c" },
        { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-1" },
      );

      const page = await first.listFrameworkHolds({ limit: 2 });
      expect(page.items.map((one) => [one.tenantId, one.rootExecutionId])).toEqual([
        ["acme", "b"],
        ["default", "a"],
      ]);
      const rest = await first.listFrameworkHolds({ limit: 2, after: page.next });
      expect(rest.items.map((one) => one.rootExecutionId)).toEqual(["c"]);
      expect(rest.next).toBeUndefined();
      expect(
        (await first.listFrameworkHolds({ limit: 10, tenantId: "default" })).items,
      ).toHaveLength(2);
      expect(
        (await first.listFrameworkHolds({ limit: 10, reason: HoldReason.RequiredInputMissing }))
          .items,
      ).toHaveLength(1);
      expect(
        (await first.listFrameworkHolds({ limit: 10, heldByBuildId: "build-1" })).items,
      ).toHaveLength(2);
    },
  },
];
