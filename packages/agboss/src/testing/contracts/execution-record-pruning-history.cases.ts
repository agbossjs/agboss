import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { VirtualClock } from "../clock.js";
import { minutes, usd } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * The status history of a thread that `pruneThreadTurns` prunes (#1689): it keeps every transition from the start of the oldest
 * record still kept on, and the one before it — the transition into the state the thread was in then, which the next transition
 * continues. No count of rows is set: the window is the records'.
 */

/** A thread that went through `runs` runs of two status changes each (`running`, then `answered`), a minute apart: `2 * runs` rows of status history. */
async function ticked(
  store: ExecutionRecordRepository,
  thread: string,
  runs: number,
  clock: VirtualClock,
) {
  for (let run = 1; run <= runs; run += 1) {
    const running = await store.append(
      record(thread, `tick-${String(run)}`, ExecutionRecordStatus.Running),
    );
    await clock.advance(minutes(1));
    await store.complete(running.id, {
      replyWith: "Done.",
      status: ExecutionRecordStatus.Answered,
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
    });
    await clock.advance(minutes(1));
  }
}

const seqsOf = async (store: ExecutionRecordRepository, thread: string): Promise<number[]> =>
  (await store.statusHistory("default", thread)).map(({ seq }) => seq);

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "#1689: the status history of a pruned thread keeps every transition from the oldest kept record's start, and the one before it",
    run: async ({ clock, first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await ticked(first, thread, 50, clock);
      const before = await seqsOf(first, thread);
      expect(before).toHaveLength(100);

      await second.pruneThreadTurns("default", thread, [{ maxTurns: 3 }]);

      // the kept records are runs 48 to 50: their rows begin at seq 95, and seq 94 is the transition into the state before them
      expect(await seqsOf(second, thread)).toEqual(before.slice(93));
    },
  },
  {
    name: "#1689: the status history goes on counting from its last row after the cut, whatever is kept",
    run: async ({ clock, first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await ticked(first, thread, 50, clock);

      await second.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);
      expect(await seqsOf(first, thread)).toEqual([98, 99, 100]);
      await first.append(record(thread, "after", ExecutionRecordStatus.Running));

      const last = (await first.statusHistory("default", thread)).at(-1);
      expect(last).toMatchObject({ seq: 101, fromStatus: "finished", toStatus: "running" });
      expect(await seqsOf(first, thread)).toEqual([98, 99, 100, 101]);
    },
  },
  {
    name: "#1689: nothing older than the oldest kept record, and another thread's history, are not touched",
    run: async ({ clock, first }) => {
      const small = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const big = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await ticked(first, small, 3, clock);
      await ticked(first, big, 50, clock);

      await first.pruneThreadTurns("default", small, [{ maxTurns: 10 }]);
      await first.pruneThreadTurns("default", small, [{ maxTurns: 1 }]);

      expect(await seqsOf(first, big)).toHaveLength(100);
      expect(await seqsOf(first, small)).toEqual([4, 5, 6]);
    },
  },
];

export const statusHistoryCases = (): readonly ContractCase<ExecutionRecordRepository>[] => CASES;
