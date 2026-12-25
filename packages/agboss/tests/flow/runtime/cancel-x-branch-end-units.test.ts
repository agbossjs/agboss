import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { fencedRefusalOf } from "../../../src/app/lease-lost.js";
import { HeldStepError } from "../../../src/flow/runtime/hold-errors.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import { carrySpend, unrecordedSpendOf } from "../../../src/flow/runtime/carried-spend.js";
import { executionScopeOf, stepScopeOf } from "../../../src/flow/runtime/carried-scope.js";
import { givenUpEnd } from "../../../src/flow/runtime/given-up.js";
import { usd } from "../../../src/units/index.js";
/**
 * #1366 (shard `cancel-x-runs`): how a branch that threw ends (`branch-end.ts`) — cancelled when its launch was
 * aborted or its pause withdrawn, a hand-over and a cancel of the execution passed through as they are, the
 * failures kept for the join and forgotten with the launch or the execution.
 */
import { describe, expect, it } from "vitest";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { newRunContext } from "../../../src/core/run-context.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { PauseWithdrawnError } from "../../../src/flow/runtime/pause.js";
import {
  BranchErrors,
  branchRecordOf,
  executionSignalOf,
  failedStatusOf,
  failureOfBranch,
  firstFailedOf,
  keptErrorOf,
  leftBehind,
  passThroughRefused,
  passThroughStops,
  tallyStopped,
} from "../../../src/flow/runtime/launch/branch-end.js";
import { BranchStatus } from "../../../src/flow/runtime/launch/records.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../../src/app/lease-stopped.js";
import { undrained } from "../../../src/flow/runtime/drained.js";

const stepFailed = (): Error => new StepError.Action({ action: "x-action", cause: "boom" });
const arbiterFailed = (): Error => Object.create(StepError.Arbiter.prototype) as Error;
const expired = (): Error => Object.create(StepError.PauseExpired.prototype) as Error;

function siteOf(options: { aborted?: boolean; skip?: readonly string[]; isQuorum?: boolean } = {}) {
  const controller = new AbortController();
  if (options.aborted === true) controller.abort();
  return {
    live: { controller },
    ticket: { skip: options.skip ?? [] },
    isQuorum: options.isQuorum ?? false,
  } as never;
}

describe("#1341c: a pause or a stop that refused a branch's step", () => {
  const liveOf = (aborted: boolean) =>
    ({
      controller: { signal: aborted ? AbortSignal.abort() : new AbortController().signal },
    }) as never;
  const thrownBy = (aborted: boolean, error: unknown): unknown => {
    try {
      passThroughRefused(liveOf(aborted), error);
    } catch (thrown) {
      return thrown;
    }
    return "nothing";
  };

  it("drains the pass, unless its launch was aborted first", () => {
    for (const refused of [new ExecutionPausedError(), new ExecutionStoppedError()]) {
      expect(undrained(thrownBy(false, refused))).toBe(refused);
      expect(thrownBy(false, refused)).not.toBe(refused);
      expect(thrownBy(true, refused)).toBe("nothing");
    }
  });

  it("a cancel and a failure are not refusals", () => {
    expect(thrownBy(false, new ExecutionCancelledError())).toBe("nothing");
    expect(thrownBy(false, stepFailed())).toBe("nothing");
  });
});

