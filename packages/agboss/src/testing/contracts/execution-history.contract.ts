import { expect } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { nulCaseName, NUL_TEXT } from "./nul-text.js";
import type { ContractTarget } from "./instance-context.js";
import { allOf, idsOf, recordOf } from "./execution-history-data.js";
import { HISTORY_COMPACTION_CASES } from "./execution-history-compaction.cases.js";
import { HISTORY_SUMMARY_CASES } from "./execution-history-summary.cases.js";
import { HISTORY_FEEDBACK_CASES } from "./execution-history-feedback.cases.js";
import { HISTORY_QUERY_CASES } from "./execution-history-query.cases.js";
import { HISTORY_OWED_CASES } from "./execution-history-owed.cases.js";
import { HISTORY_STEER_CASES } from "./execution-history-steer.cases.js";
import { HISTORY_RETENTION_CASES } from "./execution-history-retention.cases.js";
import { HISTORY_CALLS_CASES } from "./execution-history-calls.cases.js";

const HISTORY_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "a save replaces the record of its tenant and execution; the other instance reads it",
    run: async ({ first, second }) => {
      await first.save(recordOf("e1", { status: ExecutionHistoryStatus.Paused }));
      await first.save(recordOf("e1"));

      expect(await second.findByTenantIdAndExecutionId("acme", "e1")).toEqual(recordOf("e1"));
      expect(await second.findByTenantIdAndExecutionId("globex", "e1")).toBeUndefined();
    },
  },
  {
    name: "by id alone, every tenant's; by thread, oldest first",
    run: async ({ first, second }) => {
      await first.save(recordOf("e2", { startedAt: "2026-01-05T10:00:00.000Z" }));
      await first.save(recordOf("e1"));
      await first.save(recordOf("e1", { tenantId: "globex" }));
      await first.save(recordOf("e3", { threadId: "thread-2" }));

      const byId = await second.findAllByExecutionId("e1");
      expect(byId.map((found) => found.tenantId).sort()).toEqual(["acme", "globex"]);
      expect(idsOf(await second.findAllByTenantIdAndThreadId("acme", "thread-1"))).toEqual([
        "e1",
        "e2",
      ]);
    },
  },
  {
    name: nulCaseName("a record's input and output"),
    run: async ({ first, second }) => {
      const record = recordOf("e1", {
        input: { text: NUL_TEXT },
        output: { text: NUL_TEXT, parts: [NUL_TEXT] },
      });

      await first.save(record);

      expect(await second.findByTenantIdAndExecutionId("acme", "e1")).toEqual(record);
    },
  },
  {
    name: "an ended record kept with input null (a root ended before its first checkpoint, #1666) reads back equal",
    run: async ({ first, second }) => {
      const record = recordOf("e1", { status: ExecutionHistoryStatus.Cancelled, input: null });

      await first.save(record);

      expect(await second.findByTenantIdAndExecutionId("acme", "e1")).toEqual(record);
      expect(await second.findAllByExecutionId("e1")).toEqual([record]);
      expect(await second.findAllByTenantIdAndThreadId("acme", "thread-1")).toEqual([record]);
    },
  },
  {
    name: "the sweep removes what ended before its cutoff, never a record still paused or running",
    run: async ({ first, second }) => {
      await first.save(recordOf("e1"));
      await first.save(recordOf("e2", { endedAt: "2026-01-05T12:00:00.000Z" }));
      await first.save(recordOf("e3", { status: ExecutionHistoryStatus.Paused }));
      await first.save(recordOf("e4", { status: ExecutionHistoryStatus.Running }));

      await second.deleteExpired(new Date("2026-01-05T10:00:00.000Z"));

      expect(idsOf(await first.findAllByTenantIdAndThreadId("acme", "thread-1"))).toEqual([
        "e2",
        "e3",
        "e4",
      ]);
    },
  },
];

const BATCH_COMPACTION_CASE: ContractCase<ExecutionHistoryRepository> = {
  name: "compactPayloadsBefore bounds each batch when limit is given, compacts nothing at 0 or below, and reaches the rest on the next look",
  run: async ({ first, second }): Promise<void> => {
    const after = new Date("2026-01-05T12:00:00.000Z");
    for (const [index, id] of ["b1", "b2", "b3"].entries())
      await first.save(
        recordOf(id, {
          input: { text: "where is order 7?" },
          output: { text: "in the depot" },
          startedAt: `2026-01-05T09:00:0${String(index)}.000Z`,
          endedAt: `2026-01-05T09:00:0${String(index + 1)}.000Z`,
        }),
      );

    expect(await second.compactPayloadsBefore(after, 0)).toBe(0);
    expect(await second.compactPayloadsBefore(after, -2)).toBe(0);
    expect(await second.compactPayloadsBefore(after, 2)).toBe(2);
    expect((await allOf(first)).filter((one) => one.payloadCompacted === true)).toHaveLength(2);
    expect(await second.compactPayloadsBefore(after, 2)).toBe(1);
    expect((await allOf(first)).every((one) => one.payloadCompacted === true)).toBe(true);
    expect(await second.compactPayloadsBefore(after, 2)).toBe(0);
  },
};

/**
 * `ExecutionHistoryRepository` (#401 PR 1, #1030): the kept root executions. A save replaces the
 * record of its tenant and execution but keeps the feedback, the anomaly marks and the start the row
 * already has; a record is found by its tenant and id, by its id alone, by its thread (oldest first),
 * and by a `query` of filters and a keyset cursor; `appendFeedback` adds to a running, resting or
 * ended record atomically (never lost to a save or to another append, in either order of the race);
 * `markAnomaly` adds a mark the same way; `compactPayloadsBefore` strips the payloads of what ended before its cutoff with no feedback and no mark, never one that has either, in either order of the race; the sweep removes only what ended before its cutoff, or before its workflow's own (`historyTtl`), which the store declares it reads (`static store = { …, sweepsByWorkflow: true }`).
 */
export function executionHistoryContract(target: ContractTarget<ExecutionHistoryRepository>): void {
  registerContract(
    "execution history contract",
    target,
    [
      { cases: HISTORY_CASES },
      { title: "query", cases: HISTORY_QUERY_CASES },
      { title: "feedback", cases: HISTORY_FEEDBACK_CASES },
      { title: "operator directives (#1529)", cases: HISTORY_STEER_CASES },
      { title: "what an ending tree still owes (#1850)", cases: HISTORY_OWED_CASES },
      { title: "compaction", cases: [...HISTORY_COMPACTION_CASES, BATCH_COMPACTION_CASE] },
      { title: "tree summary", cases: HISTORY_SUMMARY_CASES },
      { title: "a workflow's own retention (#1318)", cases: HISTORY_RETENTION_CASES },
      {
        title: "action calls, A2A calls and file transcriptions (#1586)",
        cases: HISTORY_CALLS_CASES,
      },
    ],
    pingOf,
  );
}
