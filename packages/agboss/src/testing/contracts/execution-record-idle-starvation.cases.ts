import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { WORKFLOW, ended, hourAgo, record } from "./execution-record-idle-sweep.cases.js";
import { hours, minutes } from "../../units/index.js";

/**
 * The sweep of idle threads does not starve (#1030, decision 99): a look reads a bounded page of the threads past
 * the cutoff and goes on from where it stopped, so threads that are never swept (paused ones, the oldest) never keep
 * a later idle thread from being reached.
 */

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "more paused threads than one look reads, all older, never keep a newer idle thread from being swept (1030: the resume cursor)",
    run: async ({ clock, first, second }) => {
      // one look reads a bounded page (100 in the reference stores): this many older threads fill it and a page more
      const PAUSED_THREADS = 101;
      for (let index = 0; index < PAUSED_THREADS; index += 1) {
        const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
        await first.append(record(thread, `paused-${String(index)}`, ExecutionRecordStatus.Paused));
      }
      await clock.advance(minutes(1));
      const idle = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      await first.append(record(idle, "idle-run", ExecutionRecordStatus.Answered));
      await clock.advance(hours(2));

      let removed = 0;
      // the looks go on from where the last stopped: the idle thread, behind every paused one, is reached
      for (let look = 0; look < 5; look += 1)
        removed += await second.deleteIdleThreads(hourAgo(clock.now()), ended);

      expect(removed).toBe(1);
      expect(await first.hasThread(WORKFLOW, "default", idle)).toBe(false);
      // the paused threads are all still there
      expect(await second.deleteIdleThreads(hourAgo(clock.now()), ended)).toBe(0);
    },
  },
];

export const executionRecordIdleStarvationCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the sweep of idle threads does not starve",
  cases: CASES,
});
