import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { usd } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";
import { answerOf } from "./pause-answer-log.cases.js";
import { keptSizeCases } from "./execution-record-kept-size.cases.js";
import { prunedStatusCases } from "./execution-record-pruned-status.cases.js";
import { statusHistoryCases } from "./execution-record-pruning-history.cases.js";
import type { ContractTarget } from "./instance-context.js";

/**
 * The limits of an active thread (#1661, `pruneThreadTurns`): the ended records past them go, oldest first, whether or not the
 * thread ever goes idle; a `running`, `paused` or `queued` record never. A store of your own runs them with
 * `threadPruningContract`; the size limit and a summary beside another run's are in `execution-record-kept-size.cases.ts`.
 */

const tasks = async (store: ExecutionRecordRepository, thread: string): Promise<string[]> =>
  (await store.lastTurns("default", thread, 100)).map(({ runId }) => runId ?? "");

async function threadOf(
  store: ExecutionRecordRepository,
  statuses: readonly ExecutionRecordStatus[],
) {
  const thread = await store.createThread({ workflow: WORKFLOW, tenantId: "default" });
  const turns = [];
  for (const [index, status] of statuses.entries())
    turns.push(await store.append(record(thread, `t${String(index + 1)}`, status)));
  return { thread, turns };
}

const ANSWERED = ExecutionRecordStatus.Answered;

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "the ended records older than the newest maxTurns go, and the count is told; another thread's stay",
    run: async ({ first, second }) => {
      const { thread } = await threadOf(first, [
        ANSWERED,
        ANSWERED,
        ANSWERED,
        ANSWERED,
        ANSWERED,
        ANSWERED,
      ]);
      const other = await threadOf(first, [ANSWERED, ANSWERED, ANSWERED]);

      const { removed } = await second.pruneThreadTurns("default", thread, [{ maxTurns: 4 }]);

      expect(removed).toBe(2);
      expect(await tasks(first, thread)).toEqual(["t3", "t4", "t5", "t6"]);
      expect(await tasks(first, other.thread)).toEqual(["t1", "t2", "t3"]);
      expect(await second.pruneThreadTurns("default", thread, [{ maxTurns: 4 }])).toEqual({
        removed: 0,
        unsummarised: 0,
      });
    },
  },
  {
    name: "the window counts the records a memory reads (answered with a reply): a burst of failed ones never pushes them out",
    run: async ({ first, second }) => {
      const failed = ExecutionRecordStatus.Failed;
      const statuses = [ANSWERED, ANSWERED, failed, failed, failed, failed];
      const { thread } = await threadOf(first, statuses);

      expect(await second.pruneThreadTurns("default", thread, [{ maxTurns: 2 }])).toEqual({
        removed: 2,
        unsummarised: 0,
      });
      expect(await tasks(first, thread)).toEqual(["t1", "t2", "t5", "t6"]);
      expect(await second.pruneThreadTurns("default", thread, [{ maxTurns: 2 }])).toEqual({
        removed: 0,
        unsummarised: 0,
      });
    },
  },
  {
    name: "a running, paused or queued record stays where it is, whatever its age",
    run: async ({ first }) => {
      const { Running, Paused, Queued } = ExecutionRecordStatus;
      const statuses = [Running, ANSWERED, Paused, ANSWERED, Queued, ANSWERED];
      const { thread } = await threadOf(first, statuses);

      const { removed } = await first.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);

      expect(removed).toBe(2);
      expect(await tasks(first, thread)).toEqual(["t1", "t3", "t5", "t6"]);
    },
  },
  {
    name: "a record the named compaction has not summarised yet stays past the limits; where that one was skipped it goes, and is told",
    run: async ({ first }) => {
      const statuses = Array.from({ length: 5 }, () => ANSWERED);
      const { thread, turns } = await threadOf(first, statuses);
      const [one, two] = turns;
      if (one === undefined || two === undefined) throw new Error("turns");
      await first.addSummary({
        tenantId: "default",
        threadId: thread,
        workflow: WORKFLOW,
        memory: "queue-memory",
        fromTurnId: one.id,
        toTurnId: two.id,
        turns: 2,
        text: "so far",
        costUsd: usd(0),
      });

      const queue = [{ memory: "queue-memory", summaries: 1 }];
      expect(await first.pruneThreadTurns("default", thread, [{ maxTurns: 3 }], queue)).toEqual({
        removed: 2,
        unsummarised: 0,
      });
      expect(await tasks(first, thread)).toEqual(["t3", "t4", "t5"]);
      const newest = [{ maxTurns: 1 }];
      const skipped = queue.map((kept) => ({ ...kept, isSkipped: true }));
      const none = { removed: 0, unsummarised: 0 };
      expect(await first.pruneThreadTurns("default", thread, newest, queue)).toEqual(none);
      expect(await tasks(first, thread)).toEqual(["t3", "t4", "t5"]);
      const gone = { removed: 2, unsummarised: 2 };
      expect(await first.pruneThreadTurns("default", thread, newest, skipped)).toEqual(gone);
      expect(await tasks(first, thread)).toEqual(["t5"]);
    },
  },
  {
    name: "a record of a run the caller pins stays, and only the due ones are asked about; unpinned, it goes at the next look",
    run: async ({ first, second }) => {
      const { thread } = await threadOf(first, [ANSWERED, ANSWERED, ANSWERED, ANSWERED, ANSWERED]);
      const pinned = new Set(["t1"]); // a run is named by its task here
      const asked: string[] = [];
      const isPinned = (tree: { tenantId: string; rootExecutionId: string }) => {
        expect(tree.tenantId).toBe("default");
        asked.push(tree.rootExecutionId);
        return Promise.resolve(pinned.has(tree.rootExecutionId));
      };

      const { removed } = await second.pruneThreadTurns(
        "default",
        thread,
        [{ maxTurns: 2 }],
        [],
        isPinned,
      );

      expect(removed).toBe(2);
      expect(await tasks(first, thread)).toEqual(["t1", "t4", "t5"]);
      expect(asked.toSorted()).toEqual(["t1", "t2", "t3"]);
      pinned.clear();
      expect(
        await second.pruneThreadTurns("default", thread, [{ maxTurns: 2 }], [], isPinned),
      ).toEqual({ removed: 1, unsummarised: 0 });
      expect(await tasks(first, thread)).toEqual(["t4", "t5"]);
    },
  },
];

