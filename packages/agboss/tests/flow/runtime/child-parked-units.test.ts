/**
 * #1341c — what a child execution met by its tree's pause gives its parent's step (`child-parked.ts`), and the drain a
 * branch's pause crosses LangGraph as (`drained.ts`): the pause rises as it is, nothing kept of it in the tree's store but
 * a failure the child had before it; whatever outranks a pause (a launch's abort, a cancel, a stop, a lost lease) does.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../../src/app/lease-stopped.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { newRunContext, type RunContext } from "../../../src/core/run-context.js";
import { executionScopeOf } from "../../../src/flow/runtime/carried-scope.js";
import { carrySpend } from "../../../src/flow/runtime/carried-spend.js";
import type { ChildParent } from "../../../src/flow/runtime/child-failure.js";
import {
  assertNotParked,
  childEndCauseOf,
  givenUpStreamErrorOf,
} from "../../../src/flow/runtime/child-parked.js";
import { asGivenUp, givenUpEnd } from "../../../src/flow/runtime/given-up.js";
import { childUnwindingKeyOf } from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { drainedBy, undrained } from "../../../src/flow/runtime/drained.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { noteNodeFailure } from "../../../src/flow/runtime/run-failure.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import * as clock from "../../../src/infrastructure/clock.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { GraphInterrupt, isGraphDrained } from "../../../src/langchain-adapter/graph.js";
import { asFixture } from "../../helpers/as-fixture.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const IDENTITY = {
  executionId: "child-1",
  parentExecutionId: "root-1",
  rootExecutionId: "root-1",
  itemIndex: undefined,
  inheritedUsage: 0,
} as const;

const calm = new AbortController().signal;
const abortedBy = (reason: unknown): AbortSignal => AbortSignal.abort(reason);
const pause = (): ExecutionPausedError => new ExecutionPausedError();

/** What of a parent's side a parked child reads. */
interface ParentRead {
  readonly deps: { readonly compensation?: { readonly trees: InMemoryExecutionTreeRepository } };
  readonly frame: { readonly execution: { readonly tenant: { readonly tenantId: string } } };
  readonly undo: {
    readonly run: RunContext;
    readonly budgets?: { readonly record: (usage: readonly unknown[]) => Promise<void> };
  };
}

function parentOf(options: { readonly withTrees?: boolean; readonly withBudgets?: boolean } = {}) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const run = newRunContext({ runId: "child-1", signal: calm });
  const record = vi.fn((_usage: readonly unknown[]) => Promise.resolve());
  const read: ParentRead = {
    deps: options.withTrees === false ? {} : { compensation: { trees } },
    frame: { execution: { tenant: { tenantId: "acme" } } },
    undo: { run, ...(options.withBudgets === false ? {} : { budgets: { record } }) },
  };
  const marked = () => trees.findByIdInTree(TREE, childUnwindingKeyOf("child-1"));
  return { parent: read as ChildParent, run, record, marked };
}

