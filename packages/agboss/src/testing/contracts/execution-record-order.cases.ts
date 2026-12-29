import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { WORKFLOW, record } from "./execution-record-idle-sweep.cases.js";

/**
 * Records come in the order appended past the ninth: a store that numbers them and orders by that number's text puts
 * 10, 11 and 12 before 2. Twelve records of a fresh table cross from 9 to 10. The contract cannot choose a store's ids —
 * over a table that kept its counter the twelve may all be of one width —, so a store's own regression test stays.
 */
const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "twelve running records are paged by 5, and the thread's last ones and its open roots read, in the order appended — never in the order of their ids' text",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      // the run ids run backwards: an order by run id is not the order appended either
      const runs = Array.from({ length: 12 }, (_, index) => `run-${String(30 - index)}`);
      for (const run of runs)
        await first.append(record(thread, run, ExecutionRecordStatus.Running));

      const listed: (string | null | undefined)[] = [];
      let cursor: string | undefined;
      // bounded: a cursor that never ends is a failed case, not a hang
      for (let pages = 0; pages < 20; pages += 1) {
        const page = await second.findByStatus({
          status: ExecutionRecordStatus.Running,
          limit: 5,
          cursor,
        });
        listed.push(...page.items.map((item) => item.runId));
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
      const last = await second.lastTurns("default", thread, 5);

      expect(listed).toEqual(runs);
      expect(last.map((item) => item.runId)).toEqual(runs.slice(-5));
      const open = await second.findOpenRootsByThread("default", thread);
      expect(open.map((item) => item.runId)).toEqual(runs);
    },
  },
];

export const executionRecordOrderCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the order of the records",
  cases: CASES,
});
