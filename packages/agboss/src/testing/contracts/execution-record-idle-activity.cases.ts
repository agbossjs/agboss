import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { hours, usd } from "../../units/index.js";
import { ClockSkew } from "../clock-skew.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { WORKFLOW, ended, hourAgo, record } from "./execution-record-idle-sweep.cases.js";

/**
 * What the sweep of idle threads (#1303c) counts as a thread's activity (#1609): the newest write of it, never moved back by a
 * writer whose clock is behind, and a `written` record — a past turn, never run — that keeps no thread by itself.
 */

const { Answered, Paused, Written } = ExecutionRecordStatus;

const OUTCOME = {
  ...{ replyWith: "Done.", status: Answered, stopReason: "", route: [], steps: [] },
  costUsd: usd(0),
};

type Records = ExecutionRecordRepository;

/** Threads used a moment ago, by `now`, and written last by `behind`, whose clock is hours behind; the time of `now`. */
async function threadsWrittenBehind(now: Records, behind: Records) {
  const thread = () => behind.createThread({ workflow: WORKFLOW, tenantId: "default" });

  const appended = await thread();
  const { createdAt } = await now.append(record(appended, "run-1", Answered));
  await behind.append(record(appended, "past-1", Written));

  // its records are all old: only the completion was a moment ago
  const completed = await thread();
  const slow = await behind.append(record(completed, "run-2", Paused));
  await now.complete(slow.id, OUTCOME);
  await behind.append(record(completed, "past-2", Written));
  // its history, which tells of the completion too, is gone: only the thread's activity keeps it
  await now.forgetStatusHistory("default", completed);

  const completedBehind = await thread();
  const late = await behind.append(record(completedBehind, "run-3", Paused));
  await now.append(record(completedBehind, "run-4", Answered));
  await behind.complete(late.id, OUTCOME);

  const completedIf = await thread();
  const last = await behind.append(record(completedIf, "run-5", Paused));
  await now.append(record(completedIf, "run-6", Answered));
  expect(await behind.completeIfStatus(last.id, Paused, OUTCOME)).toBe(true);

  return { threads: [appended, completed, completedBehind, completedIf], at: new Date(createdAt) };
}

const CASES: readonly ContractCase<Records>[] = [
  {
    name: "a thread's activity never moves back: a write by a clock that is behind leaves the newer one, and the thread stays (1609)",
    databaseTime: { secondSkew: ClockSkew.behind(hours(3)) },
    run: async ({ first, second }) => {
      const { threads, at } = await threadsWrittenBehind(first, second);

      expect(await first.deleteIdleThreads(hourAgo(at), ended)).toBe(0);
      for (const thread of threads)
        expect(await first.lastTurns("default", thread, 10)).toHaveLength(2);

      // and it is that write the ttl counts from: once it is past, they go
      const later = new Date(at.getTime() + hours(2));
      expect(await first.deleteIdleThreads(hourAgo(later), ended)).toBe(threads.length);
    },
  },
  {
    name: "a written record (a past turn, never run) keeps no idle thread, of a run or of none; its run is asked about like any other (1609)",
    run: async ({ clock, first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await first.append(record(thread, "past-run", Written));
      await first.append({ ...record(thread, "", Written), runId: null });
      await clock.advance(hours(2));
      const asked: string[] = [];

      const kept = await second.deleteIdleThreads(hourAgo(clock.now()), (tree) => {
        asked.push(tree.rootExecutionId);
        return Promise.resolve(false);
      });

      expect({ kept, asked }).toEqual({ kept: 0, asked: ["past-run"] });
      expect(await second.deleteIdleThreads(hourAgo(clock.now()), ended)).toBe(1);
      expect(await first.hasThread(WORKFLOW, "default", thread)).toBe(false);
    },
  },
];

export const executionRecordIdleActivityCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "what keeps a thread from the sweep",
  cases: CASES,
});