describe("#1341c: the pause a child stopped for", () => {
  it("refused the child's next step: it rises as it is, nothing kept or counted", async () => {
    const { parent, marked, record } = parentOf();
    const met = pause();

    await expect(assertNotParked(parent, IDENTITY, met, calm)).rejects.toBe(met);
    expect(await marked()).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  it("that carries what the refused step had spent: counted, once, and only the child's own", async () => {
    const { parent, record } = parentOf();
    const met = pause();
    const usage = [recordToolCost("bank", 1)];
    carrySpend(met, usage, executionScopeOf("child-1"));
    carrySpend(met, [recordToolCost("other", 2)], executionScopeOf("child-2"));

    await expect(assertNotParked(parent, IDENTITY, met, calm)).rejects.toBe(met);
    await expect(assertNotParked(parent, IDENTITY, met, calm)).rejects.toBe(met);
    expect(record.mock.calls).toEqual([[usage]]);
  });

  it("aborted the run: it rises for whatever error the abort surfaced as, whose spend is counted", async () => {
    const { parent, record } = parentOf();
    const met = pause();
    const usage = [recordToolCost("bank", 1)];
    const surfaced = new StepError.Child({
      childExecutionId: "grandchild-1",
      workflow: { name: "w", version: "1.0.0", startedVersion: "1.0.0", configHash: "h" },
      cause: new Error("aborted"),
      usage,
    });

    await expect(assertNotParked(parent, IDENTITY, surfaced, abortedBy(met))).rejects.toBe(met);
    expect(record.mock.calls).toEqual([[usage]]);
  });

  it("after a step of the child had failed: the failure is marked for the next pass to raise", async () => {
    const { parent, run, marked } = parentOf();
    noteNodeFailure({ configurable: { run } }, "child-1", new Error("declined"));

    await expect(assertNotParked(parent, IDENTITY, pause(), calm)).rejects.toThrow(
      ExecutionPausedError,
    );
    expect(await marked()).toMatchObject({ cause: { message: "declined" } });
  });

  it("without a store of the tree or budgets: the pause still rises and skips loading unwinding marks", async () => {
    const { parent, run } = parentOf({ withTrees: false, withBudgets: false });
    noteNodeFailure({ configurable: { run } }, "child-1", new Error("declined"));
    const met = pause();
    const lazyLoadSpy = vi.spyOn(clock, "lazyLoad");
    try {
      const parked = assertNotParked(parent, IDENTITY, new Error("aborted"), abortedBy(met));
      await expect(parked).rejects.toBe(met);
      expect(lazyLoadSpy).not.toHaveBeenCalled();
    } finally {
      lazyLoadSpy.mockRestore();
    }
  });

  it("is none for a failure, a cancel, a stop, a person's pause and a lost lease", async () => {
    const { parent } = parentOf();
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const others: readonly (readonly [unknown, AbortSignal])[] = [
      [new Error("declined"), calm],
      [new Error("declined"), abortedBy(new ExecutionCancelledError())],
      [new ExecutionStoppedError(), calm],
      [new GraphInterrupt([]), abortedBy(pause())],
      [pause(), abortedBy(lost)],
    ];
    for (const [error, signal] of others)
      await expect(assertNotParked(parent, IDENTITY, error, signal)).resolves.toBeUndefined();
  });

  it("ignores non-Error thrown values when finding the pause on signal.reason, and records empty spend when pause differs from error", async () => {
    const { parent, record } = parentOf();
    const met = pause();

    await expect(
      assertNotParked(parent, IDENTITY, { cause: pause() }, abortedBy(met)),
    ).rejects.toBe(met);
    expect(record.mock.calls).toEqual([[[]]]);
  });
});

describe("#1850 #1852: givenUpStreamErrorOf marks unwinding only for a live given-up undoable child", () => {
  function givenUpParent(options: {
    readonly lease?: { readonly signal?: AbortSignal | undefined } | undefined;
    readonly canUndo?: boolean;
  }) {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const options_ = options.canUndo === false ? {} : { compensateWith: "undo-action" };
    const parent = asFixture<ChildParent>({
      deps: { compensation: { trees } },
      frame: {
        execution: {
          tenant: { tenantId: "acme" },
          ...(options.lease === undefined ? {} : { lease: options.lease }),
        },
      },
      undo: {
        child: {
          deps: {
            graph: {
              nodes: new Map([
                ["pay", { declaration: { kind: ComponentKind.Action, options: options_ } }],
              ]),
              dtos: new Map(),
            },
          },
        },
      },
    });
    const marked = () => trees.findByIdInTree(TREE, childUnwindingKeyOf("child-1"));
    return { parent, marked };
  }

  it("writes the unwinding mark when the child is given up and undoable, with no lease, undefined lease signal, or live lease signal", async () => {
    for (const lease of [undefined, {}, { signal: calm }]) {
      const { parent, marked } = givenUpParent({ lease });
      const givenUp = givenUpEnd("child-1");
      await givenUpStreamErrorOf(parent, IDENTITY, abortedBy(givenUp))(givenUp);
      expect(await marked()).toMatchObject({ isGivenUp: true });
    }
  });

  it("writes no mark for interrupt, aborted lease, hand-over, pause, stop, non-given-up error, or non-undoable child", async () => {
    const givenUp = givenUpEnd("child-1");
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const metPause = pause();
    const metStop = new ExecutionStoppedError();
    const cases: readonly (readonly [
      string,
      unknown,
      AbortSignal,
      { lease?: { signal?: AbortSignal }; canUndo?: boolean },
    ])[] = [
      ["graph-interrupt", new GraphInterrupt([]), abortedBy(givenUp), {}],
      ["aborted-lease", givenUp, abortedBy(givenUp), { lease: { signal: AbortSignal.abort() } }],
      ["hand-over", givenUp, abortedBy(lost), {}],
      ["pause-thrown", metPause, calm, {}],
      ["pause-signal", new Error("x"), abortedBy(metPause), {}],
      ["stop-thrown", metStop, calm, {}],
      ["stop-signal", new Error("x"), abortedBy(metStop), {}],
      ["given-up-stopped-thrown", asGivenUp(metStop), calm, {}],
      ["given-up-stopped-signal", givenUp, abortedBy(metStop), {}],
      ["given-up-paused-thrown", asGivenUp(metPause), calm, {}],
      ["given-up-paused-signal", givenUp, abortedBy(metPause), {}],
      ["ordinary", new Error("ordinary"), calm, {}],
      ["not-undoable", givenUp, abortedBy(givenUp), { canUndo: false }],
    ];
    for (const [label, thrown, signal, opts] of cases) {
      const { parent, marked } = givenUpParent(opts);
      await givenUpStreamErrorOf(parent, IDENTITY, signal)(thrown);
      expect(await marked(), label).toBeUndefined();
    }
  });
});

describe("#1341c: what outranks the pause that refused a child's step", () => {
  it("its launch's abort: the child is cancelled, no pause behind it", () => {
    const cause = childEndCauseOf(pause(), AbortSignal.abort());

    expect(cause).toBeInstanceOf(ExecutionCancelledError);
    expect(cause).not.toBeInstanceOf(ExecutionStoppedError);
    expect(cause).toMatchObject({ message: "the child execution was cancelled by its launch" });
  });

  it("a cancel or a stop that aborted it: that one", () => {
    const cancelled = new ExecutionCancelledError();
    const stopped = new ExecutionStoppedError();
    expect(childEndCauseOf(pause(), abortedBy(cancelled))).toBe(cancelled);
    expect(childEndCauseOf(pause(), abortedBy(stopped))).toBe(stopped);
  });

  it("nothing else: the pause, or the child's own error, as it is", () => {
    const met = pause();
    const failure = new Error("declined");
    expect(childEndCauseOf(met, calm)).toBe(met);
    expect(childEndCauseOf(met, abortedBy(pause()))).toBe(met);
    expect(childEndCauseOf(drainedBy(met), calm)).toBe(met);
    expect(childEndCauseOf(failure, AbortSignal.abort())).toBe(failure);
  });
});

describe("#1341c: a drain", () => {
  it("is LangGraph's own, says why, and gives back what drained the graph", () => {
    const met = pause();
    const drained = drainedBy(met);

    expect(isGraphDrained(drained)).toBe(true);
    expect(drained.message).toContain(met.message);
    expect(undrained(drained)).toBe(met);
  });

  it("anything else is read as it is: a failure with a cause, a drain of another's, no error", () => {
    const failure = new Error("declined", { cause: pause() });
    const foreign = drainedBy(pause());
    foreign.cause = undefined;
    expect(undrained(failure)).toBe(failure);
    expect(undrained(foreign)).toBe(foreign);
    expect(undrained("declined")).toBe("declined");
    expect(undrained(undefined)).toBeUndefined();
  });
});

describe("child-parked equivalent-mutant review disproofs", () => {
  it("does not mark unwinding when isPause sees a paused cause that is gone on the subsequent isStop walk", async () => {
    const { parent, marked } = parentOf();
    let causeReads = 0;
    const wrapper = new Error("wrapped");
    Object.defineProperty(wrapper, "cause", {
      get() {
        causeReads += 1;
        // causeReads 1: handedOverOf -> fencedErrorOf -> errorChainOf
        // causeReads 2: isPausedOrStopped -> isPause(error)
        // causeReads 3+: isPausedOrStopped -> isStop(error)
        return causeReads <= 2 ? pause() : undefined;
      },
    });
    const thrown = asGivenUp(wrapper);

    await givenUpStreamErrorOf(parent, IDENTITY, calm)(thrown);
    expect(await marked()).toBeUndefined();
  });

  it("checks isPause on an ExecutionStoppedError cause chain before short-circuiting on isStop", async () => {
    const { parent } = parentOf();
    const middle = new Error("middle");
    let causeReads = 0;
    Object.defineProperty(middle, "cause", {
      get() {
        causeReads += 1;
        return undefined;
      },
    });
    const stopped = new ExecutionStoppedError({ cause: middle });
    const thrown = asGivenUp(stopped);

    await givenUpStreamErrorOf(parent, IDENTITY, calm)(thrown);
    // 1 read in handedOverOf -> fencedErrorOf, 1 read in isPause(stopped); isStop stops at stopped
    expect(causeReads).toBe(2);
  });
});
