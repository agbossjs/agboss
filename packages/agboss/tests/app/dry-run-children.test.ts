/**
 * #1865, #1620 — a dry run and the children that go to a worker. A worker claims from the application's own queue and runs in its own
 * context, so a dry run would neither be seen by it nor reach it: its children run in its own process, inside it. A real run
 * beside it has its child done by a worker, which gets nothing of either call.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { targetOf } from "../../src/app/store-call-bound.js";
import { ChildExecutionQueueRepository, ExecutionStatus } from "../../src/index.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  DryRunChildrenApplication,
  ForkingWorkflowStart,
  GrandparentWorkflowStart,
  ParentWorkflowStart,
  request,
  sent,
} from "./fixtures/dry-run-children.workflow.js";
import { live, resetLive } from "./fixtures/dry-run.workflow.js";

const test = testWith(DryRunChildrenApplication, { concurrency: TestConcurrency.Real });
const input = { orderId: "7" };

const reset = (): void => {
  resetLive();
  sent.steps = [];
  sent.dryRunGate = undefined;
};
beforeEach(reset);
afterEach(reset);

/** The rows the application's own child queue is given from here on. */
const queuedIn = (app: TestApp) => {
  const queue = targetOf(app.resolve(ChildExecutionQueueRepository));
  return vi.spyOn(queue as ChildExecutionQueueRepository, "saveIfAbsent").mock.calls;
};

describe("#1865: the children of a dry run", () => {
  test.for([
    ["a child for any worker", ParentWorkflowStart],
    ["a child of a child, both for any worker", GrandparentWorkflowStart],
    ["a child for a process of its own", ForkingWorkflowStart],
  ] as const)("%s: runs to its end inside the dry run", async ([, start], { app, clock }) => {
    await app.ready();
    const from = clock.now();
    const rows = queuedIn(app);

    const result = await app.simulate(start as never, input as never);

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(result.output).toMatchObject({ amount: expect.any(Number) as number });
    expect(sent.steps).toEqual([{ isDryRun: true, request: undefined }]);
    expect(live.mails).toBe(0);
    expect(result.simulation.effects).toEqual([
      expect.objectContaining({ declaredEffect: "writes-external", partialStep: true }),
    ]);
    expect(rows).toEqual([]);
    expect(clock.now()).toEqual(from);
  });

  test("a real run beside it has its child done by a worker, in the worker's own context", async ({
    app,
  }) => {
    await app.ready();
    const rows = queuedIn(app);
    let open: () => void = () => undefined;
    sent.dryRunGate = new Promise((resolve) => {
      open = resolve;
    });
    const dryRun = app.simulate(ParentWorkflowStart as never, input as never);
    await vi.waitFor(() => {
      expect(sent.steps).toHaveLength(1);
    });

    const real = await request.run("the caller", () => execute(app, ParentWorkflowStart, input));

    expect(real.output).toEqual({ receiptId: "live-7", amount: 1 });
    expect(rows.map(([row]) => row.workflow)).toEqual(["mail-workflow"]);
    expect(sent.steps).toEqual([
      { isDryRun: true, request: undefined },
      { isDryRun: false, request: undefined },
    ]);
    expect(live.mails).toBe(1);
    open();
    expect((await dryRun).status).toBe(ExecutionStatus.Finished);
    expect(live.mails).toBe(1);
  });
});
