import { describe, expect, it } from "vitest";
import {
  historyEndOf,
  historyRestOf,
  withCarried,
  withFailedVisit,
} from "../../src/app/history-end.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { EMPTY_STATE } from "../../src/app/recorded-state.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import {
  CarriedOrder,
  carriedRecordsOf,
  carryRecords,
  type CarriedRecords,
} from "../../src/flow/runtime/carried-records.js";
import { executionScopeOf } from "../../src/flow/runtime/carried-scope.js";
import { carrySpend, unrecordedSpendOf } from "../../src/flow/runtime/carried-spend.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history.repository.js";
import { usd } from "../../src/units/index.js";

/** #899: what the history keeps of an execution that ended: its status, and what its failure carried. */

const call = (costUsd: number): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller: "agent:a",
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});
const OWN = executionScopeOf("e-1");
const recordsNamed = (name: string) => {
  const one = [{ name }] as never;
  return {
    toolCalls: one,
    retrievals: one,
    actionCalls: one,
    a2aCalls: one,
    judgeVerdicts: one,
    guardrailDecisions: one,
    steps: one,
  } satisfies CarriedRecords;
};

/** An error that carries a dollar amount and records named after it. */
const carrying = <E extends Error>(error: E, amount: UsageRecord, name: string): E => {
  carrySpend(error, [amount], OWN);
  carryRecords(error, recordsNamed(name), CarriedOrder.After, OWN);
  return error;
};

describe("#899: how an execution ended for its history", () => {
  it("is the status its pass returned with, or its error's", () => {
    expect(historyRestOf(ExecutionStatus.Finished).status).toBe(ExecutionHistoryStatus.Finished);
    expect(historyRestOf(ExecutionStatus.Paused).status).toBe(ExecutionHistoryStatus.Paused);
    expect(historyRestOf(ExecutionStatus.Stopped).status).toBe(ExecutionHistoryStatus.Stopped);
    expect(historyRestOf(ExecutionStatus.Cancelled).status).toBe(ExecutionHistoryStatus.Cancelled);
    const [failed, cancelled] = [
      new Error("down"),
      new ExecutionCancelledError({ message: "stop" }),
    ];
    expect(historyEndOf(failed)).toStrictEqual({
      status: ExecutionHistoryStatus.Failed,
      error: failed,
    });
    expect("compensations" in historyEndOf(failed)).toBe(false);
    expect(historyEndOf(cancelled).status).toBe(ExecutionHistoryStatus.Cancelled);
    const stopped = new ExecutionStoppedError({ message: "stopped" });
    expect(historyEndOf(stopped).status).toBe(ExecutionHistoryStatus.Stopped);
  });

  it("lists what its undo ran and the calls no checkpoint holds, when there are any", () => {
    const undone = [{ action: "undo" }] as never;
    expect(historyEndOf(new Error("down"), undone, [call(1)])).toMatchObject({
      compensations: undone,
      lostUsage: [call(1)],
    });
  });

  it("takes what its failure carries for this execution off it, after the lost calls", () => {
    const [lost, spent] = [call(1), call(2)];
    const error = carrying(new Error("down"), spent, "a");

    const other = withCarried(historyEndOf(error), "e-2");
    const end = withCarried(historyEndOf(error, undefined, [lost]), "e-1");

    expect(other.lostUsage).toEqual([]);
    expect(other.failedVisit?.steps).toEqual([]);
    expect(end.lostUsage).toEqual([lost, spent]);
    expect(end.failedVisit).toEqual(recordsNamed("a"));
    expect(unrecordedSpendOf(error, OWN)).toEqual([]);
    expect(carriedRecordsOf(error, OWN).steps).toEqual([]);
  });

  it("reads a failed undo's cause, the step's failure, and then the undo's own error", () => {
    const [step, undo] = [call(1), call(2)];
    const cause = carrying(new Error("down"), step, "step");
    const failed = new ExecutionError.CompensationFailed({ failures: [], cause });
    const end = withCarried(historyEndOf(carrying(failed, undo, "undo")), "e-1");

    expect(end.lostUsage).toEqual([step, undo]);
    expect(end.failedVisit?.steps).toEqual([{ name: "step" }, { name: "undo" }]);
  });

  it("keeps the failed step's records after the state's; a tree that did not fail keeps its state", () => {
    const state = {
      ...EMPTY_STATE,
      toolCalls: [{ name: "earlier" }],
      stepRecords: [{ name: "earlier" }],
    } as never;
    expect(withFailedVisit(state, undefined)).toBe(state);
    const all = [{ name: "a" }];
    expect(withFailedVisit(state, recordsNamed("a"))).toMatchObject({
      toolCalls: [{ name: "earlier" }, ...all],
      retrievals: all,
      actionCalls: all,
      a2aCalls: all,
      stepRecords: [{ name: "earlier" }, ...all],
    });
  });
});
