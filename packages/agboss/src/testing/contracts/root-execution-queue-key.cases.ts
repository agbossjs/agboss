import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import { hours, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root, rootsOfThread } from "./queued-root.js";
import { rootQueueResendCases } from "./root-execution-queue-resend.cases.js";

/** A root under business key digest `key` with fingerprint `print`, living until `until`. */
const keyed = (id: string, key: string, print: string, until: Date | null) =>
  root(id, {
    idempotencyKeyDigest: key,
    fingerprint: print,
    idempotencyExpiresAt: until,
  });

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

const TOMORROW = new Date("2026-01-06T09:00:00Z");

/** The business key of a queued root (#825, #1614): replayed for the same input, refused for another, free once it ran out. */
const ROOT_QUEUE_KEY_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a business key replays its first root for the same input, whichever instance asks",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      const again = await second.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW));

      expect(again).toMatchObject({ kind: "replayed", row: { executionId: "r-1" } });
      expect(await second.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
    },
  },
  {
    name: "a business key with other input is a conflict, and writes nothing",
    run: async ({ first }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      expect(await first.enqueue(keyed("r-2", "key-a", "print-2", TOMORROW))).toEqual({
        kind: "conflict",
      });
      expect(await first.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
    },
  },
  {
    name: "the same business key of another tenant is another key",
    run: async ({ first }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      expect(
        await first.enqueue({ ...keyed("r-2", "key-a", "print-2", TOMORROW), tenantId: "other" }),
      ).toMatchObject({ kind: "enqueued" });
    },
  },
  {
    name: "two instances queueing one business key at once: one enqueues, the other replays",
    run: async ({ first, second }) => {
      const outcomes = await Promise.all([
        first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW)),
        second.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW)),
      ]);

      expect(outcomes.map((one) => one.kind).sort()).toEqual(["enqueued", "replayed"]);
    },
  },
  {
    name: "a rotation: the key of the previous secret finds the root, and its fingerprint is matched too",
    run: async ({ first }) => {
      await first.enqueue(keyed("r-1", "old-key", "old-print", TOMORROW));

      const rotated = await first.enqueue({
        ...keyed("r-2", "new-key", "new-print", TOMORROW),
        previousKeyDigest: "old-key",
        previousFingerprint: "old-print",
      });
      const other = await first.enqueue({
        ...keyed("r-3", "new-key", "new-print", TOMORROW),
        previousKeyDigest: "old-key",
        previousFingerprint: "another-print",
      });

      expect(rotated).toMatchObject({ kind: "replayed", row: { executionId: "r-1" } });
      expect(other).toEqual({ kind: "conflict" });
    },
  },
  {
    name: "a business key that ran out is free again: the same key queues a new root",
    run: async ({ clock, first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", new Date("2026-01-05T09:01:00Z")));
      await clock.advance(seconds(59));
      expect(await second.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW))).toMatchObject({
        kind: "replayed",
      });

      await clock.advance(seconds(1));
      const later = await second.enqueue(keyed("r-3", "key-a", "print-9", TOMORROW));

      expect(later).toMatchObject({ kind: "enqueued", row: { executionId: "r-3" } });
      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toBeDefined();
    },
  },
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
      expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-1" });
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
    name: "a business key kept forever (null) never runs out",
    run: async ({ clock, first }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", null));
      await clock.advance(hours(24 * 400));

      expect(await first.enqueue(keyed("r-2", "key-a", "print-1", null))).toMatchObject({
        kind: "replayed",
      });
    },
  },
  {
    name: "a withdrawn root with a business key stays as a cancelled row with no payload, and replays",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      const withdrawn = await second.withdrawQueuedByThread(rootsOfThread());

      expect(withdrawn.map((one) => one.executionId)).toEqual(["r-1"]);
      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: ExecutionRecordStatus.Cancelled,
        payload: null,
      });
      expect(await second.claimNextQueued()).toBeUndefined();
      expect(await first.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW))).toMatchObject({
        kind: "replayed",
      });
    },
  },
  {
    name: "the ended rows go once they ended before the cutoff and their key ran out; a live key keeps its row",
    run: async ({ clock, first }) => {
      const at = (second: number) => new Date(`2026-01-05T09:00:0${String(second)}Z`);
      await first.enqueue(root("r-plain", { queuedAt: at(1) }));
      await first.enqueue({
        ...keyed("r-keyed", "key-a", "print-1", new Date("2026-01-05T10:00:00Z")),
        queuedAt: at(2),
      });
      await first.enqueue({ ...keyed("r-forever", "key-b", "print-2", null), queuedAt: at(3) });
      await first.enqueue(root("r-open", { queuedAt: at(9) }));
      for (let count = 0; count < 3; count += 1) {
        const claimed = await first.claimNextQueued();
        await first.completeByTenantIdAndExecutionId(
          "default",
          claimed?.executionId ?? "",
          ExecutionRecordStatus.Answered,
        );
      }
      await clock.advance(seconds(10));

      expect(await first.deleteExpiredBefore(new Date("2026-01-05T09:30:00Z"))).toBe(1);
      expect(await first.findByTenantIdAndExecutionId("default", "r-plain")).toBeUndefined();
      expect(await first.deleteExpiredBefore(new Date("2026-01-05T11:00:00Z"))).toBe(1);
      expect(await first.findByTenantIdAndExecutionId("default", "r-keyed")).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("default", "r-forever")).toBeDefined();
      expect(await first.findByTenantIdAndExecutionId("default", "r-open")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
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

/** The key cases, and a root saved again under its own id (#1609). */
export const rootQueueKeyCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  ...ROOT_QUEUE_KEY_CASES,
  ...rootQueueResendCases(),
];
