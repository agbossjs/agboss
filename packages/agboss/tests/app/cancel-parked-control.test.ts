/**
 * #1863: `cancelExecution` of a tree an operator parked — ended by the call, or `Requested` once `endsWithin` has passed, on an
 * `Ingress` instance (which ends no tree) at once — and what the drain of an erasure does with an end that fails late.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { eraseDataIn, resumedErasures } from "../../src/app/erase-data.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type ExecutionCancelRequest,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import { ExecutionRole } from "../../src/index.js";
import { executionControlOf } from "../../src/app/execution-control.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { BACKENDS } from "./erase-actor.fixture.js";
import { ANN, ends, parked } from "./erase-parked.fixture.js";
import {
  hangRefunds,
  ParkedOrderApplication,
  refunds,
  resetRefunds,
} from "./fixtures/erase-parked.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import { letAllGo, resetFencedEffect } from "./fixtures/fenced-effect.workflow.js";

beforeEach(() => {
  resetFencedEffect();
  resetRefunds();
});
afterEach(letAllGo);

/** A control whose first cancel answers `Requested` and then fails with `late`; asked again, the tree is over. */
function failingLate(late: Error) {
  const asked: ExecutionCancelRequest[] = [];
  const control: ExecutionControl = {
    cancelExecution: (request) => {
      asked.push(request);
      if (asked.length > 1) return Promise.resolve(ExecutionCancelOutcome.Ended);
      request.onLateFailure?.(late);
      return Promise.resolve(ExecutionCancelOutcome.Requested);
    },
    executionStateOf: () => Promise.resolve({ status: DurableExecutionStatus.Cancelled }),
    claimExecutionId: () => Promise.resolve(true),
  };
  let slept = 0;
  const clock = {
    now: () => new Date(1_000_000 + slept),
    sleep: (delay: Milliseconds) => {
      slept += delay;
      return Promise.resolve();
    },
  };
  return { asked, control, clock };
}

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "an end that fails after the drain went on (%s)",
  (_name, make) => {
    it.each([
      ["a lost call is asked for again, and counted once", new Error("connection reset"), 2],
      [
        "an undo that failed is over, and not asked for again",
        new ExecutionError.CompensationFailed({ failures: [], cause: new Error("cancelled") }),
        1,
      ],
    ])("%s", async (_what, late, calls) => {
      const backend = make();
      await backend.leases.claimExecutionId({
        ...{ executionId: "live", tenantId: "default", ownerId: "ann", threadId: "t" },
      });
      const { asked, control, clock } = failingLate(late);

      const report = await eraseDataIn(
        backend.surface({ control, clock, stores: {} }),
        { ownerId: "ann" },
        {},
      );

      expect(asked).toHaveLength(calls);
      expect(report).toMatchObject({
        status: EraseStatus.Completed,
        trees: { total: 1, cancelled: 1 },
        unfinishedUndo: [],
      });
    });

    it("is told to the log in a sweep's look, which nobody waits for", async () => {
      const backend = make();
      await backend.leases.claimExecutionId({
        ...{ executionId: "live", tenantId: "default", ownerId: "ann", threadId: "t" },
      });
      const late = new ExecutionError.CompensationFailed({
        ...{ failures: [], cause: new Error("cancelled") },
      });
      const { control, clock } = failingLate(late);
      const surface = backend.surface({ control, clock, stores: {} });
      await eraseDataIn({ ...surface, runsJobs: false }, { ownerId: "ann" }, {});
      const told: string[] = [];

      await resumedErasures(surface, {
        failed: new Map(),
        onFailure: (text) => told.push(text),
      });

      expect(told).toHaveLength(1);
      expect(told[0]).toContain("the end of execution live failed after its erasure went on");
    });
  },
);

const test = testWith(ParkedOrderApplication, {
  instances: [{ role: ExecutionRole.All }, { role: ExecutionRole.Ingress }],
});

function controlOf(app: TestApp): ExecutionControl {
  const control = executionControlOf(app);
  if (control === undefined) throw new Error("the app has no execution control");
  return control;
}

describe("cancelExecution of a parked tree", () => {
  const cancelOf = (rootExecutionId: string): ExecutionCancelRequest => ({
    ...{ tenantId: "default", rootExecutionId, threadId: "t-o-1", ...ANN },
  });

  test("ends it, its undo run, and finds it over the next time", async ({ apps }) => {
    const [worker] = await ends(apps);
    const root = await parked(worker, "o-1");
    const control = controlOf(worker);

    expect(await control.cancelExecution(cancelOf(root))).toBe(ExecutionCancelOutcome.Ended);
    expect(refunds.sent).toEqual(["payment-o-1"]);
    expect(await control.cancelExecution(cancelOf(root))).toBe(ExecutionCancelOutcome.AlreadyOver);
    expect(refunds.begun).toEqual(["payment-o-1"]);
  });

  test("an undo longer than endsWithin goes on: requested, then over", async ({ apps, clock }) => {
    const [worker] = await ends(apps);
    const root = await parked(worker, "o-1");
    const control = controlOf(worker);
    const letGo = hangRefunds();

    const cancel = control.cancelExecution({ ...cancelOf(root), endsWithin: seconds(1) });
    await settle();
    expect(refunds.begun).toEqual(["payment-o-1"]);
    await clock.advance(seconds(1));

    expect(await cancel).toBe(ExecutionCancelOutcome.Requested);
    expect(refunds.sent).toEqual([]);
    letGo();
    await settle();
    expect(refunds.sent).toEqual(["payment-o-1"]);
    expect(await control.executionStateOf(cancelOf(root))).toMatchObject({
      status: DurableExecutionStatus.Cancelled,
    });
  });

  test("an Ingress instance runs no undo: it leaves the request to a worker", async ({ apps }) => {
    const [worker, ingress] = await ends(apps);
    const root = await parked(worker, "o-1");

    expect(await controlOf(ingress).cancelExecution(cancelOf(root))).toBe(
      ExecutionCancelOutcome.Requested,
    );
    expect(refunds.begun).toEqual([]);
  });
});
