/**
 * #1458: the framework's hold, call by call: what raising it asks of the store and tells the log, the held
 * output a caller gets, the hold of a tree whose plan could not be read (the observer told, the record parked, the
 * lease always released), and which errors are a reason to hold.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  checkpoint: vi.fn(),
  parked: vi.fn(),
}));

vi.mock("../../src/app/cancelled-output.js", () => ({ checkpointOf: mocks.checkpoint }));
vi.mock("../../src/app/parked-output.js", () => ({ parkedRecord: mocks.parked }));
vi.mock("../../src/run/versions.js", () => ({
  executionVersions: () => ({ configHash: "build-hash" }),
}));
vi.mock("../../src/tracing/trace-url.js", () => ({
  traceUrlFieldOf: (_tracing: unknown, site: unknown) => ({ traceSite: site }),
}));
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: (state: { runId: string }) => ({ at: `event-of-${state.runId}` }),
}));

import { heldAtPlan, heldOutputOf, raisedHold } from "../../src/app/framework-hold.js";
import { holdReasonOf, unsealErrorOf } from "../../src/app/hold-reason.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/app/sealed-checkpointer.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  HeldStepError,
  RequiredInputMissingError,
  RestoredValueInvalidError,
} from "../../src/flow/runtime/hold-errors.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";

const state = { tenantId: "acme", runId: "run-1", threadId: "thread-1" } as never;
const heldAt = { reason: HoldReason.CheckpointUnreadable, heldAt: 1, liftAt: null, holdEpoch: 1 };

function partsOf() {
  const deps = {
    log: { warn: vi.fn() },
    observer: { onExecutionPause: vi.fn().mockResolvedValue(undefined) },
    config: { name: "refund-flow" },
    tracing: "tracing",
  };
  const leases = { raiseFrameworkHold: vi.fn().mockResolvedValue(heldAt) };
  return { deps, leases, parts: { deps, leases } as never };
}

const unseal = () => new CheckpointUnsealError({ reason: UnsealReason.KeyLost });

beforeEach(() => {
  mocks.checkpoint.mockReset();
  mocks.parked.mockReset();
});

describe("#1458: which errors hold", () => {
  it("an unseal error is found as it is, or as the cause of what wraps it, at any depth; nothing else is", () => {
    const error = unseal();

    expect(unsealErrorOf(error)).toBe(error);
    expect(unsealErrorOf(new Error("wrap", { cause: error }))).toBe(error);
    expect(unsealErrorOf(new Error("a", { cause: new Error("b", { cause: error }) }))).toBe(error);
    expect(unsealErrorOf(new Error("plain"))).toBeUndefined();
    expect(unsealErrorOf("text")).toBeUndefined();
    expect(unsealErrorOf(undefined)).toBeUndefined();
  });

  it("a step that must not run holds for its own reason, however deeply wrapped; an unseal error for an unreadable checkpoint", () => {
    const missing = new RequiredInputMissingError({ node: "n", field: "f", producers: [] });
    const invalid = new RestoredValueInvalidError({ dto: "D", slot: "s", fields: [] });

    expect(holdReasonOf(missing)).toBe(HoldReason.RequiredInputMissing);
    expect(holdReasonOf(invalid)).toBe(HoldReason.RestoredValueInvalid);
    expect(holdReasonOf(new Error("wrap", { cause: invalid }))).toBe(
      HoldReason.RestoredValueInvalid,
    );
    expect(holdReasonOf(new HeldStepError(HoldReason.CheckpointUnreadable, "x"))).toBe(
      HoldReason.CheckpointUnreadable,
    );
    expect(holdReasonOf(unseal())).toBe(HoldReason.CheckpointUnreadable);
    expect(holdReasonOf(new Error("wrap", { cause: unseal() }))).toBe(
      HoldReason.CheckpointUnreadable,
    );
    expect(holdReasonOf(new Error("plain"))).toBeUndefined();
    expect(holdReasonOf(undefined)).toBeUndefined();
  });
});

describe("#1458: raising the hold", () => {
  it("asks the store for the reason and the build, in the tree's name, with the Held history row; logs once with ids only", async () => {
    const { parts, deps, leases } = partsOf();

    const hold = await raisedHold(parts, state, HoldReason.RequiredInputMissing);

    expect(hold).toBe(heldAt);
    expect(leases.raiseFrameworkHold).toHaveBeenCalledTimes(1);
    expect(leases.raiseFrameworkHold).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "run-1" },
      { reason: HoldReason.RequiredInputMissing, heldByBuildId: "build-hash" },
      {
        tenantId: "acme",
        threadId: "thread-1",
        toStatus: ThreadStatus.Held,
        trigger: StatusTrigger.Hold,
        reason: HoldReason.RequiredInputMissing,
      },
    );
    expect(deps.log.warn).toHaveBeenCalledTimes(1);
    expect(deps.log.warn).toHaveBeenCalledWith(
      "execution.held",
      `execution run-1 is held by the framework (${heldAt.reason}): no further step or undo runs, and what ran before stays as it is — fix the cause, then lift the hold`,
      { executionId: "run-1", tenantId: "acme" },
    );
  });
});

const values = {
  path: ["a", "b"],
  usage: [],
  launches: ["l"],
  children: [{ workflow: "child", children: [] }],
  handledErrors: ["h"],
  compensations: [],
  toolCalls: ["t"],
  retrievals: ["r"],
};

describe("#1458: the held output", () => {
  it("is Paused, held, with the reason, the ids, the checkpoint's own records and the trace site", async () => {
    mocks.checkpoint.mockResolvedValue(values);
    const { deps } = partsOf();

    const out = await heldOutputOf(deps as never, state, {
      reason: HoldReason.RestoredValueInvalid,
    });

    expect(out).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: false,
      isHeld: true,
      holdReason: HoldReason.RestoredValueInvalid,
      threadId: "thread-1",
      tenantId: "acme",
      executionId: "run-1",
      path: ["a", "b"],
      launches: ["l"],
      handledErrors: ["h"],
      toolCalls: ["t"],
      retrievals: ["r"],
      pending: [],
      children: [{ workflow: "child", pauses: [], children: [] }],
      compensations: [],
      traceSite: {
        workflow: "refund-flow",
        threadId: "thread-1",
        tenantId: "acme",
        runId: "run-1",
      },
    });
    expect(out.spend).toBeDefined();
    expect(mocks.checkpoint).toHaveBeenCalledWith(deps, state);
  });
});

describe("#1458: the hold of a tree whose plan could not be read", () => {
  it("raises the hold, tells the observer, parks the record, releases the lease and returns the held output", async () => {
    mocks.checkpoint.mockResolvedValue(values);
    const { parts, deps, leases } = partsOf();
    const lease = { release: vi.fn().mockResolvedValue(undefined) } as never;

    const out = await heldAtPlan(parts, state, lease, unseal());

    expect(out).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
    });
    expect(leases.raiseFrameworkHold).toHaveBeenCalledTimes(1);
    expect(deps.observer.onExecutionPause).toHaveBeenCalledWith({
      at: "event-of-run-1",
      pending: [],
      isExternallyPaused: false,
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
    });
    expect(mocks.parked).toHaveBeenCalledWith(parts, state, out, lease);
    expect(asFixture<{ release: ReturnType<typeof vi.fn> }>(lease).release).toHaveBeenCalledTimes(
      1,
    );
  });

  it("an error that is no reason to hold changes nothing and leaves the lease to the caller", async () => {
    const { parts, leases } = partsOf();
    const lease = { release: vi.fn() } as never;

    expect(await heldAtPlan(parts, state, lease, new Error("plain"))).toBeUndefined();
    expect(leases.raiseFrameworkHold).not.toHaveBeenCalled();
    expect(asFixture<{ release: ReturnType<typeof vi.fn> }>(lease).release).not.toHaveBeenCalled();
  });

  it("releases the lease even when raising the hold fails, and the failure is the caller's", async () => {
    const { parts, leases } = partsOf();
    leases.raiseFrameworkHold.mockRejectedValue(new Error("store down"));
    const lease = { release: vi.fn().mockResolvedValue(undefined) } as never;

    await expect(heldAtPlan(parts, state, lease, unseal())).rejects.toThrow("store down");
    expect(asFixture<{ release: ReturnType<typeof vi.fn> }>(lease).release).toHaveBeenCalledTimes(
      1,
    );
    expect(mocks.parked).not.toHaveBeenCalled();
  });
});
