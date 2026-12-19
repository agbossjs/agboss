import { expect } from "vitest";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import type { ContractCase } from "./define.js";
import { capped, deltas, keyOf, ROOMY, textOf, TREE } from "./execution-stream-data.js";

/** The ring buffer of a tree's stream (#1613): the newest `maxEventsPerTree` events, and where they begin. */
const RING_FIRST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "a stream within its cap keeps every event and begins at 1",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 5), capped(5));

      const slice = await first.readAfter(keyOf(TREE), 0, 10);

      expect(slice).toMatchObject({ firstAvailableSequence: 1, lastSequence: 5 });
      expect(slice?.events).toHaveLength(5);
    },
  },
  {
    name: "past its cap the oldest are trimmed: sequences up to last - cap go, the stream begins after them",
    run: async ({ first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 12), capped(5));

      const slice = await second.readAfter(keyOf(TREE), 0, 100);

      expect(slice?.firstAvailableSequence).toBe(8);
      expect(slice?.lastSequence).toBe(12);
      expect(slice?.events.map((event) => event.sequence)).toEqual([8, 9, 10, 11, 12]);
      expect(slice?.events.map(textOf)).toEqual(["d8", "d9", "d10", "d11", "d12"]);
    },
  },
];

const RING_REST: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "the trim follows each batch: a cursor inside the trimmed part gets the newest events and the new beginning",
    run: async ({ first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 4), capped(4));
      await second.appendBatch(TREE, deltas(TREE, 3, "e"), capped(4));

      const slice = await first.readAfter(keyOf(TREE), 2, 100);

      expect(slice?.firstAvailableSequence).toBe(4);
      expect(slice?.events.map((event) => event.sequence)).toEqual([4, 5, 6, 7]);
    },
  },
  {
    name: "a batch longer than the cap keeps its newest events only, and a read at the edge gives the oldest kept",
    run: async ({ first }) => {
      const last = await first.appendBatch(TREE, deltas(TREE, 9), capped(3));

      const edge = await first.readAfter(keyOf(TREE), 6, 100);

      expect(last).toBe(9);
      expect(edge?.firstAvailableSequence).toBe(7);
      expect(edge?.events.map((event) => event.sequence)).toEqual([7, 8, 9]);
    },
  },
  {
    name: "the beginning never moves back: a later batch with a larger cap does not bring trimmed events back",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 6), capped(2));
      await first.appendBatch(TREE, deltas(TREE, 1, "e"), ROOMY);

      const slice = await first.readAfter(keyOf(TREE), 0, 100);

      expect(slice?.firstAvailableSequence).toBe(5);
      expect(slice?.events.map((event) => event.sequence)).toEqual([5, 6, 7]);
    },
  },
];

export const executionStreamRingCases = (): readonly ContractCase<ExecutionStreamRepository>[] => [
  ...RING_FIRST,
  ...RING_REST,
];
