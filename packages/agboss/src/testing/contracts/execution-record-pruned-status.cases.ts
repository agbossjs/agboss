import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { bytes, usd } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * What `pruneThreadTurns` (#1661) removes and refuses (#1609): a `written` record goes like an ended one, and limits that are
 * none remove nothing.
 */

/** A past turn an eval case wrote (#396 S6), its task its name: of no run when `runId` is null. */
const written = (thread: string, task: string, runId: string | null) => ({
  ...record(thread, "", ExecutionRecordStatus.Written),
  ...{ runId, task, replyWith: "Done." },
});

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "a written record (a past turn, never run) past the limits goes like an answered one, of a run or of none",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await first.append(written(thread, "w1", null));
      await first.append(written(thread, "w2", "replayed-run"));
      await first.append(written(thread, "w3", null));
      await first.append(written(thread, "w4", null));

      expect(await second.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
        removed: 3,
        unsummarised: 0,
      });
      const left = await first.lastTurns("default", thread, 100);
      expect(left.map(({ task }) => task)).toEqual(["w4"]);
    },
  },
  {
    name: "limits that are none (no limit, a count below 1 or not whole) are a RangeError, and nothing goes: no record, and no summary past those its memory reads",
    run: async ({ first }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      for (const run of ["t1", "t2", "t3"]) {
        const { id } = await first.append(record(thread, run, ExecutionRecordStatus.Answered));
        await first.addSummary({
          ...{ tenantId: "default", threadId: thread, workflow: WORKFLOW, memory: "desk-memory" },
          ...{ fromTurnId: id, toTurnId: id, turns: 1, text: `up to ${run}`, costUsd: usd(0) },
        });
      }
      // of three summaries the memory reads one: a prune that looked at them before its limits would remove two
      const compactions = [{ memory: "desk-memory", summaries: 1 }];

      for (const limits of [
        [],
        [{ maxTurns: 0 }],
        [{ maxTurns: 1.5 }],
        [{ maxTurns: Number.NaN }],
        [{ maxSize: bytes(1), maxTurns: 0 }],
        [{ maxTurns: 1 }, { maxTurns: -1 }],
      ])
        await expect(
          first.pruneThreadTurns("default", thread, limits, compactions),
        ).rejects.toThrow(RangeError);
      expect(await first.summaryCount("default", thread, "desk-memory")).toBe(3);
      const left = await first.lastTurns("default", thread, 100);
      expect(left.map(({ runId }) => runId)).toEqual(["t1", "t2", "t3"]);
    },
  },
];

export const prunedStatusCases = (): readonly ContractCase<ExecutionRecordRepository>[] => CASES;
