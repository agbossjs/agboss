import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import type { ContractCase } from "./define.js";
import { keyedRoot as keyed, queuedRoot as root, TOMORROW } from "./queued-root.js";
import { minutes } from "../../units/index.js";

/** Erases the whole tenant `default` through the store's own `eraseData` (#1471): what an erasure does to its rows. */
const erased = async (queue: RootExecutionQueueRepository): Promise<void> => {
  const eraseData: unknown = Reflect.get(queue, "eraseData");
  if (typeof eraseData !== "function") throw new Error("the store has no eraseData");
  const target: ErasureTarget = {
    scope: { kind: ErasureKind.Tenant, tenantId: "default" },
    keys: () => Promise.resolve({ roots: [], threads: [] }),
  };
  await (eraseData as (target: ErasureTarget) => Promise<unknown>).call(queue, target);
};

/** The business key of a root that gave it back (#1609), and of one that was erased (#1471): the first is free, the second is not. */
const KEY_FREED_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a business key released from a root is free: the row stays as it is, whatever its status, and replays nothing",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", null));
      await second.releaseKey("default", "r-1");

      expect(await first.enqueue(keyed("r-2", "key-a", "print-9", TOMORROW))).toMatchObject({
        kind: "enqueued",
        row: { executionId: "r-2" },
      });
      // still a queued root, which a claim takes and its claimer ends
      expect(await second.claimNextQueued()).toMatchObject({
        executionId: "r-1",
        payload: root("r-1").payload,
      });
      expect(
        await second.completeByTenantIdAndExecutionId(
          "default",
          "r-1",
          ExecutionRecordStatus.Failed,
        ),
      ).toBe(true);
      // the key is the second root's: releasing the first one's again, or an unknown root's, changes nothing
      await second.releaseKey("default", "r-1");
      await second.releaseKey("default", "r-none");
      expect(await first.enqueue(keyed("r-3", "key-a", "print-9", TOMORROW))).toMatchObject({
        kind: "replayed",
        row: { executionId: "r-2" },
      });
    },
  },
  {
    name: "a claimed root's business key is released too, and only its own tenant's: the same id and key of another tenant still replays",
    run: async ({ first, second }) => {
      const ofTenant = (tenantId: string, id: string) => ({
        ...keyed(id, "key-a", "print-1", TOMORROW),
        tenantId,
      });
      await first.enqueue(ofTenant("default", "r-1"));
      expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-1" });
      await first.enqueue(ofTenant("other", "r-1"));

      await second.releaseKey("default", "r-1");

      expect(await first.enqueue(ofTenant("default", "r-2"))).toMatchObject({
        kind: "enqueued",
        row: { executionId: "r-2" },
      });
      expect(await first.enqueue(ofTenant("other", "r-2"))).toMatchObject({
        kind: "replayed",
        row: { tenantId: "other", executionId: "r-1" },
      });
    },
  },
  {
    name: "an erased root keeps its business key: released, it still refuses a replay",
    run: async ({ first }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));
      await erased(first);
      await first.releaseKey("default", "r-1");

      expect(await first.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW))).toEqual({
        kind: "erased",
      });
    },
  },
  {
    name: "an erased root's business key is refused, never replayed: the tombstoned row is not handed back (#1471)",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));
      await first.enqueue(root("r-plain"));

      await erased(second);

      expect(await first.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW))).toEqual({
        kind: "erased",
      });
      expect(await first.enqueue(keyed("r-3", "key-a", "print-9", TOMORROW))).toEqual({
        kind: "erased",
      });
      expect(await first.enqueue(keyed("r-1", "key-b", "print-1", TOMORROW))).toEqual({
        kind: "erased",
      });
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        payload: null,
        erased: true,
      });
      expect(await first.findByTenantIdAndExecutionId("default", "r-plain")).toBeUndefined();
      expect(await second.claimNextQueued()).toBeUndefined();
    },
  },
  {
    name: "an erased root's business key is free once it ran out: the next enqueue under it queues a new root, and the erased one stays erased",
    run: async ({ clock, first, second }) => {
      await first.enqueue(
        keyed("r-1", "key-a", "print-1", new Date(clock.now().getTime() + minutes(10))),
      );
      await erased(second);
      await clock.advance(minutes(11));

      expect(await first.enqueue(keyed("r-2", "key-a", "print-9", TOMORROW))).toMatchObject({
        kind: "enqueued",
        row: { executionId: "r-2" },
      });
      expect(await second.enqueue(keyed("r-3", "key-a", "print-9", TOMORROW))).toMatchObject({
        kind: "replayed",
        row: { executionId: "r-2" },
      });
      expect(await second.enqueue(root("r-1"))).toEqual({ kind: "erased" });
    },
  },
  {
    name: "an enqueue racing an erasure of its key's root is a replay of a live row or a refusal, never the erased row",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      const [outcome] = await Promise.all([
        first.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW)),
        erased(second),
      ]);

      if (outcome.kind === "replayed") expect(outcome.row.payload).not.toBeNull();
      else expect(outcome).toEqual({ kind: "erased" });
      expect(await first.enqueue(keyed("r-3", "key-a", "print-1", TOMORROW))).toEqual({
        kind: "erased",
      });
    },
  },
];

export const rootQueueKeyFreedCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  KEY_FREED_CASES;
