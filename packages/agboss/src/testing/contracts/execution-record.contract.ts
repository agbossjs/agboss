import { usd } from "../../units/index.js";
import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { NewTurn, TurnOutcome } from "../../turns/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { nulCaseName, NUL_TEXT } from "./nul-text.js";
import { executionRecordBuildCases } from "./execution-record-builds.cases.js";
import { executionRecordBuildDriftCases } from "./execution-record-build-drift.cases.js";
import { executionRecordAppendOnceCases } from "./execution-record-append-once.cases.js";
import { executionRecordOwnedAppendCases } from "./execution-record-owned-append.cases.js";
import { executionRecordBuildStampCases } from "./execution-record-build-stamps.cases.js";
import { executionRecordIdleSweepCases } from "./execution-record-idle-sweep.cases.js";
import { executionRecordIdleStarvationCases } from "./execution-record-idle-starvation.cases.js";
import { executionRecordOrderCases } from "./execution-record-order.cases.js";
import { executionRecordStatusHistoryCases } from "./execution-record-status-history.cases.js";
import { pauseAnswerCases } from "./pause-answer-log.cases.js";
import { pauseAnswerInstantCases } from "./pause-answer-log-instants.cases.js";
import type { ContractTarget } from "./instance-context.js";

/** An outcome with `status`. */
const outcome = (status: ExecutionRecordStatus): TurnOutcome => ({
  replyWith: status === ExecutionRecordStatus.Answered ? "Done." : "",
  status,
  stopReason: "",
  route: ["start", "clerk"],
  steps: [],
  costUsd: usd(0.01),
});

/** A new record of `threadId` with `status`. */
const record = (threadId: string, runId: string, status: ExecutionRecordStatus): NewTurn => ({
  ...outcome(status),
  runId,
  threadId,
  tenantId: "default",
  workflow: "desk-workflow",
  task: "where is order 7?",
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: "1.0.0",
  configHash: "hash",
});

/** A thread of the desk's workflow, made on `records`, with a record of it paused. */
async function pausedRecordOn(records: ExecutionRecordRepository): Promise<string> {
  const thread = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
  return (await records.append(record(thread, "run-1", ExecutionRecordStatus.Paused))).id;
}

/** More later turns of a thread than any window of its last records (the 20 read repair read). */
const LATER_TURNS = 25;

