import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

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
