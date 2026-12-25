import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { errorRecordOf } from "../../../src/core/error-record.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { childFailureOf, type EndedChild } from "../../../src/flow/runtime/child-exit.js";
import { ChildExecutionStatus } from "../../../src/flow/runtime/child-records.js";
import {
  causeOfMark,
  childUnwindingKeyOf,
  claimChildFailure,
  childFailureKeyOf,
  markUnwinding,
  unwindingMarkOf,
  unwindingOf,
} from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import {
  giveUp,
  givenUpEnd,
  isGivenUpChild,
  isGivenUpEnd,
  wasGivenUp,
} from "../../../src/flow/runtime/given-up.js";
import { failedStatusOf } from "../../../src/flow/runtime/launch/branch-end.js";
import { failingRecordOf } from "../../../src/flow/runtime/launch/join-failure.js";
import {
  BranchStatus,
  type BranchOutcomeRecord,
} from "../../../src/flow/runtime/launch/records.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";

/** #1850: a child given up stays that for whoever reads it later, and never a cancel of its tree. */

const tree = { tenantId: "acme", rootExecutionId: "root-1" };
const LIVE = new AbortController().signal;
const ENDED: EndedChild = {
  identity: {
    executionId: "child-1",
    parentExecutionId: "root-1",
    rootExecutionId: "root-1",
    inheritedUsage: 0,
  },
  depth: 2,
  workflow: {
    name: "paying-workflow",
    version: "1.0.0",
    startedVersion: "1.0.0",
    configHash: "hash",
  },
  launchedBy: { nodeId: "paying-workflow", visitNumber: 1 },
  start: "paying-workflow-start",
  input: {},
  records: { components: new Map(), graph: { nodes: new Map(), dtos: new Map() } },
};
const failedFor = (error: unknown) => childFailureOf(error, ENDED, [], LIVE);
const statusOf = (error: unknown): BranchStatus =>
  failedStatusOf(
    { live: { controller: new AbortController() }, ticket: { skip: [] }, isQuorum: false } as never,
    error,
  );

describe("the mark of a child given up", () => {
  it("another pass rebuilds its end as given up; a cancelled child's as a cancel", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const [given, cancelled] = [childUnwindingKeyOf("child-1"), childUnwindingKeyOf("child-2")];
    await markUnwinding({ trees, tree, key: given }, unwindingMarkOf(givenUpEnd("child-1")));
    await markUnwinding(
      { trees, tree, key: cancelled },
      unwindingMarkOf(new ExecutionCancelledError({ message: "stop" })),
    );
    await claimChildFailure(trees, tree, "child-1", givenUpEnd("child-1"));

    for (const key of [given, childFailureKeyOf("child-1")]) {
      const mark = await unwindingOf(trees, tree, key);
      const end = mark && causeOfMark(mark);
      expect(end).toBeInstanceOf(ExecutionCancelledError);
      expect(end?.message).toBe("child execution child-1 was given up by its parent");
      expect(isGivenUpEnd(end)).toBe(true);
    }
    const mark = await unwindingOf(trees, tree, cancelled);
    expect(isGivenUpEnd(mark && causeOfMark(mark))).toBe(false);
  });

  it("said by the signal or by the end; never by a failed undo below it, nor by a cancel of the tree", () => {
    const [left, cancelled] = [new AbortController(), new AbortController()];
    giveUp(left);
    cancelled.abort(new ExecutionCancelledError());
    const undo = new ExecutionError.CompensationFailed({ failures: [], cause: new Error("x") });

    expect(wasGivenUp(new Error("aborted"), left.signal)).toBe(true);
    expect(wasGivenUp(givenUpEnd("child-1"), LIVE)).toBe(true);
    expect(wasGivenUp(givenUpEnd("child-1"), undefined)).toBe(true);
    expect(wasGivenUp(new Error("failed"), LIVE)).toBe(false);
    expect(wasGivenUp(new Error("failed"), undefined)).toBe(false);
    expect(wasGivenUp(new ExecutionCancelledError(), cancelled.signal)).toBe(false);
    expect(wasGivenUp(undo, left.signal)).toBe(false);
  });
});

describe("the step whose child an earlier pass gave up", () => {
  it("fails as its child's step, recorded as cancelled, and its branch ends cancelled", () => {
    const { thrown, status } = failedFor(givenUpEnd("child-1"));
    expect(thrown).toBeInstanceOf(StepError.Child);
    expect(status).toBe(ChildExecutionStatus.Cancelled);
    expect(isGivenUpChild(thrown)).toBe(true);
    expect(statusOf(thrown)).toBe(BranchStatus.Cancelled);
  });

  it("a child that failed or was cancelled is told apart", () => {
    const failed = failedFor(new Error("declined")).thrown;
    expect(isGivenUpChild(failed)).toBe(false);
    expect(statusOf(failed)).toBe(BranchStatus.Failed);
    const cancelled = failedFor(new ExecutionCancelledError()).thrown;
    expect(cancelled).toBeInstanceOf(ExecutionCancelledError);
    expect(isGivenUpChild(cancelled)).toBe(false);
  });
});

describe("the join of a launch whose child an earlier pass gave up", () => {
  const recordOf = (index: number, status: BranchStatus, error?: unknown): BranchOutcomeRecord => ({
    launchId: "launch-1",
    index,
    status,
    read: [],
    ...(error === undefined ? {} : { error: errorRecordOf(error) }),
  });
  const left = recordOf(0, BranchStatus.Cancelled, failedFor(givenUpEnd("child-1")).thrown);
  const failingOf = (launch: object, records: readonly BranchOutcomeRecord[]) =>
    failingRecordOf(launch as never, { branches: [] } as never, records);

  it("fails with the branch that failed, wherever it stands", () => {
    const failed = recordOf(1, BranchStatus.Failed, new Error("declined"));
    expect(failingOf({}, [left, failed])).toBe(failed);
  });

  it("no record of who failed: fails with the child's step, never joined without its value", () => {
    expect(failingOf({}, [left, recordOf(1, BranchStatus.Finished)])).toBe(left);
    expect(left.error?.lineage).toContain(StepError.code);
  });

  it("a branch cancelled in this pass, and one a quorum left out, are no failure", () => {
    expect(failingOf({}, [recordOf(0, BranchStatus.Cancelled)])).toBeUndefined();
    expect(failingOf({ quorum: {} }, [left])).toBeUndefined();
  });
});
