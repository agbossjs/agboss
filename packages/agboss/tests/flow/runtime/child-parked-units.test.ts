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
import { assertNotParked, childEndCauseOf } from "../../../src/flow/runtime/child-parked.js";
import { childUnwindingKeyOf } from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { drainedBy, undrained } from "../../../src/flow/runtime/drained.js";
import { noteNodeFailure } from "../../../src/flow/runtime/run-failure.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { GraphInterrupt, isGraphDrained } from "../../../src/langchain-adapter/graph.js";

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

  it("without a store of the tree or budgets: the pause still rises", async () => {
    const { parent, run } = parentOf({ withTrees: false, withBudgets: false });
    noteNodeFailure({ configurable: { run } }, "child-1", new Error("declined"));
    const met = pause();

    const parked = assertNotParked(parent, IDENTITY, new Error("aborted"), abortedBy(met));
    await expect(parked).rejects.toBe(met);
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