describe("#1366: the status of a branch that threw", () => {
  it("a pause that expired is the branch's own outcome, though its launch was aborted by then", () => {
    expect(failedStatusOf(siteOf({ aborted: true }), expired())).toBe(BranchStatus.Expired);
    expect(failedStatusOf(siteOf(), expired())).toBe(BranchStatus.Expired);
  });

  it("a launch aborted first, or a pause withdrawn (also through a cause): cancelled", () => {
    expect(failedStatusOf(siteOf({ aborted: true }), new Error("x"))).toBe(BranchStatus.Cancelled);
    expect(failedStatusOf(siteOf({ aborted: true }), stepFailed())).toBe(BranchStatus.Cancelled);
    const withdrawn = new PauseWithdrawnError({ message: "withdrawn" });
    expect(failedStatusOf(siteOf(), withdrawn)).toBe(BranchStatus.Cancelled);
    expect(failedStatusOf(siteOf(), new Error("wrapped", { cause: withdrawn }))).toBe(
      BranchStatus.Cancelled,
    );
  });

  it("an arbiter's error, or anything that is no step failure: failed — whatever it skips", () => {
    expect(failedStatusOf(siteOf({ skip: ["*"] }), arbiterFailed())).toBe(BranchStatus.Failed);
    expect(failedStatusOf(siteOf({ isQuorum: true }), arbiterFailed())).toBe(BranchStatus.Failed);
    expect(failedStatusOf(siteOf({ skip: ["*"] }), new Error("a limit"))).toBe(BranchStatus.Failed);
    expect(failedStatusOf(siteOf({ isQuorum: true }), "plain text")).toBe(BranchStatus.Failed);
  });

  it("a code timeout: an arbiter's fails the launch, any other code's is its own branch's (#1877)", () => {
    for (const codeKind of ["arbiter", "judge", "router", "guardrail"] as const) {
      const timeout = Object.assign(Object.create(StepError.CodeTimeout.prototype) as Error, {
        codeKind,
      });
      const status = codeKind === "arbiter" ? BranchStatus.Failed : BranchStatus.Skipped;

      expect(failedStatusOf(siteOf({ isQuorum: true }), timeout)).toBe(status);
      expect(failedStatusOf(siteOf({ skip: ["*"] }), timeout)).toBe(status);
      expect(failedStatusOf(siteOf(), timeout)).toBe(BranchStatus.Failed);
    }
  });

  it("a step failure: skipped under skip() or in a quorum, else failed", () => {
    expect(failedStatusOf(siteOf({ skip: ["*"] }), stepFailed())).toBe(BranchStatus.Skipped);
    expect(failedStatusOf(siteOf({ isQuorum: true }), stepFailed())).toBe(BranchStatus.Skipped);
    expect(failedStatusOf(siteOf(), stepFailed())).toBe(BranchStatus.Failed);
  });

  it("a failed undo is always failed, even when the launch is aborted or skips everything (#1860)", () => {
    const failedUndo = Object.create(ExecutionError.CompensationFailed.prototype) as Error;
    expect(failedStatusOf(siteOf({ aborted: true, skip: ["*"], isQuorum: true }), failedUndo)).toBe(
      BranchStatus.Failed,
    );
  });
});

describe("#1366: the stops that are no outcome of a branch", () => {
  const lost = () => new ExecutionLeaseLostError({ rootExecutionId: "root-1" });

  it("the execution's own signal is the run's; without a run on the config, the config's signal", () => {
    const run = newRunContext({ runId: "exec-1" });

    expect(executionSignalOf({ configurable: { run } }, "exec-1")).toBe(run.signal);
    const own = new AbortController();
    expect(executionSignalOf({ signal: own.signal }, "exec-1")).toBe(own.signal);
    expect(executionSignalOf(undefined, "exec-1").aborted).toBe(false);
  });

  it("nothing stopped: nothing thrown", () => {
    expect(() => {
      passThroughStops({ configurable: { run: newRunContext({ runId: "exec-1" }) } }, "exec-1");
    }).not.toThrow();
    expect(() => {
      passThroughStops(undefined, "exec-1", new Error("a branch's own failure"));
    }).not.toThrow();
  });

  it("the execution cancelled: thrown as a cancel of the launch, whichever signal says so", () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const byRun = {
      configurable: { run: newRunContext({ runId: "exec-1", signal: cancelled.signal }) },
    };
    const byCall = { signal: cancelled.signal };

    for (const config of [byRun, byCall]) {
      const thrown = (() => {
        try {
          passThroughStops(config, "exec-1");
        } catch (error) {
          return error;
        }
        return undefined;
      })();
      expect(thrown).toBeInstanceOf(ExecutionCancelledError);
      expect((thrown as Error).message).toBe(
        "the execution was cancelled during a parallel launch",
      );
    }
  });

  it("the call's own signal aborted, though the run's is not: the same cancel", () => {
    const own = new AbortController();
    own.abort();
    const config = {
      signal: own.signal,
      configurable: { run: newRunContext({ runId: "exec-1" }) },
    };

    expect(() => {
      passThroughStops(config, "exec-1");
    }).toThrow(ExecutionCancelledError);
  });

  it("a hand-over (the lease lost, found in the call's signal) is thrown as it is, before a cancel", () => {
    const stop = new AbortController();
    const reason = lost();
    stop.abort(reason);

    expect(() => {
      passThroughStops({ signal: stop.signal }, "exec-1");
    }).toThrow(reason);
  });

  it("a fenced write behind the branch's error is a hand-over: it is the one thrown, before the cancel the signal says", () => {
    const stop = new AbortController();
    stop.abort(new ExecutionCancelledError({ message: "cancelled" }));
    const fenced = fencedRefusalOf({ scopeKey: "acme:root-1", token: 1, observedToken: 2 });

    expect(() => {
      passThroughStops({ signal: stop.signal }, "exec-1", new Error("wrapped", { cause: fenced }));
    }).toThrow(fenced);
  });

  it("an error that is no hand-over leaves the decision to the signal: a cancel", () => {
    const stop = new AbortController();
    stop.abort(new ExecutionCancelledError({ message: "cancelled" }));

    expect(() => {
      passThroughStops({ signal: stop.signal }, "exec-1", new Error("wrapped", { cause: lost() }));
    }).toThrow(ExecutionCancelledError);
  });

  it("a hold error is thrown as it is, and a frame moves its carried spend up to the execution scope", () => {
    const hold = new HeldStepError(HoldReason.CheckpointUnreadable, "held");
    const frame = {
      execution: { executionId: "exec-1" },
      step: { idempotencyKey: "step-1" },
    } as never;
    const spend = [{ caller: "a", model: "m", costUsd: usd(0.25) }] as never;
    carrySpend(hold, spend, stepScopeOf(frame));

    expect(() => {
      passThroughStops(undefined, "exec-1", hold, frame);
    }).toThrow(hold);
    expect(unrecordedSpendOf(hold, stepScopeOf(frame))).toEqual([]);
    expect(unrecordedSpendOf(hold, executionScopeOf("exec-1"))).toHaveLength(1);
  });
});

