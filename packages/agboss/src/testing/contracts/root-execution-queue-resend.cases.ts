import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * A root saved again under its own id (#1609): `app.enqueue` asks again with the very same row when the answer of the first save
 * was lost, so the second save must find the first — or be the first — and never make a second root or fail on its key.
 */

const KEYS = {
  idempotencyKeyDigest: "key-a",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2026-01-06T09:00:00Z"),
};

const RESEND_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  ["without a business key", {}] as const,
  ["with a business key", KEYS] as const,
].flatMap(([what, keys]) => [
  {
    name: `a root ${what} saved again under its own id is the row that is there, waiting or claimed: replayed, one row (#1609)`,
    run: async ({ first, second }) => {
      expect(await first.enqueue(root("r-1", keys))).toMatchObject({ kind: "enqueued" });

      expect(await second.enqueue(root("r-1", keys))).toMatchObject({
        kind: "replayed",
        row: { executionId: "r-1", status: "queued" },
      });
      expect(await first.claimNextQueued()).toMatchObject({ executionId: "r-1" });
      expect(await second.enqueue(root("r-1", keys))).toMatchObject({
        kind: "replayed",
        row: { executionId: "r-1", status: "running" },
      });
      expect(await second.claimNextQueued()).toBeUndefined();
      expect(await first.countByStatus()).toMatchObject({ queued: 0, running: 1 });
    },
  },
  {
    name: `a root ${what} saved twice at once under its own id: one enqueues, the other replays it, neither fails (#1609)`,
    run: async ({ first, second }) => {
      const outcomes = await Promise.all([
        first.enqueue(root("r-1", keys)),
        second.enqueue(root("r-1", keys)),
      ]);

      expect(outcomes.map((one) => one.kind).sort()).toEqual(["enqueued", "replayed"]);
      expect(await first.countByStatus()).toMatchObject({ queued: 1, running: 0 });
    },
  },
]);

export const rootQueueResendCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  RESEND_CASES;