const answersOf = async (store: ExecutionRecordRepository, runId: string): Promise<number> =>
  (await store.findPauseAnswersByTenantIdAndRootExecutionId("default", runId)).length;

const PAUSE_ANSWER_CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "#1689: the pause answers of a pruned record's run go with it; those of a record that stays, of a pinned one and of another thread stay",
    run: async ({ first, second }) => {
      const { thread } = await threadOf(first, [ANSWERED, ANSWERED, ANSWERED, ANSWERED]);
      const elsewhere = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await first.append(record(elsewhere, "elsewhere-1", ANSWERED));
      for (const run of ["t1", "t2", "t3", "t4", "elsewhere-1"])
        await first.savePauseAnswer("default", run, answerOf(`approver-${run}`, true));

      const { removed } = await second.pruneThreadTurns(
        "default",
        thread,
        [{ maxTurns: 1 }],
        [],
        (tree) => Promise.resolve(tree.rootExecutionId === "t2"),
      );

      expect(removed).toBe(2);
      expect(await tasks(first, thread)).toEqual(["t2", "t4"]);
      for (const run of ["t1", "t3"]) expect(await answersOf(first, run)).toBe(0);
      // the pinned one's record stays, so does its answer, and the newest
      expect(await answersOf(first, "t2")).toBe(1);
      expect(await answersOf(first, "t4")).toBe(1);
      expect(await answersOf(first, "elsewhere-1")).toBe(1);
    },
  },
  {
    name: "#1689: the answers of a record that cannot go (running) are kept",
    run: async ({ first }) => {
      const { thread } = await threadOf(first, [ExecutionRecordStatus.Running, ANSWERED, ANSWERED]);
      for (const run of ["t1", "t2", "t3"])
        await first.savePauseAnswer("default", run, answerOf("approver", true));

      expect(await first.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
        removed: 1,
        unsummarised: 0,
      });

      expect(await answersOf(first, "t1")).toBe(1);
      expect(await answersOf(first, "t2")).toBe(0);
      expect(await answersOf(first, "t3")).toBe(1);
    },
  },
];

/** The contract of `pruneThreadTurns` for a record store of the core's own or your own. */
export function threadPruningContract(target: ContractTarget<ExecutionRecordRepository>): void {
  registerContract(
    "thread pruning (#1661)",
    target,
    [
      { cases: CASES },
      { cases: prunedStatusCases() },
      { cases: keptSizeCases() },
      { cases: PAUSE_ANSWER_CASES },
      { cases: statusHistoryCases() },
    ],
    pingOf,
  );
}
