import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { Turn } from "../../turns/index.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { WORKFLOW, record } from "./execution-record-idle-sweep.cases.js";

/**
 * The roots of a thread that are not over (#1609, `findOpenRootsByThread`): what `app.cancel`, `app.stop` and `app.pause` find an
 * execution by. One that is missed runs on after its cancel was answered.
 */

const { Queued, Running, Paused, Answered } = ExecutionRecordStatus;
const OPEN: readonly ExecutionRecordStatus[] = [Queued, Running, Paused];
const ENDED = Object.values(ExecutionRecordStatus).filter((status) => !OPEN.includes(status));

/** More ended records after an open root than any window of a thread's last records. */
const LATER = 120;

/** What the store answers of an open root's record: its own fields, no text of the run. */
const shownOf = (turn: Turn) => {
  const { id, runId, threadId, tenantId, workflow, status, configVersion } = turn;
  return { id, runId, threadId, tenantId, workflow, status, configVersion };
};

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "the open roots of a thread are its queued, running and paused records that name a run, of any workflow, oldest first — never an ended one, another thread's or another tenant's (#1609)",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const beside = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const abroad = { workflow: WORKFLOW, tenantId: "other-tenant", threadId: thread };
      await first.createThread(abroad);
      // the run ids run backwards: an order by run id is not the order appended
      const paused = await first.append(record(thread, "run-9", Paused));
      for (const status of ENDED) await first.append(record(thread, `run-${status}`, status));
      await first.append({ ...record(thread, "none", Running), runId: null });
      const queued = await first.append({
        ...record(thread, "run-5", Queued),
        configVersion: null,
      });
      await first.append(record(beside, "run-beside", Running));
      await first.append({ ...record(thread, "run-abroad", Running), ...abroad });
      const running = await first.append({
        ...record(thread, "run-1", Running),
        workflow: "other",
      });

      // exactly these fields: no task, answer, route or steps is read for a control
      expect(await second.findOpenRootsByThread("default", thread)).toEqual(
        [paused, queued, running].map(shownOf),
      );
      expect(await second.findOpenRootsByThread("default", "no-thread")).toEqual([]);
    },
  },
  {
    name: "an open root is found however many later records its thread has, until its own record ends (#1609)",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const root = await first.append(record(thread, "root", Queued));
      for (let turn = 1; turn <= LATER; turn += 1)
        await first.append(record(thread, `run-${String(turn)}`, Answered));
      const found = async (): Promise<readonly string[][]> =>
        (await second.findOpenRootsByThread("default", thread)).map((one) => [
          one.runId,
          one.status,
        ]);

      expect(await found()).toEqual([["root", Queued]]);
      const seen: (readonly string[][])[] = [];
      for (const status of [Running, Paused, Answered]) {
        const { replyWith, stopReason, route, steps, costUsd } = record(thread, "root", status);
        await first.complete(root.id, { replyWith, stopReason, route, steps, costUsd, status });
        seen.push(await found());
      }

      expect(seen).toEqual([[["root", Running]], [["root", Paused]], []]);
    },
  },
];

export const executionRecordOpenRootCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the open roots of a thread",
  cases: CASES,
});
