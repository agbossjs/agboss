import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * #1614: the edges of the root queue's contract — a call about a root that is not there, the page of claimed roots and its
 * cursor, a business key without a fingerprint, the flags of a shadow root and the claim of an unpinned one, the age a row
 * is deleted at, and a key that ran out cleared from its row.
 */
const claimAll = async (queue: RootExecutionQueueRepository, count: number): Promise<void> => {
  for (let claimed = 0; claimed < count; claimed += 1) await queue.claimNextQueued();
};

const ROOT_QUEUE_EDGE_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "the store answers its probe, and a call about a root that is not there changes nothing and says no",
    run: async ({ first }) => {
      await expect(first.ping()).resolves.toBeUndefined();
      const missing = ["default", "r-missing"] as const;
      const { Answered } = ExecutionRecordStatus;

      expect(await first.requeueIfClaimed(...missing, new Date(0))).toBe(false);
      expect(await first.completeIfClaimed(...missing, new Date(0), Answered)).toBe(false);
      expect(await first.completeByTenantIdAndExecutionId(...missing, Answered)).toBe(false);
      expect(await first.withdrawQueuedByExecutionId(...missing)).toBe(false);
      expect(await first.countByStatus()).toEqual({
        queued: 0,
        running: 0,
        parked: 0,
        oldestQueuedAt: undefined,
        queuedShadows: 0,
      });
    },
  },
  {
    name: "a queued root is neither requeued, ended as a claim nor ended by an instance: only a claimed one is",
    run: async ({ first }) => {
      await first.enqueue(root("r-1"));
      const { Answered } = ExecutionRecordStatus;

      expect(await first.requeueIfClaimed("default", "r-1", new Date(0))).toBe(false);
      expect(await first.completeIfClaimed("default", "r-1", new Date(0), Answered)).toBe(false);
      expect(await first.completeByTenantIdAndExecutionId("default", "r-1", Answered)).toBe(false);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
    },
  },
  {
    name: "the claimed roots are paged in key order whatever the order they were claimed in, a page that holds the rest has no cursor, and a cursor is exclusive",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-2", { tenantId: "Acme", queuedAt: new Date("2026-01-05T09:00:01Z") }),
      );
      await first.enqueue(root("r-3", { queuedAt: new Date("2026-01-05T09:00:02Z") }));
      await first.enqueue(root("r-1", { queuedAt: new Date("2026-01-05T09:00:03Z") }));
      await first.enqueue(root("r-2", { queuedAt: new Date("2026-01-05T09:00:04Z") }));
      await claimAll(first, 4);
      const keyOf = (page: { items: readonly { tenantId: string; executionId: string }[] }) =>
        page.items.map((one) => `${one.tenantId}/${one.executionId}`);

      const all = await first.findRunningByStatus(4);
      const more = await first.findRunningByStatus(10);
      const head = await first.findRunningByStatus(3);
      const tail = await first.findRunningByStatus(3, head.nextCursor);
      const none = await first.findRunningByStatus(3, tail.nextCursor ?? "x");

      expect(keyOf(all)).toEqual(["Acme/r-2", "default/r-1", "default/r-2", "default/r-3"]);
      expect(all.nextCursor).toBeUndefined();
      expect(more.nextCursor).toBeUndefined();
      expect(keyOf(head)).toEqual(["Acme/r-2", "default/r-1", "default/r-2"]);
      expect(head.nextCursor).toBeDefined();
      expect(keyOf(tail)).toEqual(["default/r-3"]);
      expect(tail.nextCursor).toBeUndefined();
      expect(none.items).toEqual([]);
      // a page of no root is no page of claimed roots: nothing to name a cursor by
      expect(await first.findRunningByStatus(0)).toStrictEqual({ items: [] });
    },
  },
  {
    name: "a business key with no fingerprint replays nothing: the same key is a conflict, never a replay",
    run: async ({ first }) => {
      const keyless = (id: string) => root(id, { idempotencyKeyDigest: "key-x" });

      expect(await first.enqueue(keyless("r-1"))).toMatchObject({ kind: "enqueued" });

      expect(await first.enqueue(keyless("r-2"))).toEqual({ kind: "conflict" });
      expect(await first.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
    },
  },
  {
    name: "the flag of a shadow root is kept as written: true, false, or not there",
    run: async ({ first }) => {
      await first.enqueue(root("r-true", { isShadowDryRun: true }));
      await first.enqueue(root("r-false", { isShadowDryRun: false }));
      await first.enqueue(root("r-none"));

      const flagOf = async (id: string) =>
        (await first.findByTenantIdAndExecutionId("default", id))?.isShadowDryRun;

      expect(await flagOf("r-true")).toBe(true);
      expect(await flagOf("r-false")).toBe(false);
      expect(await flagOf("r-none")).toBeUndefined();
    },
  },
  {
    name: "releasing an experiment frees only its queued pinned roots, drops its queued shadow roots, and leaves a claimed root and another experiment's alone",
    run: async ({ first }) => {
      const pinned = { targetBuildId: "v2", experimentId: "exp-1" };
      await first.enqueue(
        root("r-running", { ...pinned, queuedAt: new Date("2026-01-05T09:00:00Z") }),
      );
      await first.enqueue(
        root("r-pinned", { ...pinned, queuedAt: new Date("2026-01-05T09:00:01Z") }),
      );
      await first.enqueue(
        root("r-shadow", {
          ...pinned,
          isShadowDryRun: true,
          queuedAt: new Date("2026-01-05T09:00:02Z"),
        }),
      );
      await first.enqueue(
        root("r-other", {
          targetBuildId: "v2",
          experimentId: "exp-2",
          queuedAt: new Date("2026-01-05T09:00:03Z"),
        }),
      );
      await first.enqueue(root("r-free", { queuedAt: new Date("2026-01-05T09:00:04Z") }));
      expect(
        await first.claimNextQueued({ buildSequence: 1, entries: [], selfBuildId: "v2" }),
      ).toMatchObject({
        executionId: "r-running",
      });

      expect(await first.releasePinnedBuildForExperiment("exp-1")).toBe(2);

      const read = (id: string) => first.findByTenantIdAndExecutionId("default", id);
      expect(await read("r-running")).toMatchObject({
        status: ExecutionRecordStatus.Running,
        targetBuildId: "v2",
      });
      expect((await read("r-pinned"))?.targetBuildId).toBeUndefined();
      expect(await read("r-shadow")).toBeUndefined();
      expect(await read("r-other")).toMatchObject({ targetBuildId: "v2" });
    },
  },
  {
    name: "a build that names itself still claims an unpinned root, and a pinned one only when it is that build",
    run: async ({ first }) => {
      await first.enqueue(root("r-free", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
      await first.enqueue(
        root("r-pinned", { targetBuildId: "v2", queuedAt: new Date("2026-01-05T09:00:02Z") }),
      );
      const as = (selfBuildId: string) => ({ buildSequence: 1, entries: [], selfBuildId });

      expect(await first.claimNextQueued(as("v1"))).toMatchObject({ executionId: "r-free" });
      expect(await first.claimNextQueued(as("v1"))).toBeUndefined();
      expect(await first.claimNextQueued(as("v2"))).toMatchObject({ executionId: "r-pinned" });
    },
  },
  {
    name: "a root ended exactly at the cutoff is kept, one ended before it is deleted",
    run: async ({ clock, first }) => {
      await first.enqueue(root("r-1"));
      await clock.advance(seconds(5));
      await first.claimNextQueued();
      await first.completeByTenantIdAndExecutionId(
        "default",
        "r-1",
        ExecutionRecordStatus.Answered,
      );
      const endedAt = (await first.findByTenantIdAndExecutionId("default", "r-1"))?.endedAt;

      expect(endedAt).toEqual(new Date("2026-01-05T09:00:05Z"));
      expect(await first.deleteExpiredBefore(endedAt ?? new Date(0))).toBe(0);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toBeDefined();
      expect(await first.deleteExpiredBefore(new Date("2026-01-05T09:00:05.001Z"))).toBe(1);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toBeUndefined();
    },
  },
  {
    name: "a business key that ran out is cleared from its old row, which keeps the root but no key",
    run: async ({ clock, first }) => {
      const until = new Date("2026-01-05T09:01:00Z");
      const keyed = (id: string) =>
        root(id, {
          idempotencyKeyDigest: "key-a",
          fingerprint: "print-1",
          idempotencyExpiresAt: until,
        });
      await first.enqueue(keyed("r-1"));
      await clock.advance(seconds(60));

      expect(await first.enqueue(keyed("r-2"))).toMatchObject({ kind: "enqueued" });

      const old = await first.findByTenantIdAndExecutionId("default", "r-1");
      expect(old).toMatchObject({ executionId: "r-1", status: ExecutionRecordStatus.Queued });
      expect(old?.idempotencyKeyDigest).toBeUndefined();
      expect(old?.fingerprint).toBeUndefined();
    },
  },
];

export const rootQueueEdgeCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  ROOT_QUEUE_EDGE_CASES;