describe("#1366: the record of a branch and the errors kept for the join", () => {
  it("the record: launch, index, status, what was read — a value, an error or a mark only when there is one", () => {
    expect(branchRecordOf("launch-1", 2, { status: BranchStatus.Cancelled, read: ["a"] })).toEqual({
      launchId: "launch-1",
      index: 2,
      status: BranchStatus.Cancelled,
      read: ["a"],
    });
    const full = branchRecordOf("launch-1", 0, {
      status: BranchStatus.Finished,
      value: { k: 1 } as never,
      read: [],
      error: { message: "e" } as never,
      mark: { voted: true } as never,
    });
    expect(full).toMatchObject({ value: { k: 1 }, error: { message: "e" }, voted: true });
    const bare = branchRecordOf("launch-1", 2, { status: BranchStatus.Cancelled, read: ["a"] });
    expect("value" in bare).toBe(false);
    expect("error" in bare).toBe(false);
    expect(Object.keys(bare).sort()).toEqual(["index", "launchId", "read", "status"]);
  });

  it("an error is found as it was thrown, by launch and index; unknown is undefined", () => {
    const errors = new BranchErrors();
    const boom = new Error("boom");
    errors.keep("launch-1", 3, boom);

    expect(errors.find("launch-1", 3)).toBe(boom);
    expect(errors.find("launch-1", 2)).toBeUndefined();
    expect(errors.find("launch-2", 3)).toBeUndefined();
  });

  it("a launch's errors go with its join, another launch's whose id starts the same stay", () => {
    const errors = new BranchErrors();
    errors.keep("exec:1", 0, "a");
    errors.keep("exec:1", 1, "b");
    errors.keep("exec:10", 0, "c");

    errors.forgetLaunch("exec:1");

    expect(errors.find("exec:1", 0)).toBeUndefined();
    expect(errors.find("exec:1", 1)).toBeUndefined();
    expect(errors.find("exec:10", 0)).toBe("c");
  });

  it("an execution's errors go with its tree; a launch id starts with the execution's id and a colon", () => {
    const errors = new BranchErrors();
    errors.keep("exec-1:launch-a", 0, "a");
    errors.keep("exec-1:launch-b", 1, "b");
    errors.keep("exec-10:launch-a", 0, "c");
    errors.keep("exec-1", 0, "d");

    errors.forgetExecution("exec-1");

    expect(errors.find("exec-1:launch-a", 0)).toBeUndefined();
    expect(errors.find("exec-1:launch-b", 1)).toBeUndefined();
    expect(errors.find("exec-10:launch-a", 0)).toBe("c");
    expect(errors.find("exec-1", 0)).toBe("d");
  });

  it("a branch stopped by an exhausted budget fails with the budget's error, whatever it surfaced as; its own limit stays", () => {
    const stop = new AbortController();
    const budget = new Error("budget");
    stop.abort(budget);
    const limit: Error = Object.create(LimitError.prototype);
    const other = new Error("surfaced as");

    expect(failureOfBranch(stop.signal, other)).toBe(budget);
    expect(failureOfBranch(stop.signal, limit)).toBe(limit);
    expect(failureOfBranch(new AbortController().signal, other)).toBe(other);
    expect(failureOfBranch(undefined, other)).toBe(other);
  });

  it("firstFailedOf prefers CompensationFailed, else first Failed, and ignores non-Failed records", () => {
    const skipped = branchRecordOf("l", 0, { status: BranchStatus.Skipped, read: [] });
    const first = branchRecordOf("l", 1, {
      status: BranchStatus.Failed,
      read: [],
      error: { code: "step.action", message: "a" } as never,
    });
    const noError = branchRecordOf("l", 2, { status: BranchStatus.Failed, read: [] });
    const undo = branchRecordOf("l", 3, {
      status: BranchStatus.Failed,
      read: [],
      error: { code: ExecutionError.CompensationFailed.code, message: "u" } as never,
    });

    expect(firstFailedOf([skipped])).toBeUndefined();
    expect(firstFailedOf([skipped, first, noError])).toBe(first);
    expect(firstFailedOf([skipped, noError, first, undo])).toBe(undo);
  });

  it("keptErrorOf drops error for ordinary Cancelled and keeps it for given-up child or Failed", () => {
    const givenUp = new StepError.Child({
      workflow: { name: "child", version: "1.0.0", startedVersion: "1.0.0", configHash: "h" },
      childExecutionId: "c-1",
      message: "child gave up",
      cause: givenUpEnd("c-1"),
    });
    expect(keptErrorOf(BranchStatus.Cancelled, new Error("sibling"))).toEqual({});
    expect(keptErrorOf(BranchStatus.Cancelled, givenUp).error).toBeDefined();
    expect(keptErrorOf(BranchStatus.Failed, new Error("boom")).error).toBeDefined();
  });

  it("leftBehind returns the first Cancelled record carrying an error", () => {
    const failed = branchRecordOf("l", 0, {
      status: BranchStatus.Failed,
      read: [],
      error: { message: "f" } as never,
    });
    const cancelledPlain = branchRecordOf("l", 1, { status: BranchStatus.Cancelled, read: [] });
    const cancelledLost = branchRecordOf("l", 2, {
      status: BranchStatus.Cancelled,
      read: [],
      error: { message: "lost" } as never,
    });

    expect(leftBehind([failed, cancelledPlain])).toBeUndefined();
    expect(leftBehind([failed, cancelledPlain, cancelledLost])).toBe(cancelledLost);
  });

  it("tallyStopped tallies carried spend when stopped, held or handed over, and not otherwise", () => {
    const makeRun = (signal?: AbortSignal) => {
      const tallied: unknown[] = [];
      return {
        tallied,
        run: {
          config: signal === undefined ? undefined : { signal },
          state: { runId: "exec-1" },
          answered: [{ caller: "a", model: "m", costUsd: usd(1) }] as never,
          deps: {
            limits: {
              budgets: {
                tally: (records: readonly unknown[]) => {
                  tallied.push(...records);
                  return records;
                },
              },
            },
          },
        } as never,
      };
    };
    const scope = executionScopeOf("exec-1");

    const live = makeRun(undefined);
    tallyStopped(live.run, new Error("ordinary"), scope);
    expect(live.tallied).toEqual([]);

    const stopped = makeRun(AbortSignal.abort(new ExecutionCancelledError()));
    tallyStopped(stopped.run, new Error("x"), scope);
    expect(stopped.tallied).toHaveLength(1);

    const held = makeRun(undefined);
    tallyStopped(held.run, new HeldStepError(HoldReason.CheckpointUnreadable, "h"), scope);
    expect(held.tallied).toHaveLength(1);

    const handed = makeRun(undefined);
    tallyStopped(
      handed.run,
      fencedRefusalOf({ scopeKey: "acme:root-1", token: 1, observedToken: 2 }),
      scope,
    );
    expect(handed.tallied).toHaveLength(1);
  });
});
