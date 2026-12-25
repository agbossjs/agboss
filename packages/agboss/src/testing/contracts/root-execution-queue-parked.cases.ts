import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { keyedRoot, queuedRoot, rootsOfThread, TOMORROW } from "./queued-root.js";

const { Cancelled, Paused, Running } = ExecutionRecordStatus;
const at = (second: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, second));

/** The parked roots (#1890): `app.pause` of a root that never began takes it out of the queue, `app.unpause` puts it back in its place. */
const CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a queued root is parked once: no claim takes it, it is counted as parked, and it is queued again at its first place",
    run: async ({ clock, first, second }) => {
      const parked = queuedRoot("r-1", { queuedAt: at(1), ownerId: "owner-1" });
      await first.enqueue(parked);
      await first.enqueue(queuedRoot("r-2", { queuedAt: at(2) }));

      expect(await second.parkByTenantIdAndExecutionId("default", "r-1")).toBe(true);
      expect(await first.parkByTenantIdAndExecutionId("default", "r-1")).toBe(false);
      expect(await first.parkByTenantIdAndExecutionId("other", "r-2")).toBe(false);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toEqual({
        ...parked,
        status: Paused,
      });
      expect(await first.countByStatus()).toEqual({
        queued: 1,
        running: 0,
        parked: 1,
        oldestQueuedAt: at(2),
        queuedShadows: 0,
      });

      await clock.advance(seconds(60));
      expect(await first.unparkByTenantIdAndExecutionId("default", "r-1")).toBe(true);
      expect(await second.unparkByTenantIdAndExecutionId("default", "r-1")).toBe(false);
      expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-1", queuedAt: at(1) });
      expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-2" });
      expect(await second.claimNextQueued()).toBeUndefined();
    },
  },
  {
    name: "a claimed root is parked only by the claim it is: the claimed time must match, and the claim is gone with it",
    run: async ({ clock, first, second }) => {
      await first.enqueue(queuedRoot("r-1"));
      const earlier = (await first.claimNextQueued())?.claimedAt ?? new Date(0);
      await first.requeueIfClaimed("default", "r-1", earlier);
      await clock.advance(seconds(1));
      const claimedAt = (await second.claimNextQueued())?.claimedAt ?? new Date(0);

      expect(await first.parkByTenantIdAndExecutionId("default", "r-1")).toBe(false);
      expect(await first.parkByTenantIdAndExecutionId("default", "r-1", earlier)).toBe(false);
      expect(await second.parkByTenantIdAndExecutionId("default", "r-1", claimedAt)).toBe(true);
      expect(await second.parkByTenantIdAndExecutionId("default", "r-1", claimedAt)).toBe(false);

      const row = await first.findByTenantIdAndExecutionId("default", "r-1");
      expect(row).toMatchObject({ status: Paused });
      expect([row?.instanceId, row?.claimedAt, row?.endedAt]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      // the claim it was changes nothing any more
      expect(await second.requeueIfClaimed("default", "r-1", claimedAt)).toBe(false);
      expect(await second.completeByTenantIdAndExecutionId("default", "r-1", Cancelled)).toBe(
        false,
      );
    },
  },
  {
    name: "a root that began and rests at a pause is not parked: neither listed, counted, nor queued again",
    run: async ({ first }) => {
      await first.enqueue(queuedRoot("r-1"));
      await first.claimNextQueued();
      await first.completeByTenantIdAndExecutionId("default", "r-1", Paused);

      expect(await first.parkByTenantIdAndExecutionId("default", "r-1")).toBe(false);
      expect(await first.unparkByTenantIdAndExecutionId("default", "r-1")).toBe(false);
      expect((await first.findParked(10)).items).toEqual([]);
      expect(await first.countByStatus()).toMatchObject({ queued: 0, running: 0, parked: 0 });
      expect(await first.findOpenByThread(rootsOfThread())).toEqual([]);
      expect(await first.withdrawQueuedByExecutionId("default", "r-1")).toBe(false);
    },
  },
  {
    name: "a claim and a park of one root never both win",
    run: async ({ first, second }) => {
      for (let turn = 0; turn < 10; turn += 1) {
        const id = `r-${String(turn)}`;
        await first.enqueue(queuedRoot(id));
        const [claimed, isParked] = await Promise.all([
          first.claimNextQueued(),
          second.parkByTenantIdAndExecutionId("default", id),
        ]);
        expect([claimed !== undefined, isParked]).toContain(false);
        expect([claimed !== undefined, isParked]).toContain(true);
        const row = await first.findByTenantIdAndExecutionId("default", id);
        expect(row?.status).toBe(isParked ? Paused : Running);
      }
    },
  },
  {
    name: "a parked root is open on its thread, and is withdrawn as a queued one",
    run: async ({ first, second }) => {
      await first.enqueue(queuedRoot("r-1"));
      await first.enqueue(keyedRoot("r-2", "key-1", "print-1", TOMORROW));
      for (const id of ["r-1", "r-2"]) await first.parkByTenantIdAndExecutionId("default", id);

      const open = await second.findOpenByThread(rootsOfThread());
      expect(open.map((row) => row.executionId).sort()).toEqual(["r-1", "r-2"]);
      // the key replays the root that waits
      expect(await first.enqueue(keyedRoot("r-3", "key-1", "print-1", TOMORROW))).toMatchObject({
        kind: "replayed",
        row: { executionId: "r-2", status: Paused },
      });

      for (const id of ["r-1", "r-2"])
        expect(await second.withdrawQueuedByExecutionId("default", id)).toBe(true);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("default", "r-2")).toMatchObject({
        status: Cancelled,
        payload: null,
      });
      expect(await first.unparkByTenantIdAndExecutionId("default", "r-2")).toBe(false);
    },
  },
  {
    name: "a parked root keeps its schedule slot, and no retention removes it",
    run: async ({ first }) => {
      await first.enqueue(queuedRoot("r-1", { scheduleSlotKey: "slot-1" }));
      await first.parkByTenantIdAndExecutionId("default", "r-1");

      expect(await first.enqueue(queuedRoot("r-2", { scheduleSlotKey: "slot-1" }))).toEqual({
        kind: "slot-taken",
        executionId: "r-1",
      });
      expect(await first.deleteExpiredBefore(new Date("2036-01-01T00:00:00Z"))).toBe(0);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: Paused,
      });
    },
  },
  {
    name: "the parked roots are read a page at a time, and an experiment that ends lets go of its parked roots",
    run: async ({ first }) => {
      const pinnedA = {
        experimentId: "e-1",
        variantId: "v-a",
        targetBuildId: "b-1",
        targetProfile: "p-1",
      };
      const pinnedB = { ...pinnedA, variantId: "v-b", targetBuildId: "b-2" };
      await first.enqueue(queuedRoot("r-1", pinnedA));
      await first.enqueue(queuedRoot("r-2", { ...pinnedA, isShadowDryRun: true }));
      await first.enqueue(queuedRoot("r-3", pinnedB));
      await first.enqueue(queuedRoot("r-4"));
      await first.enqueue(queuedRoot("r-5", pinnedA));
      for (const id of ["r-1", "r-2", "r-3"])
        await first.parkByTenantIdAndExecutionId("default", id);

      const page = await first.findParked(2);
      const rest = await first.findParked(2, page.nextCursor);
      expect([page, rest].map(({ items }) => items.map((row) => row.executionId))).toEqual([
        ["r-1", "r-2"],
        ["r-3"],
      ]);
      expect(rest.nextCursor).toBeUndefined();

      expect(await first.releasePinnedBuildForExperiment("e-1", "v-a")).toBe(3);
      expect(await first.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
      const freed = await first.findByTenantIdAndExecutionId("default", "r-1");
      expect([
        freed?.status,
        freed?.targetBuildId,
        freed?.targetProfile,
        freed?.experimentId,
        freed?.variantId,
      ]).toEqual([Paused, undefined, undefined, undefined, undefined]);
      // a parked root of another variant stays pinned
      expect(await first.findByTenantIdAndExecutionId("default", "r-3")).toMatchObject({
        status: Paused,
        experimentId: "e-1",
        variantId: "v-b",
        targetBuildId: "b-2",
      });
      expect(await first.countByStatus()).toMatchObject({ queued: 2, parked: 2 });
      expect((await first.claimNextQueued())?.status).toBe(Running);
    },
  },
];

export const rootQueueParkedCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  CASES;
