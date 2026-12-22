import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

/** #1614: the page of claimed roots over ids of every width of character: a store pages by the bytes of the text, as the others do. */
export const rootQueuePagingCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  {
    name: "the claimed roots are paged in the order of their text bytes: ids that mix ASCII and characters beyond the BMP are neither skipped nor repeated across pages",
    run: async ({ first }) => {
      // by UTF-16 code units the astral id would sort before the one with U+FF5E; by bytes it sorts after
      const ids = ["r-a", "r-\uFF5E", "r-\u{1F600}", "r-z", "r-\u{10000}"];
      for (const [index, id] of ids.entries())
        await first.enqueue(root(id, { queuedAt: new Date(Date.UTC(2026, 0, 5, 9, 0, index)) }));
      await claimEach(first, ids.length);
      const seen: string[] = [];

      let cursor: string | undefined;
      do {
        const page = await first.findRunningByStatus(2, cursor);
        seen.push(...page.items.map((one) => one.executionId));
        cursor = page.nextCursor;
      } while (cursor !== undefined);

      expect(seen).toEqual(["r-a", "r-z", "r-\uFF5E", "r-\u{10000}", "r-\u{1F600}"]);
    },
  },
];

const claimEach = async (queue: RootExecutionQueueRepository, count: number): Promise<void> => {
  for (let claimed = 0; claimed < count; claimed += 1) await queue.claimNextQueued();
};
