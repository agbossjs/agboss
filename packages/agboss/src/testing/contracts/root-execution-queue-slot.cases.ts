import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ContractCase } from "./define.js";
import { definedOf } from "../../infrastructure/clock.js";
import { ms, seconds } from "../../units/index.js";
import { queuedRoot as root, rootsOfThread } from "./queued-root.js";

const SLOT = "shop:daily-schedule:1767600000000";

/** The slot of a schedule (#1615): a root enqueued under a `scheduleSlotKey` is queued once, whichever instance asks. */
const ROOT_QUEUE_SLOT_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a schedule slot is queued once: the second root of the same slot key is slot-taken, whichever instance asks, and writes nothing",
    run: async ({ first, second }) => {
      expect(await first.enqueue(root("r-1", { scheduleSlotKey: SLOT }))).toMatchObject({
        kind: "enqueued",
      });

      const again = await second.enqueue(root("r-2", { scheduleSlotKey: SLOT }));

      expect(again).toEqual({ kind: "slot-taken", executionId: "r-1" });
      expect(await second.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
    },
  },
  {
    name: "of two instances racing for one slot exactly one root is queued",
    run: async ({ first, second }) => {
      const outcomes = await Promise.all([
        first.enqueue(root("r-1", { scheduleSlotKey: SLOT })),
        second.enqueue(root("r-2", { scheduleSlotKey: SLOT })),
      ]);

      expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(["enqueued", "slot-taken"]);
      const found = await Promise.all(
        ["r-1", "r-2"].map((id) => first.findByTenantIdAndExecutionId("default", id)),
      );
      expect(found.filter((row) => row !== undefined)).toHaveLength(1);
    },
  },
  {
    name: "another slot key, and a root with no slot key, are queued beside it",
    run: async ({ first }) => {
      await first.enqueue(root("r-1", { scheduleSlotKey: SLOT }));

      expect(await first.enqueue(root("r-2", { scheduleSlotKey: `${SLOT}1` }))).toMatchObject({
        kind: "enqueued",
      });
      expect(await first.enqueue(root("r-3"))).toMatchObject({ kind: "enqueued" });
      expect(await first.enqueue(root("r-4"))).toMatchObject({ kind: "enqueued" });
    },
  },
  {
    name: "a slot stays taken once its root was claimed and ended",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1", { scheduleSlotKey: SLOT }));
      await first.claimNextQueued();
      await first.completeByTenantIdAndExecutionId(
        "default",
        "r-1",
        ExecutionRecordStatus.Answered,
      );

      expect(await second.enqueue(root("r-2", { scheduleSlotKey: SLOT }))).toEqual({
        kind: "slot-taken",
        executionId: "r-1",
      });
    },
  },
  {
    name: "a slot another tenant's root holds is taken, and the answer says nothing of that root",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1", { scheduleSlotKey: SLOT, tenantId: "former" }));

      expect(await second.enqueue(root("r-2", { scheduleSlotKey: SLOT }))).toEqual({
        kind: "slot-taken",
        executionId: undefined,
      });
      expect(await second.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
    },
  },
  {
    name: "a queued root of a slot that is withdrawn stays Cancelled with no payload, by its id and by its thread, and its slot stays taken",
    run: async ({ first, second }) => {
      const threads = ["thread-1", "thread-2"];
      for (const [index, threadId] of threads.entries())
        await first.enqueue(
          root(`r-${String(index)}`, { threadId, scheduleSlotKey: `${SLOT}${String(index)}` }),
        );

      expect(await second.withdrawQueuedByExecutionId("default", "r-0")).toBe(true);
      const withdrawn = await second.withdrawQueuedByThread(
        rootsOfThread({ threadId: "thread-2" }),
      );
      expect(withdrawn.map(({ executionId }) => executionId)).toEqual(["r-1"]);

      for (const index of [0, 1]) {
        const id = `r-${String(index)}`;
        expect(await first.findByTenantIdAndExecutionId("default", id)).toMatchObject({
          ...{ status: ExecutionRecordStatus.Cancelled, payload: null },
        });
        const slot = { scheduleSlotKey: `${SLOT}${String(index)}` };
        expect(await first.enqueue(root("r-9", slot))).toEqual({
          ...{ kind: "slot-taken", executionId: id },
        });
        expect(await first.enqueue(root(id, slot))).toMatchObject({ kind: "replayed" });
      }
      expect(await first.claimNextQueued()).toBeUndefined();
    },
  },
  {
    name: "the retention leaves the ended rows of the roots it is told to keep, of their tenant alone",
    run: async ({ first, second, clock }) => {
      for (const tenantId of ["default", "other"])
        for (const id of ["r-1", "r-2"]) await first.enqueue(root(id, { tenantId }));
      for (let left = 4; left > 0; left -= 1) {
        const one = definedOf(await first.claimNextQueued(), "four roots wait");
        await first.completeByTenantIdAndExecutionId(
          ...([one.tenantId, one.executionId, ExecutionRecordStatus.Answered] as const),
        );
      }
      await clock.advance(seconds(5));

      const kept = [{ tenantId: "default", executionId: "r-1" }];
      expect(await second.deleteExpiredBefore(clock.now(), kept)).toBe(3);

      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toBeDefined();
      expect(await second.deleteExpiredBefore(clock.now(), [])).toBe(1);
    },
  },
  {
    name: "a root that comes at its enqueueUntil or later, by the store's time, is late: nothing is written, and its slot is free",
    run: async ({ first, second, clock }) => {
      const enqueueUntil = new Date(clock.now().getTime() + seconds(30));
      const slot = { scheduleSlotKey: SLOT, enqueueUntil };
      await clock.advance(ms(seconds(30) - 1));
      expect(
        await first.enqueue(root("r-0", { scheduleSlotKey: `${SLOT}1`, enqueueUntil })),
      ).toMatchObject({ kind: "enqueued" });

      await clock.advance(ms(1));
      expect(await first.enqueue(root("r-1", slot))).toEqual({ kind: "late" });
      await clock.advance(seconds(5));
      expect(await second.enqueue(root("r-1", slot))).toEqual({ kind: "late" });

      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toBeUndefined();
      expect(await second.enqueue(root("r-2", { scheduleSlotKey: SLOT }))).toMatchObject({
        kind: "enqueued",
      });
    },
  },
  {
    name: "what is there already is told before late: the root itself a replay, another one of its slot the slot taken",
    run: async ({ first, second, clock }) => {
      const enqueueUntil = new Date(clock.now().getTime() + seconds(30));
      const slot = { scheduleSlotKey: SLOT, enqueueUntil };
      await first.enqueue(root("r-1", slot));
      await clock.advance(seconds(31));

      expect(await second.enqueue(root("r-1", slot))).toMatchObject({ kind: "replayed" });
      expect(await second.enqueue(root("r-2", slot))).toEqual({
        kind: "slot-taken",
        executionId: "r-1",
      });
    },
  },
  {
    name: "enqueueUntil is for the save alone: a row that was in time waits as long as it has to, and does not tell it",
    run: async ({ first, second, clock }) => {
      const enqueueUntil = new Date(clock.now().getTime() + seconds(30));
      await first.enqueue(root("r-1", { scheduleSlotKey: SLOT, enqueueUntil }));
      await clock.advance(seconds(60));

      const claimed = definedOf(await second.claimNextQueued(), "the root still waits");
      expect([claimed.executionId, claimed.enqueueUntil]).toEqual(["r-1", undefined]);
    },
  },
  {
    name: "the same root enqueued again is a replay, not a slot taken",
    run: async ({ first }) => {
      await first.enqueue(root("r-1", { scheduleSlotKey: SLOT }));

      expect(await first.enqueue(root("r-1", { scheduleSlotKey: SLOT }))).toMatchObject({
        kind: "replayed",
      });
    },
  },
];

export const rootQueueSlotCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  ROOT_QUEUE_SLOT_CASES;
