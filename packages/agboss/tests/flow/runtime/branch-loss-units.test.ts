/**
 * unwind-launch shard — unit coverage for `branch-loss.ts`: `passThroughUnsettled` and
 * `failureWithCallsKept`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionStoppedError } from "../../../src/app/lease-stopped.js";
import { lossBehind } from "../../../src/flow/runtime/compensation/lost-step.js";
import {
  failureWithCallsKept,
  passThroughUnsettled,
} from "../../../src/flow/runtime/launch/branch-loss.js";
import type { BranchRun } from "../../../src/flow/runtime/launch/branch-runner.js";
import { keptUnknownCallsOf, routedUnknownOf } from "../../../src/flow/runtime/unknown-calls.js";
import { asFixture } from "../../helpers/as-fixture.js";

vi.mock("../../../src/flow/runtime/compensation/lost-step.js", () => ({
  lossBehind: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/unknown-calls.js", () => ({
  keptUnknownCallsOf: vi.fn(),
  routedUnknownOf: vi.fn(),
}));

const makeRun = (aborted = false): BranchRun => {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return asFixture<BranchRun>({
    live: { controller },
    node: { id: "b1" },
    config: { signal: undefined },
    deps: { compensation: { tag: "parts" } },
    owner: { ticket: { launchId: "launch-1" }, launch: { joinErrors: ["join-err"] } },
    ticket: { index: 2, skip: ["skip-err"] },
  });
};

const frame = asFixture<NonNullable<Parameters<typeof passThroughUnsettled>[2]>>({
  execution: { executionId: "exec-1", tenant: { tenantId: "t1" }, rootExecutionId: "root-1" },
  step: { idempotencyKey: "k1" },
});

beforeEach(() => {
  vi.mocked(lossBehind).mockReset();
  vi.mocked(keptUnknownCallsOf).mockReset();
  vi.mocked(routedUnknownOf).mockReset();
});

describe("passThroughUnsettled", () => {
  it("throws a drained stop error when the branch was refused before its launch aborted", async () => {
    await expect(
      passThroughUnsettled(
        makeRun(false),
        new ExecutionStoppedError({ message: "stopped" }),
        undefined,
      ),
    ).rejects.toThrow("stopped");
  });

  it("skips lossBehind when frame is undefined or the launch signal is already aborted", async () => {
    await passThroughUnsettled(makeRun(false), new Error("e"), undefined);
    await passThroughUnsettled(makeRun(true), new Error("e"), frame);
    expect(lossBehind).not.toHaveBeenCalled();
  });

  it("passes the branch identity to lossBehind and throws the loss when present", async () => {
    const error = new Error("branch-err");
    const run = makeRun(false);
    vi.mocked(lossBehind).mockResolvedValueOnce(undefined);

    await passThroughUnsettled(run, error, frame);
    expect(lossBehind).toHaveBeenCalledExactlyOnceWith(
      {
        node: run.node,
        frame,
        parts: run.deps.compensation,
        signal: undefined,
        branch: { launchId: "launch-1", index: 2 },
      },
      error,
    );

    const loss = new Error("lost");
    vi.mocked(lossBehind).mockResolvedValueOnce(asFixture(loss));
    await expect(passThroughUnsettled(run, error, frame)).rejects.toBe(loss);
  });
});

describe("failureWithCallsKept", () => {
  it("returns a routed error without keeping unknown calls", async () => {
    const thrown = new Error("raw");
    const routed = new Error("routed");
    vi.mocked(routedUnknownOf).mockReturnValue(routed);

    expect(await failureWithCallsKept(makeRun(), thrown, frame)).toBe(routed);
    expect(keptUnknownCallsOf).not.toHaveBeenCalled();
  });

  it("returns thrown without keeping unknown calls when frame is undefined", async () => {
    const thrown = new Error("raw");
    vi.mocked(routedUnknownOf).mockReturnValue(undefined);

    expect(await failureWithCallsKept(makeRun(), thrown, undefined)).toBe(thrown);
    expect(keptUnknownCallsOf).not.toHaveBeenCalled();
  });

  it("keeps unknown calls and returns thrown when unrouted and frame is defined", async () => {
    const thrown = new Error("raw");
    const run = makeRun();
    vi.mocked(routedUnknownOf).mockReturnValue(undefined);

    expect(await failureWithCallsKept(run, thrown, frame)).toBe(thrown);
    expect(keptUnknownCallsOf).toHaveBeenCalledExactlyOnceWith(
      run.deps.compensation,
      frame,
      thrown,
    );
  });
});
