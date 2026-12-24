/**
 * #1863: an instance that does not have the workflow of a tree at rest — another application on the same database, or this one
 * after a deploy that removed the workflow — knows none of its undos. It never ends the tree: the erasure is blocked by the undo,
 * a cancel answers `Requested`, and the tree stays as it is for an instance that has its workflow.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { skipErasureWaits } from "../helpers/skipped-waits.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionCancelOutcome, executionControlOf } from "../../src/app/execution-control.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import { seconds } from "../../src/units/index.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { ANN, awaiting, parked, started } from "./erase-parked.fixture.js";
import {
  ParkedOrderSqliteApplication,
  refunds,
  resetRefunds,
  UnrelatedApplication,
  UnrelatedPairApplication,
} from "./fixtures/erase-parked.workflow.js";
import { letAllGo, resetFencedEffect } from "./fixtures/fenced-effect.workflow.js";

sqliteFilePerTest();
beforeEach(() => {
  resetFencedEffect();
  resetRefunds();
});
afterEach(() => {
  letAllGo();
  vi.restoreAllMocks();
});

describe.each([
  ["parked by an operator", parked],
  ["paused for a person's answer", awaiting],
] as const)("a tree %s", (_rest, resting) => {
  describe.each([
    ["one workflow", UnrelatedApplication],
    ["two workflows", UnrelatedPairApplication],
  ] as const)("on an instance with %s, none of them its own", (_count, Other) => {
    it("is not erased: its undo blocks the request, and its own instance finishes it", async () => {
      skipErasureWaits();
      const owner = await started(ParkedOrderSqliteApplication);
      const other = await started(Other);
      try {
        const root = await resting(owner, "o-1");

        const report = await other.eraseData(ANN, { undoDrainTimeout: seconds(1) });

        expect(report).toMatchObject({ status: EraseStatus.BlockedByUndo, unfinishedUndo: [root] });
        const [record] = await owner
          .resolve(ExecutionRecordRepository)
          .lastTurns("default", "t-o-1", 1);
        expect(record?.status).toBe("paused");
        expect(refunds.begun).toEqual([]);

        const done = await owner.eraseData(ANN, { undoDrainTimeout: seconds(10) });
        expect(done).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
        expect(refunds.sent).toEqual(["payment-o-1"]);
      } finally {
        await other.close();
        await owner.close();
      }
    });

    it("is not ended by its cancel, which is only requested", async () => {
      const owner = await started(ParkedOrderSqliteApplication);
      const other = await started(Other);
      try {
        const root = await resting(owner, "o-1");

        const outcome = await executionControlOf(other)?.cancelExecution({
          ...{ tenantId: "default", rootExecutionId: root, threadId: "t-o-1", ...ANN },
        });

        expect(outcome).toBe(ExecutionCancelOutcome.Requested);
        const [record] = await owner
          .resolve(ExecutionRecordRepository)
          .lastTurns("default", "t-o-1", 1);
        expect(record?.status).toBe("paused");
        expect(refunds.begun).toEqual([]);
      } finally {
        await other.close();
        await owner.close();
      }
    });
  });
});
