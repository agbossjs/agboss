/**
 * #1366 (budget-flow shard) — unit coverage for `agentLoops` (build-loops.ts) and `completedVisit`/`failedVisit`
 * (visit-execute.ts), killing surviving mutants on pause checkpointer optionality, non-recursive branches,
 * `throwIfClosed` inside the tree slot, `boundBeforeStep` short-circuiting, and `isAgain` step counting.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentLoops } from "../../../src/flow/runtime/build-loops.js";
import { completedVisit, failedVisit } from "../../../src/flow/runtime/visit-execute.js";
import { agentDefinitions } from "../../../src/graph/agent-definitions.js";
import { agentLoopGraph } from "../../../src/graph/agent-loop/index.js";
import { boundBeforeStep } from "../../../src/flow/runtime/bound-visit.js";
import type { BoundFailure } from "../../../src/flow/runtime/compensation/bound-failure.js";
import { checkVisit, countsAsStep } from "../../../src/flow/runtime/limits.js";
import { caught } from "../../../src/flow/runtime/visit-failure.js";
import { handledFailure } from "../../../src/flow/runtime/visit-handled.js";
import { recursiveBranchOf } from "../../../src/flow/runtime/soft-stop.js";
import { settledSaverOf } from "../../../src/budgets/execution-budgets.js";

vi.mock("../../../src/graph/agent-definitions.js", () => ({ agentDefinitions: vi.fn() }));
vi.mock("../../../src/graph/agent-loop/index.js", () => ({
  agentLoopGraph: vi.fn(() => ({ compiled: true })),
  noJudges: {},
}));
vi.mock("../../../src/budgets/execution-budgets.js", () => ({
  settledSaverOf: vi.fn(() => "saver"),
}));
vi.mock("../../../src/flow/runtime/loop-policies.js", () => ({
  answerReadingOf: vi.fn(() => "reading"),
  loopPoliciesOf: vi.fn(() => ({})),
}));
vi.mock("../../../src/flow/runtime/seam-approval.js", () => ({
  seamApprovalOf: vi.fn(() => ({})),
}));
vi.mock("../../../src/flow/runtime/soft-stop.js", () => ({
  lastLevelAnswerTools: vi.fn(() => ({ last: true })),
  recursiveBranchOf: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/step-frame.js", () => ({
  inTreeSlot: vi.fn((_slot: unknown, work: () => unknown) => work()),
}));
vi.mock("../../../src/flow/runtime/bound-visit.js", () => ({ boundBeforeStep: vi.fn() }));
vi.mock("../../../src/flow/runtime/limits.js", () => ({
  checkVisit: vi.fn(() => Promise.resolve(true)),
  countsAsStep: vi.fn(() => true),
}));
vi.mock("../../../src/flow/runtime/visit-failure.js", () => ({
  caught: vi.fn(() => ({})),
}));
vi.mock("../../../src/flow/runtime/visit-handled.js", () => ({
  failureOf: vi.fn((_s: unknown, thrown: unknown) => Promise.resolve(thrown)),
  handledFailure: vi.fn(() => Promise.resolve({})),
  stoppedAtDispatch: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("build-loops agentLoops", () => {
  it("builds loop without pause seam and omits lastLevel when not recursive", () => {
    vi.mocked(agentDefinitions).mockReturnValue(
      new Map([["alpha", { name: "alpha", answerTools: { tools: [] } }]]) as never,
    );
    vi.mocked(recursiveBranchOf).mockReturnValue(undefined);
    const budgets = { id: "b" } as never;

    const loops = agentLoops(
      { config: { name: "app" }, graph: { analysis: { recursion: {} } } } as never,
      { budgets },
    );

    expect(settledSaverOf).toHaveBeenCalledWith(undefined, budgets);
    expect(agentLoopGraph).toHaveBeenCalledOnce();
    const entry = loops.get("alpha");
    expect(entry).toEqual({ loop: { compiled: true }, files: "reading" });
    expect("lastLevel" in (entry ?? {})).toBe(false);
  });

  it("builds a lastLevel loop when the agent is a recursive branch", () => {
    vi.mocked(agentDefinitions).mockReturnValue(
      new Map([["alpha", { name: "alpha", answerTools: { tools: [] } }]]) as never,
    );
    vi.mocked(recursiveBranchOf).mockReturnValue({ name: "branch" } as never);
    const budgets = { id: "b" } as never;

    const loops = agentLoops(
      { config: { name: "app" }, graph: { analysis: { recursion: {} } } } as never,
      { budgets },
    );

    expect(agentLoopGraph).toHaveBeenCalledTimes(2);
    const entry = loops.get("alpha");
    expect(entry).toMatchObject({ loop: { compiled: true }, lastLevel: { compiled: true } });
  });
});

describe("visit-execute completedVisit and failedVisit", () => {
  const baseCtx = (throwIfClosed = vi.fn()) => ({
    node: { id: "n" },
    runner: vi.fn(),
    deps: { slots: {}, graph: {}, limits: {}, workflow: {}, compensation: {} },
    state: { runId: "r", scope: {}, path: [] },
    config: undefined,
    frame: { execution: { executionId: "r" }, step: { component: "c" } },
    asked: { state: { scope: {} } },
    reported: { children: [], usage: [] },
    clock: { now: () => new Date() },
    startedAt: new Date(),
    kept: { startedVersion: "v1" },
    undoables: { node: { id: "n" }, entries: [], frame: {}, startedAt: new Date() },
    succeededOf: vi.fn(),
    boundInFrame: vi.fn(),
    throwIfClosed,
  });

  it("calls throwIfClosed inside the tree slot before boundBeforeStep", async () => {
    const closing = new Error("closed");
    const throwIfClosed = vi.fn(() => {
      throw closing;
    });
    await expect(
      completedVisit(baseCtx(throwIfClosed) as never, { isDone: false }, vi.fn(), {
        current: undefined,
      }),
    ).rejects.toBe(closing);
    expect(boundBeforeStep).not.toHaveBeenCalled();
  });

  it("records stepBound and throws bound.failure without calling checkVisit", async () => {
    const failure = new Error("bound");
    const bound = { failure, isHeldBack: true };
    vi.mocked(boundBeforeStep).mockResolvedValueOnce(bound);
    const stepBound: { current: BoundFailure | undefined } = { current: undefined };

    await expect(
      completedVisit(baseCtx() as never, { isDone: false }, vi.fn(), stepBound),
    ).rejects.toBe(failure);
    expect(stepBound.current).toBe(bound);
    expect(checkVisit).not.toHaveBeenCalled();
  });

  it("counts failedVisit as a step only when bound is defined and not held back", async () => {
    vi.mocked(countsAsStep).mockReturnValue(true);
    await failedVisit(baseCtx() as never, new Error("x"), false, false, {
      failure: new Error("x"),
      isHeldBack: false,
    });
    expect(vi.mocked(caught).mock.calls[0]?.[3]).toMatchObject({ ranAsStep: true });
    expect(vi.mocked(handledFailure).mock.calls[0]?.[1]).toMatchObject({ isHeldBack: false });

    vi.mocked(caught).mockClear();
    await failedVisit(baseCtx() as never, new Error("y"), false, false, {
      failure: new Error("y"),
      isHeldBack: true,
    });
    expect(vi.mocked(caught).mock.calls[0]?.[3]).toMatchObject({ ranAsStep: false });
    expect(vi.mocked(handledFailure).mock.calls[1]?.[1]).toMatchObject({ isHeldBack: true });
  });
});
