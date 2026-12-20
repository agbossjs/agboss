import { expect } from "vitest";
import type {
  RootClaimCodecs,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * #1689: a queued root keeps the id of the codec its payload was compressed with (`payloadCodec`), in the clear. A claim given
 * `codecs` skips a root whose codec the claimer does not read and, with it, the later roots of its thread — the thread waits behind
 * its unread root, it never runs out of order past it; a root queued before `giveUpBefore` is claimed whatever its codec, so that
 * it can fail. `codecBlocked` counts what a claim skips and names the unread roots.
 */

const at = (second: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, second));

/** A claimer that reads `known`, and gives up waiting on roots queued before second `giveUp`. */
const reads = (known: readonly string[], giveUp = 0): RootClaimCodecs => ({
  known,
  giveUpBefore: at(giveUp),
});

const claimed = async (
  queue: RootExecutionQueueRepository,
  codecs: RootClaimCodecs | undefined,
): Promise<string | undefined> => (await queue.claimNextQueued(undefined, codecs))?.executionId;

/** What a claim with `codecs` skips; a store with no `codecBlocked` answers a count no case expects. */
const blockedBy = async (
  queue: RootExecutionQueueRepository,
  codecs: RootClaimCodecs,
  limit: number,
) => (await queue.codecBlocked?.(codecs, limit)) ?? { count: -1, rows: [] };

const ROOT_QUEUE_CODEC_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "the codec of a payload is kept as queued and read back, and a root with none has none",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1", { payloadCodec: "zstd" }));
      await first.enqueue(root("r-2"));

      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        payloadCodec: "zstd",
      });
      expect(
        (await second.findByTenantIdAndExecutionId("default", "r-2"))?.payloadCodec,
      ).toBeUndefined();
      expect((await second.claimNextQueued())?.payloadCodec).toBe("zstd");
    },
  },
  {
    name: "a root whose codec the claimer does not read is skipped; one it reads, and a plain one, are claimed",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-foreign", { payloadCodec: "foreign-1", threadId: "t-a", queuedAt: at(1) }),
      );
      await first.enqueue(
        root("r-zstd", { payloadCodec: "zstd", threadId: "t-b", queuedAt: at(2) }),
      );
      await first.enqueue(root("r-plain", { threadId: "t-c", queuedAt: at(3) }));

      const codecs = reads(["zstd"]);

      expect(await claimed(first, codecs)).toBe("r-zstd");
      expect(await claimed(first, codecs)).toBe("r-plain");
      expect(await claimed(first, codecs)).toBeUndefined();
      // the skipped root stays queued, for a claimer that reads its codec
      expect(await claimed(first, reads(["foreign-1"]))).toBe("r-foreign");
    },
  },
  {
    name: "a thread waits behind its unread root: a later root of it is not claimed, another thread's and another tenant's are",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-head", { payloadCodec: "foreign-1", threadId: "t-a", queuedAt: at(1) }),
      );
      await first.enqueue(root("r-behind", { threadId: "t-a", queuedAt: at(2) }));
      await first.enqueue(
        root("r-behind-zstd", { payloadCodec: "zstd", threadId: "t-a", queuedAt: at(3) }),
      );
      await first.enqueue(root("r-other", { threadId: "t-b", queuedAt: at(4) }));
      await first.enqueue(root("r-tenant", { tenantId: "acme", threadId: "t-a", queuedAt: at(5) }));
      // earlier than the unread root: it is not behind it
      await first.enqueue(root("r-before", { threadId: "t-a", queuedAt: at(0) }));

      const codecs = reads(["zstd"]);
      const order: (string | undefined)[] = [];
      for (let take = 0; take < 5; take += 1) order.push(await claimed(first, codecs));

      expect(order).toEqual(["r-before", "r-other", "r-tenant", undefined, undefined]);
      // the reader of the codec takes the head, and the thread's rows follow in order
      const reader = reads(["foreign-1", "zstd"]);
      expect([
        await claimed(first, reader),
        await claimed(first, reader),
        await claimed(first, reader),
      ]).toEqual(["r-head", "r-behind", "r-behind-zstd"]);
    },
  },
  {
    name: "a root queued before giveUpBefore is claimed whatever its codec, and the rows behind it are no longer held",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-old", { payloadCodec: "foreign-1", threadId: "t-a", queuedAt: at(1) }),
      );
      await first.enqueue(root("r-behind", { threadId: "t-a", queuedAt: at(2) }));

      expect(await claimed(first, reads(["zstd"], 1))).toBeUndefined();
      // the instant itself is still within the wait (a row queued at it is not given up on)
      expect(await claimed(first, reads(["zstd"], 2))).toBe("r-old");
      expect(await claimed(first, reads(["zstd"], 2))).toBe("r-behind");
    },
  },
  {
    name: "without codecs a claim takes the roots in their order whatever they name",
    run: async ({ first }) => {
      await first.enqueue(root("r-1", { payloadCodec: "foreign-1", queuedAt: at(1) }));
      await first.enqueue(root("r-2", { queuedAt: at(2) }));

      expect(await claimed(first, undefined)).toBe("r-1");
      expect(await claimed(first, undefined)).toBe("r-2");
    },
  },
  {
    name: "codecBlocked counts the roots a claim skips — the unread and those behind them — and names the unread ones, oldest first",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-u2", { payloadCodec: "foreign-2", threadId: "t-b", queuedAt: at(3) }),
      );
      await first.enqueue(
        root("r-u1", { payloadCodec: "foreign-1", threadId: "t-a", queuedAt: at(1) }),
      );
      await first.enqueue(root("r-behind", { threadId: "t-a", queuedAt: at(2) }));
      await first.enqueue(root("r-free", { threadId: "t-c", queuedAt: at(4) }));
      await first.enqueue(
        root("r-known", { payloadCodec: "zstd", threadId: "t-d", queuedAt: at(5) }),
      );

      const blocked = await blockedBy(first, reads(["zstd"]), 10);

      expect(blocked.count).toBe(3);
      expect(blocked.rows.map((row) => row.executionId)).toEqual(["r-u1", "r-u2"]);
      expect((await blockedBy(first, reads(["zstd"]), 1)).rows).toHaveLength(1);
      expect((await blockedBy(first, reads(["zstd"]), 0)).rows).toEqual([]);
      expect((await blockedBy(first, reads(["zstd"]), 0)).count).toBe(3);
      expect((await blockedBy(first, reads(["zstd", "foreign-1", "foreign-2"]), 10)).count).toBe(0);
    },
  },
  {
    name: "a claimed or ended root is not counted as skipped, and a withdrawn one leaves its thread free",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-u", { payloadCodec: "foreign-1", threadId: "t-a", queuedAt: at(1) }),
      );
      await first.enqueue(root("r-behind", { threadId: "t-a", queuedAt: at(2) }));
      expect((await blockedBy(first, reads(["zstd"]), 10)).count).toBe(2);

      expect(await first.withdrawQueuedByExecutionId("default", "r-u")).toBe(true);

      expect((await blockedBy(first, reads(["zstd"]), 10)).count).toBe(0);
      expect(await claimed(first, reads(["zstd"]))).toBe("r-behind");
    },
  },
];

export const rootQueueCodecCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  ROOT_QUEUE_CODEC_CASES;