const RECORD_CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "a thread made on one instance is known to the other, with its owner",
    run: async ({ first, second }) => {
      const thread = await first.createThread({
        workflow: "desk-workflow",
        tenantId: "default",
        ownerId: "dana",
      });

      expect(await second.hasThread("desk-workflow", "default", thread)).toBe(true);
      expect(await second.threadOwner("desk-workflow", "default", thread)).toEqual({
        owner: "dana",
      });
      expect(await second.hasThread("other-workflow", "default", thread)).toBe(false);
    },
  },
  {
    name: "the running roots are listed page by page, oldest first",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: "desk-workflow", tenantId: "default" });
      const ids: string[] = [];
      for (const runId of ["run-1", "run-2", "run-3"]) {
        ids.push((await first.append(record(thread, runId, ExecutionRecordStatus.Running))).id);
      }
      await first.append(record(thread, "run-4", ExecutionRecordStatus.Answered));

      const page = await second.findByStatus({ status: ExecutionRecordStatus.Running, limit: 2 });
      const next = await second.findByStatus({
        status: ExecutionRecordStatus.Running,
        limit: 2,
        cursor: page.nextCursor,
      });

      expect(page.items.map((item) => item.runId)).toEqual(["run-1", "run-2"]);
      expect(page.nextCursor).toBeDefined();
      expect(next.items.map((item) => item.runId)).toEqual(["run-3"]);
      expect(next.nextCursor).toBeUndefined();
      expect((await second.byIds(ids)).map((item) => item.status)).toEqual([
        "running",
        "running",
        "running",
      ]);
    },
  },
  {
    name: "a run's record is found by its id, however many later records its thread has (#808)",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: "desk-workflow", tenantId: "default" });
      const root = await first.append(record(thread, "run-0", ExecutionRecordStatus.Paused));
      for (let turn = 1; turn <= LATER_TURNS; turn += 1) {
        await first.append(record(thread, `run-${String(turn)}`, ExecutionRecordStatus.Answered));
      }

      expect(await second.findByTenantIdAndRunId("default", "run-0")).toMatchObject({
        id: root.id,
        runId: "run-0",
        threadId: thread,
        status: ExecutionRecordStatus.Paused,
      });
      expect(await second.findByTenantIdAndRunId("other-tenant", "run-0")).toBeUndefined();
      expect(await second.findByTenantIdAndRunId("default", "run-unknown")).toBeUndefined();
    },
  },
  {
    name: "compare-and-set: the write lands only from the expected status (S66 h)",
    run: async ({ first, second }) => {
      const id = await pausedRecordOn(first);

      // the holder finished the tree; the resume's `running` write arrives after it
      await first.complete(id, outcome(ExecutionRecordStatus.Answered));
      const late = await second.completeIfStatus(
        id,
        ExecutionRecordStatus.Paused,
        outcome(ExecutionRecordStatus.Running),
      );

      expect(late).toBe(false);
      expect((await first.byIds([id]))[0]?.status).toBe(ExecutionRecordStatus.Answered);
    },
  },
  {
    name: nulCaseName("a record's task and answer"),
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: "desk-workflow", tenantId: "default" });
      const appended = await first.append({
        ...record(thread, "run-1", ExecutionRecordStatus.Running),
        task: NUL_TEXT,
      });

      await first.complete(appended.id, {
        ...outcome(ExecutionRecordStatus.Answered),
        replyWith: NUL_TEXT,
      });

      expect((await second.byIds([appended.id]))[0]).toMatchObject({
        task: NUL_TEXT,
        replyWith: NUL_TEXT,
      });
    },
  },
  {
    name: nulCaseName("a summary's text"),
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: "desk-workflow", tenantId: "default" });
      const turn = await first.append(record(thread, "run-1", ExecutionRecordStatus.Answered));

      await first.addSummary({
        tenantId: "default",
        threadId: thread,
        workflow: "desk-workflow",
        memory: "conversation-compaction",
        fromTurnId: turn.id,
        toTurnId: turn.id,
        turns: 1,
        text: NUL_TEXT,
        costUsd: usd(0),
      });

      const [summary] = await second.latestSummaries(
        "default",
        thread,
        "conversation-compaction",
        1,
      );
      expect(summary?.text).toBe(NUL_TEXT);
    },
  },
  {
    name: "compare-and-set: of two writes from one status exactly one lands",
    run: async ({ first, second }) => {
      const id = await pausedRecordOn(first);
      const from = ExecutionRecordStatus.Paused;

      const landed = await Promise.all([
        first.completeIfStatus(id, from, outcome(ExecutionRecordStatus.Running)),
        second.completeIfStatus(id, from, outcome(ExecutionRecordStatus.Failed)),
      ]);

      // two instances are two connections: which write reaches the store first is not the call
      // order (#695) — exactly one lands, and the record holds that one's status
      expect(landed.filter(Boolean)).toHaveLength(1);
      expect((await second.byIds([id]))[0]?.status).toBe(
        landed[0] ? ExecutionRecordStatus.Running : ExecutionRecordStatus.Failed,
      );
    },
  },
];

/**
 * `ExecutionRecordRepository` (#265 AC7): threads and their owners, one record per execution,
 * recovery's paged look-up of `running` roots, and the compare-and-set write (S66 h): a status
 * write lands only while the record still has the expected status; a run's record by its id, past
 * any window of its thread's last records (#808); the pause answer log, one answer per pause of a
 * tree (#676).
 */
export function executionRecordContract(target: ContractTarget<ExecutionRecordRepository>): void {
  registerContract(
    "execution record contract",
    target,
    [
      { cases: RECORD_CASES },
      { cases: [...pauseAnswerCases(), ...pauseAnswerInstantCases()] },
      executionRecordIdleSweepCases(),
      executionRecordBuildCases(),
      executionRecordBuildDriftCases(),
      executionRecordBuildStampCases(),
      executionRecordIdleStarvationCases(),
      executionRecordOrderCases(),
      executionRecordStatusHistoryCases(),
      executionRecordAppendOnceCases(),
      executionRecordOwnedAppendCases(),
    ],
    pingOf,
  );
}
