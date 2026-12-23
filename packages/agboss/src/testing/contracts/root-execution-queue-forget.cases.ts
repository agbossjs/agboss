import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * A root withdrawn with `forgetKey` (#1609): `app.enqueue` refused it past its commit point, before its caller was answered, so
 * no `Cancelled` tombstone is kept for a replay — a retry under the business key queues anew.
 */

const TOMORROW = new Date("2026-01-06T09:00:00Z");

/** A root under business key digest `key` with fingerprint `print`. */
const keyed = (id: string, key: string, print: string, until: Date | null) =>
  root(id, { idempotencyKeyDigest: key, fingerprint: print, idempotencyExpiresAt: until });

const ROOT_QUEUE_FORGET_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a root withdrawn with forgetKey leaves no row, and its business key queues a new root (#1609)",
    run: async ({ first, second }) => {
      await first.enqueue(keyed("r-1", "key-a", "print-1", TOMORROW));

      expect(await second.withdrawQueuedByExecutionId("default", "r-1", { forgetKey: true })).toBe(
        true,
      );

      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toBeUndefined();
      expect(await first.enqueue(keyed("r-2", "key-a", "print-1", TOMORROW))).toMatchObject({
        kind: "enqueued",
        row: { executionId: "r-2" },
      });
      // a claimed root is not withdrawn, forgotten or not
      expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-2" });
      expect(await second.withdrawQueuedByExecutionId("default", "r-2", { forgetKey: true })).toBe(
        false,
      );
    },
  },
];

export const rootQueueForgetCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  ROOT_QUEUE_FORGET_CASES;
