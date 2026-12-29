import { expect } from "vitest";
import type { RefusedRoot } from "../../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { cappedAt } from "./queue-fairness-subject.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * #1609: a claim given `refused` skips the roots the instance found it cannot run and, as behind an unread codec, the later roots of
 * their threads. It is this claim's alone: the rows stay as they are, and another instance's claim takes them.
 */

type Instances = ContractInstances<RootExecutionQueueRepository>;
type Case = ContractCase<RootExecutionQueueRepository>;

const at = (second: number): Date => new Date(Date.UTC(2026, 0, 5, 9, 0, second));

const refusing = (...executionIds: string[]): readonly RefusedRoot[] =>
  executionIds.map((executionId) => ({ tenantId: "default", executionId }));

const claimed = async (
  queue: RootExecutionQueueRepository,
  refused: readonly RefusedRoot[] | undefined,
): Promise<string | undefined> =>
  (await queue.claimNextQueued(undefined, undefined, undefined, refused))?.executionId;

export const ROOT_QUEUE_REFUSED_CASES: readonly Case[] = [
  {
    name: "a refused root is skipped by the claim that names it, and claimed by another instance's (#1609)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.enqueue(root("r-1", { threadId: "t-a", queuedAt: at(1) }));
      await first.enqueue(root("r-2", { threadId: "t-b", queuedAt: at(2) }));
      await first.enqueue(root("r-1", { tenantId: "acme", threadId: "t-a", queuedAt: at(3) }));

      expect(await claimed(first, refusing("r-1"))).toBe("r-2");
      // the id of another tenant's root is another root
      expect(
        await first.claimNextQueued(undefined, undefined, undefined, refusing("r-1")),
      ).toMatchObject({ tenantId: "acme", executionId: "r-1" });
      expect(await claimed(first, refusing("r-1"))).toBeUndefined();
      expect(await second.claimNextQueued()).toMatchObject({
        tenantId: "default",
        executionId: "r-1",
        queuedAt: at(1),
      });
    },
  },
  {
    name: "a thread waits behind its refused root while that one is queued; an earlier root of it does not (#1609)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.enqueue(root("r-before", { threadId: "t-a", queuedAt: at(1) }));
      await first.enqueue(root("r-head", { threadId: "t-a", queuedAt: at(2) }));
      await first.enqueue(root("r-behind", { threadId: "t-a", queuedAt: at(3) }));

      expect(await claimed(first, refusing("r-head"))).toBe("r-before");
      expect(await claimed(first, refusing("r-head"))).toBeUndefined();
      expect(await claimed(second, undefined)).toBe("r-head");
      expect(await claimed(first, refusing("r-head"))).toBe("r-behind");
    },
  },
  {
    name: "a refused root is skipped among shadow runs too, and a refused live root keeps none of them back (#1609)",
    run: async ({ first }: Instances): Promise<void> => {
      const shadow = { isShadowDryRun: true };
      await first.enqueue(root("r-1", { threadId: "t-a", queuedAt: at(1) }));
      await first.enqueue(root("s-1", { threadId: "t-b", queuedAt: at(2), ...shadow }));
      await first.enqueue(root("s-2", { threadId: "t-c", queuedAt: at(3), ...shadow }));

      expect(await claimed(first, refusing("r-1", "s-1"))).toBe("s-2");
      expect(await claimed(first, refusing("r-1", "s-1"))).toBeUndefined();
    },
  },
  {
    name: "refused roots and unread codecs are skipped by one claim, and no refused root is no filter (#1609)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.enqueue(root("r-1", { threadId: "t-a", queuedAt: at(1) }));
      await first.enqueue(
        root("r-2", { threadId: "t-b", queuedAt: at(2), payloadCodec: "foreign-1" }),
      );
      await first.enqueue(root("r-3", { threadId: "t-c", queuedAt: at(3) }));
      const codecs = { known: ["zstd"], giveUpBefore: at(0) };

      const both = await first.claimNextQueued(undefined, codecs, undefined, refusing("r-1"));

      expect(both?.executionId).toBe("r-3");
      expect(await claimed(first, [])).toBe("r-1");
    },
  },
];

/** The same under `fairness` (#1616), for a queue that claims fairly. */
export const REFUSED_FAIRNESS_CASES: readonly Case[] = [
  {
    name: "fair claim (#1616): a refused root is skipped and charges no one, and its tenant's next root has the turn (#1609)",
    run: async ({ first }: Instances): Promise<void> => {
      for (const [id, tenantId, second] of [
        ["A-1", "A", 1],
        ["A-2", "A", 2],
        ["B-1", "B", 3],
      ] as const)
        await first.enqueue(root(id, { tenantId, threadId: id, queuedAt: at(second) }));
      const refused = [{ tenantId: "A", executionId: "A-1" }];
      const next = async (): Promise<string | undefined> =>
        (await first.claimNextQueued(undefined, undefined, cappedAt(1), refused))?.executionId;

      expect(await next()).toBe("A-2");
      expect(await next()).toBe("B-1");
      expect(await next()).toBeUndefined();
    },
  },
];
