import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { storedSummaryBytes, storedTurnBytes, type Turn } from "../../turns/index.js";
import { bytes, usd } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * The size a thread is kept in (#1661, `@Memory({ keptHistory: { maxSize } })`) and what a summary does beside another run's: the
 * size is `storedTurnBytes` of the records and `storedSummaryBytes` of the summaries, whatever the store's columns are.
 */

type Store = ExecutionRecordRepository;

/** A record whose texts are longer as UTF-8, as JSON and as JSON of JSON than they look. */
const wide = (thread: string, task: string) => ({
  ...record(thread, task, ExecutionRecordStatus.Answered),
  replyWith: `"\u00e9\u20ac\n\t\\" ${"\u{1f600}".repeat(20)}`,
  route: ["triage-agent", "caf\u00e9-agent"],
  steps: [{ agent: "triage-agent", content: `{ "a": 1,\n "b": "\u20ac" }` }],
});

async function threadOf(store: Store, count: number) {
  const thread = await store.createThread({ workflow: WORKFLOW, tenantId: "default" });
  const turns: Turn[] = [];
  for (let at = 1; at <= count; at += 1)
    turns.push(await store.append(wide(thread, `t${String(at)}`)));
  return { thread, turns };
}

const at = (turns: readonly Turn[], index: number): Turn => {
  const turn = turns[index];
  if (turn === undefined) throw new Error(`no record ${String(index)}`);
  return turn;
};

const runs = async (store: Store, thread: string): Promise<(string | null)[]> =>
  (await store.lastTurns("default", thread, 100)).map(({ runId }) => runId);

const sizeOf = (turns: readonly Turn[]): number =>
  turns.reduce((sum, turn) => sum + storedTurnBytes(turn), 0);

const summaryOf = (thread: string, from: Turn, to: Turn, text = "so far") => ({
  tenantId: "default",
  threadId: thread,
  workflow: WORKFLOW,
  memory: "queue-memory",
  fromTurnId: from.id,
  toTurnId: to.id,
  turns: 1,
  text,
  costUsd: usd(0),
});

const QUEUE = [{ memory: "queue-memory", summaries: 2 }];

const CASES: readonly ContractCase<Store>[] = [
  {
    name: "maxSize counts the bytes of the records' texts as JSON: the newest that fit exactly stay, one byte less and one more goes",
    run: async ({ first, second }) => {
      const { thread, turns } = await threadOf(first, 5);
      const three = sizeOf(turns.slice(2));

      const fits = await second.pruneThreadTurns("default", thread, [{ maxSize: bytes(three) }]);
      expect(fits.removed).toBe(2);
      expect(await runs(first, thread)).toEqual(["t3", "t4", "t5"]);

      const less = await second.pruneThreadTurns("default", thread, [
        { maxSize: bytes(three - 1) },
      ]);
      expect(less.removed).toBe(1);
      expect(await runs(first, thread)).toEqual(["t4", "t5"]);
    },
  },
  {
    name: "a record completed later counts the size it was completed with",
    run: async ({ first }) => {
      const { thread } = await threadOf(first, 1);
      const open = await first.append(record(thread, "t2", ExecutionRecordStatus.Running));
      await first.complete(open.id, {
        replyWith: "x".repeat(5000),
        status: ExecutionRecordStatus.Answered,
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
      });
      const size = sizeOf(await first.lastTurns("default", thread, 10));

      const all = await first.pruneThreadTurns("default", thread, [{ maxSize: bytes(size) }]);
      expect(all.removed).toBe(0);
      const one = await first.pruneThreadTurns("default", thread, [{ maxSize: bytes(size - 1) }]);
      expect(one.removed).toBe(1);
      expect(await runs(first, thread)).toEqual(["t2"]);
    },
  },
  {
    name: "the newest record stays even if it alone is over the size",
    run: async ({ first }) => {
      const { thread } = await threadOf(first, 3);

      const { removed } = await first.pruneThreadTurns("default", thread, [{ maxSize: bytes(1) }]);

      expect(removed).toBe(2);
      expect(await runs(first, thread)).toEqual(["t3"]);
    },
  },
  {
    name: "with a size and a number the one reached first applies; of several limits a record any of them keeps stays",
    run: async ({ first }) => {
      const { thread, turns } = await threadOf(first, 6);
      const four = bytes(sizeOf(turns.slice(2)));
      const limit = (maxTurns: number) => [{ maxSize: four, maxTurns }];

      await first.pruneThreadTurns("default", thread, limit(5));
      expect(await runs(first, thread)).toEqual(["t3", "t4", "t5", "t6"]);
      await first.pruneThreadTurns("default", thread, [{ maxTurns: 1 }, { maxTurns: 3 }]);
      expect(await runs(first, thread)).toEqual(["t4", "t5", "t6"]);
      await first.pruneThreadTurns("default", thread, limit(2));
      expect(await runs(first, thread)).toEqual(["t5", "t6"]);
    },
  },
  {
    name: "the summaries readers see count in the size; the older ones are removed first",
    run: async ({ first }) => {
      const { thread, turns } = await threadOf(first, 5);
      for (const index of [0, 1, 2]) {
        const turn = at(turns, index);
        await first.addSummary(summaryOf(thread, turn, turn, `summary ${String(index)} \u20ac`));
      }
      const seen = await first.latestSummaries("default", thread, "queue-memory", 2);
      const summaries = seen.reduce((sum, summary) => sum + storedSummaryBytes(summary), 0);
      const size = sizeOf(turns.slice(3)) + summaries;

      const pruned = await first.pruneThreadTurns(
        "default",
        thread,
        [{ maxSize: bytes(size) }],
        QUEUE,
      );

      expect(pruned).toEqual({ removed: 3, unsummarised: 0 });
      expect(await runs(first, thread)).toEqual(["t4", "t5"]);
      expect(await first.latestSummaries("default", thread, "queue-memory", 10)).toEqual(seen);
      expect(await first.summaryCount("default", thread, "queue-memory")).toBe(2);
      expect(
        (await first.uncovered("default", thread, "queue-memory")).map(({ runId }) => runId),
      ).toEqual(["t4", "t5"]);
    },
  },
  {
    name: "the summaries of a memory that is not named are removed, and take no room; the turns stay",
    run: async ({ first, second }) => {
      const { thread, turns } = await threadOf(first, 3);
      const [one, two] = [at(turns, 0), at(turns, 1)];
      const read = summaryOf(thread, one, two);
      await first.addSummary({ ...read, memory: "old-memory", text: "o".repeat(5000) });
      await first.addSummary(read);
      const limits = [{ maxSize: bytes(sizeOf(turns) + storedSummaryBytes(read)) }];

      const pruned = await second.pruneThreadTurns("default", thread, limits, QUEUE);

      expect(pruned).toEqual({ removed: 0, unsummarised: 0 });
      expect(await first.summaryCount("default", thread, "old-memory")).toBe(0);
      expect(await first.summaryCount("default", thread, "queue-memory")).toBe(1);
    },
  },
  {
    name: "a summary of turns another run summarised already is not kept: by its last turn, or by its first new one",
    run: async ({ first, second }) => {
      const { thread, turns } = await threadOf(first, 4);
      const [one, two, three] = [at(turns, 0), at(turns, 1), at(turns, 2)];
      const kept = await first.addSummary({
        ...summaryOf(thread, one, two, "first"),
        firstNewTurnId: one.id,
      });

      expect(kept?.text).toBe("first");
      expect(await second.addSummary(summaryOf(thread, one, two, "again"))).toBeUndefined();
      expect(
        await second.addSummary({
          ...summaryOf(thread, one, three, "overlaps"),
          firstNewTurnId: two.id,
        }),
      ).toBeUndefined();
      expect(await first.latestSummaries("default", thread, "queue-memory", 10)).toEqual([kept]);
      // the same turns for another memory are its own, and what follows is still to be covered
      const other = { ...summaryOf(thread, one, two), memory: "other-memory" };
      expect(await second.addSummary(other)).toBeDefined();
      const next = { ...summaryOf(thread, one, three, "next"), firstNewTurnId: three.id };
      expect(await second.addSummary(next)).toBeDefined();
    },
  },
  {
    name: "beside a run that removed the turns nothing throws: no summary is kept, none are before them, their number is 0",
    run: async ({ first, second }) => {
      const { thread, turns } = await threadOf(first, 4);
      const [one, two] = [at(turns, 0), at(turns, 1)];
      await first.pruneThreadTurns("default", thread, [{ maxTurns: 2 }]);

      expect(await second.addSummary(summaryOf(thread, one, two))).toBeUndefined();
      expect(
        await second.addSummary({
          ...summaryOf(thread, one, at(turns, 2)),
          firstNewTurnId: two.id,
        }),
      ).toBeUndefined();
      expect(await second.summaryCount("default", thread, "queue-memory")).toBe(0);
      expect(await second.before("default", thread, two.id, 5)).toEqual([]);
      expect(await second.turnNumber("default", thread, two.id)).toBe(0);
      expect(await second.turnNumber("default", thread, at(turns, 3).id)).toBe(2);
    },
  },
  {
    name: "what is no limit is refused, and nothing is removed",
    run: async ({ first }) => {
      const { thread } = await threadOf(first, 2);
      const refused = [[], [{ maxTurns: 0 }], [{ maxTurns: 1.5 }], [{ maxSize: bytes(0) }]];

      for (const limits of refused)
        await expect(first.pruneThreadTurns("default", thread, limits)).rejects.toThrow(RangeError);

      expect(await runs(first, thread)).toEqual(["t1", "t2"]);
    },
  },
];

export const keptSizeCases = (): readonly ContractCase<Store>[] => CASES;
