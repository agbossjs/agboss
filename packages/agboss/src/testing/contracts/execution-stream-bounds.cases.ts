import { expect } from "vitest";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import type { ContractCase } from "./define.js";
import { capped, deltas, keyOf, ROOMY, TREE } from "./execution-stream-data.js";

/** What a call must be given (#1613): a refused argument rejects the promise and writes nothing. */
const BOUNDS_FIRST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "a cap that is not a whole number of 1 or more rejects, and nothing is written",
    run: async ({ first }) => {
      for (const max of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
        await expect(first.appendBatch(TREE, deltas(TREE, 1), capped(max))).rejects.toThrow(
          RangeError,
        );

      expect(await first.readAfter(keyOf(TREE), 0, 10)).toBeUndefined();
    },
  },
  {
    name: "a cursor below 0 or a page below 1 rejects",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 2), ROOMY);

      for (const after of [-1, 0.5, Number.NaN])
        await expect(first.readAfter(keyOf(TREE), after, 10)).rejects.toThrow(RangeError);
      for (const limit of [0, -3, 2.5])
        await expect(first.readAfter(keyOf(TREE), 0, limit)).rejects.toThrow(RangeError);
    },
  },
];

const BOUNDS_REST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "a cap of 1 is a cap: the stream keeps the newest event only; the refusals say what a number must be",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 3), capped(1));

      const slice = await first.readAfter(keyOf(TREE), 0, 10);

      expect(slice?.events.map((event) => event.sequence)).toEqual([3]);
      expect(slice?.firstAvailableSequence).toBe(3);
      await expect(first.appendBatch(TREE, deltas(TREE, 1), capped(0))).rejects.toThrow(
        "maxEventsPerTree is a whole number of 1 or more",
      );
      await expect(first.readAfter(keyOf(TREE), -1, 10)).rejects.toThrow(
        "afterSequence is a whole number of 0 or more",
      );
      await expect(first.readAfter(keyOf(TREE), 0, 0)).rejects.toThrow(
        "limit is a whole number of 1 or more",
      );
    },
  },
  {
    name: "a store answers its ping with a promise, and an unwritten tree's empty batch opens its stream: not ended, no events",
    run: async ({ first, second }) => {
      const pinged = first.ping();
      expect(typeof pinged.then).toBe("function");
      await pinged;

      await second.appendBatch(TREE, [], ROOMY);

      expect(await first.readAfter(keyOf(TREE), 0, 10)).toEqual({
        events: [],
        firstAvailableSequence: 1,
        lastSequence: 0,
        isTerminal: false,
      });
    },
  },
  {
    name: "a page of one is a page: the first event after the cursor",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 3), ROOMY);

      const slice = await first.readAfter(keyOf(TREE), 1, 1);

      expect(slice?.events.map((event) => event.sequence)).toEqual([2]);
      expect(slice?.lastSequence).toBe(3);
    },
  },
];

export const executionStreamBoundsCases =
  (): readonly ContractCase<ExecutionStreamRepository>[] => [...BOUNDS_FIRST, ...BOUNDS_REST];
