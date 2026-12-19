import { expect } from "vitest";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { executionStreamBoundsCases } from "./execution-stream-bounds.cases.js";
import { executionStreamRingCases } from "./execution-stream-ring.cases.js";
import { executionStreamSweepCases } from "./execution-stream-sweep.cases.js";
import {
  delta,
  deltas,
  keyOf,
  OTHER_ROOT,
  OTHER_TENANT,
  ROOMY,
  textOf,
  TREE,
} from "./execution-stream-data.js";
import { NUL_TEXT } from "./nul-text.js";

const APPEND_CASES: readonly ContractCase<ExecutionStreamRepository>[] = [
  {
    name: "a batch gets the sequences 1.. in the order given, and any instance reads it back as it was",
    run: async ({ first, second }) => {
      const last = await first.appendBatch(TREE, deltas(TREE, 3), ROOMY);

      const slice = await second.readAfter(keyOf(TREE), 0, 10);

      expect(last).toBe(3);
      expect(slice?.events.map((event) => [event.sequence, textOf(event)])).toEqual([
        [1, "d1"],
        [2, "d2"],
        [3, "d3"],
      ]);
      expect(slice?.events[0]).toEqual({ ...deltas(TREE, 1)[0], sequence: 1 });
      expect(slice).toMatchObject({
        firstAvailableSequence: 1,
        lastSequence: 3,
        isTerminal: false,
      });
    },
  },
  {
    name: "the next batch continues the sequence with no gap and no repeat, on either instance",
    run: async ({ first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 2), ROOMY);
      await second.appendBatch(TREE, deltas(TREE, 2, "e"), ROOMY);
      const last = await first.appendBatch(TREE, deltas(TREE, 1, "f"), ROOMY);

      const slice = await second.readAfter(keyOf(TREE), 0, 10);

      expect(last).toBe(5);
      expect(slice?.events.map((event) => [event.sequence, textOf(event)])).toEqual([
        [1, "d1"],
        [2, "d2"],
        [3, "e1"],
        [4, "e2"],
        [5, "f1"],
      ]);
    },
  },
  {
    name: "writers racing on one tree never get one sequence: every batch lands whole, the sequences 1..N are gapless",
    run: async ({ first, second }) => {
      const writers = Array.from({ length: 12 }, (_, writer) => {
        const store = writer % 2 === 0 ? first : second;
        return store.appendBatch(TREE, deltas(TREE, 3, `w${String(writer)}-`), ROOMY);
      });

      const lasts = await Promise.all(writers);

      const slice = await first.readAfter(keyOf(TREE), 0, 100);
      const sequences = slice?.events.map((event) => event.sequence);
      expect(sequences).toEqual(Array.from({ length: 36 }, (_, at) => at + 1));
      expect([...lasts].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 12 }, (_, at) => 3 * (at + 1)),
      );
      // a batch is one step: its three events are next to each other
      const texts = slice?.events.map(textOf) ?? [];
      for (let at = 0; at < texts.length; at += 3)
        expect(texts.slice(at, at + 3).map((text) => text.split("-")[0])).toEqual(
          Array.from({ length: 3 }, () => texts[at]?.split("-")[0]),
        );
    },
  },
  {
    name: "a cursor pages the stream: events strictly after it, at most `limit`, the last of it known beside them",
    run: async ({ first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 7), ROOMY);

      const page = await second.readAfter(keyOf(TREE), 2, 3);
      const rest = await second.readAfter(keyOf(TREE), 5, 3);
      const end = await second.readAfter(keyOf(TREE), 7, 3);
      const past = await second.readAfter(keyOf(TREE), 99, 3);

      expect(page?.events.map((event) => event.sequence)).toEqual([3, 4, 5]);
      expect(page?.lastSequence).toBe(7);
      expect(rest?.events.map((event) => event.sequence)).toEqual([6, 7]);
      expect(end).toMatchObject({ events: [], lastSequence: 7 });
      expect(past).toMatchObject({ events: [], lastSequence: 7 });
    },
  },
  {
    name: "a tree with no stream reads as none; a stream is its tenant's and its root's: another tenant or root finds none",
    run: async ({ first, second }) => {
      expect(await second.readAfter(keyOf(TREE), 0, 10)).toBeUndefined();
      await first.appendBatch(TREE, deltas(TREE, 2), ROOMY);
      await first.appendBatch(OTHER_ROOT, deltas(OTHER_ROOT, 1, "r"), ROOMY);
      await first.appendBatch(OTHER_TENANT, deltas(OTHER_TENANT, 1, "t"), ROOMY);

      const root = await second.readAfter(keyOf(OTHER_ROOT), 0, 10);
      const tenant = await second.readAfter(keyOf(OTHER_TENANT), 0, 10);
      const none = await second.readAfter({ tenantId: "other", rootExecutionId: "root-1" }, 0, 10);

      expect(root?.events.map(textOf)).toEqual(["r1"]);
      expect(root?.events[0]?.sequence).toBe(1);
      expect(tenant?.events.map(textOf)).toEqual(["t1"]);
      expect(none).toBeUndefined();
    },
  },
  {
    name: "an event comes back as it was written: its parent execution when it has one and not when it has none, any text a model says",
    run: async ({ first, second }) => {
      const child = {
        ...delta(TREE, NUL_TEXT),
        executionId: "child-1",
        parentExecutionId: "root-1",
      };
      await first.appendBatch(TREE, [child, delta(TREE, "plain")], ROOMY);

      const slice = await second.readAfter(keyOf(TREE), 0, 10);

      expect(slice?.events[0]).toEqual({ ...child, sequence: 1 });
      expect(slice?.events[1]).not.toHaveProperty("parentExecutionId");
      const [head] = slice?.events ?? [];
      expect(head === undefined ? undefined : textOf(head)).toBe(NUL_TEXT);
    },
  },
  {
    name: "what was read is a copy: changing it never changes what the store keeps",
    run: async ({ first }) => {
      await first.appendBatch(TREE, deltas(TREE, 1), ROOMY);
      const slice = await first.readAfter(keyOf(TREE), 0, 10);
      const event = slice?.events[0]?.event;
      if (event?.kind === "text-delta") (event as { delta: string }).delta = "changed";

      const again = await first.readAfter(keyOf(TREE), 0, 10);

      expect(again?.events.map(textOf)).toEqual(["d1"]);
    },
  },
  {
    name: "an empty batch writes no event: an unwritten tree answers 0, a written one its last sequence",
    run: async ({ first }) => {
      expect(await first.appendBatch(TREE, [], ROOMY)).toBe(0);
      await first.appendBatch(TREE, deltas(TREE, 2), ROOMY);

      expect(await first.appendBatch(TREE, [], ROOMY)).toBe(2);
      expect((await first.readAfter(keyOf(TREE), 0, 10))?.events).toHaveLength(2);
    },
  },
  {
    name: "a tree's end is written with its last batch, an empty one too, and a later batch that is not the end reopens it",
    run: async ({ first, second }) => {
      await first.appendBatch(TREE, deltas(TREE, 2), ROOMY);
      expect((await second.readAfter(keyOf(TREE), 0, 10))?.isTerminal).toBe(false);

      await first.appendBatch(TREE, [], { ...ROOMY, isTerminal: true });
      expect((await second.readAfter(keyOf(TREE), 0, 10))?.isTerminal).toBe(true);

      await second.appendBatch(TREE, deltas(TREE, 1, "again"), ROOMY);
      expect(await first.readAfter(keyOf(TREE), 2, 10)).toMatchObject({
        isTerminal: false,
        lastSequence: 3,
      });
    },
  },
];

/**
 * `ExecutionStreamRepository` (#1613): a tree's stream is gapless and monotonic whoever writes it, two instances racing
 * included, read back as it was from any cursor on any instance; a ring buffer keeps the newest events and says
 * where it begins; the sweep removes the streams of trees that ended and whose time came, never a live tree's; a write
 * of an erased tree is refused and nothing of an erased tree is read (the erasure contract's late writers).
 */
export function executionStreamContract(target: ContractTarget<ExecutionStreamRepository>): void {
  registerContract(
    "execution stream contract",
    target,
    [
      { cases: APPEND_CASES },
      { title: "ring buffer", cases: executionStreamRingCases() },
      { title: "bounds", cases: executionStreamBoundsCases() },
      { title: "sweep", cases: executionStreamSweepCases() },
    ],
    pingOf,
  );
}
