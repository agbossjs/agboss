import { expect } from "vitest";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { deltas, keyOf, OTHER_ROOT, OTHER_TENANT, ROOMY, TREE } from "./execution-stream-data.js";

/**
 * The sweep of the streams of ended trees (#1613): a stream goes when its time (`expiresAt`) is before the cutoff and its
 * tree ended — never a live tree's, whatever its time; a time of none is never.
 */
const SWEEP_FIRST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "the sweep removes the streams of ended trees whose time is before the cutoff, one at the cutoff is kept, and counts streams",
    run: async ({ clock, first, second }) => {
      const now = clock.now();
      const before = new Date(now.getTime() - 1);
      await first.appendBatch(TREE, deltas(TREE, 3), {
        ...ROOMY,
        isTerminal: true,
        expiresAt: before,
      });
      await first.appendBatch(OTHER_ROOT, deltas(OTHER_ROOT, 1), {
        ...ROOMY,
        isTerminal: true,
        expiresAt: now,
      });
      await first.appendBatch(OTHER_TENANT, deltas(OTHER_TENANT, 1), {
        ...ROOMY,
        isTerminal: true,
        expiresAt: before,
      });

      const removed = await second.deleteExpired(now, () => Promise.resolve(true));

      expect(removed).toBe(2);
      expect(await first.readAfter(keyOf(TREE), 0, 10)).toBeUndefined();
      expect(await first.readAfter(keyOf(OTHER_TENANT), 0, 10)).toBeUndefined();
      expect((await first.readAfter(keyOf(OTHER_ROOT), 0, 10))?.events).toHaveLength(1);
    },
  },
  {
    name: "the sweep never removes the stream of a tree that has not ended, whatever its time",
    run: async ({ clock, first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 2), { ...ROOMY, expiresAt: clock.now() });
      await clock.advance(seconds(60));

      const removed = await second.deleteExpired(clock.now(), () => Promise.resolve(false));

      expect(removed).toBe(0);
      expect((await first.readAfter(keyOf(TREE), 0, 10))?.events).toHaveLength(2);
    },
  },
];

const SWEEP_REST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "a stream with no time is never swept; a time set once stays when a later batch gives none",
    run: async ({ clock, first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 1), { ...ROOMY, isTerminal: true });
      await first.appendBatch(OTHER_ROOT, deltas(OTHER_ROOT, 1), {
        ...ROOMY,
        expiresAt: clock.now(),
      });
      await first.appendBatch(OTHER_ROOT, deltas(OTHER_ROOT, 1, "e"), {
        ...ROOMY,
        isTerminal: true,
      });
      await clock.advance(seconds(60));

      const removed = await second.deleteExpired(clock.now(), () => Promise.resolve(true));

      expect(removed).toBe(1);
      expect(await first.readAfter(keyOf(OTHER_ROOT), 0, 10)).toBeUndefined();
      expect((await first.readAfter(keyOf(TREE), 0, 10))?.events).toHaveLength(1);
    },
  },
  {
    name: "the sweep asks about a tree before its rows go, and a tree that ended stays ended",
    run: async ({ clock, first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 2), {
        ...ROOMY,
        isTerminal: true,
        expiresAt: clock.now(),
      });
      await clock.advance(seconds(60));
      const asked: string[] = [];

      await second.deleteExpired(clock.now(), (tree) => {
        asked.push(`${tree.tenantId}/${tree.rootExecutionId}`);
        return Promise.resolve(true);
      });

      expect(asked).toEqual(["default/root-1"]);
    },
  },
];

export const executionStreamSweepCases = (): readonly ContractCase<ExecutionStreamRepository>[] => [
  ...SWEEP_FIRST,
  ...SWEEP_REST,
];
