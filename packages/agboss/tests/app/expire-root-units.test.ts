/**
 * #941, #1465 (decision 140): the expiry look's move of one resting root (`expire-root.ts`). A root this build may not
 * continue is left as it is — neither expired nor held: the build look (`buildLookOf`) is the one writer of
 * `HoldReason.NoCompatibleBuild`, so a hold has one author and the expiry look never races it.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { expireRootOf } from "../../src/app/expire-root.js";
import type { GateRequest } from "../../src/app/resume-gate.js";
import type { TreeMoves } from "../../src/app/tree-moves.js";
import type { Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  decideResume: vi.fn<(own: unknown, request: GateRequest) => Promise<void>>(),
  restingPointOfRoot: vi.fn(),
  withTreeOrigin: vi.fn(),
}));

vi.mock("../../src/app/resume-gate.js", () => ({ decideResume: mocks.decideResume }));
vi.mock("../../src/app/resting-point.js", () => ({ restingPointOfRoot: mocks.restingPointOfRoot }));
vi.mock("../../src/app/tree-origin.js", () => ({ withTreeOrigin: mocks.withTreeOrigin }));

const recordOf = (overrides: Partial<Turn> = {}): Turn =>
  asFixture<Turn>({
    id: "tern-1",
    runId: "root-1",
    threadId: "thread-1",
    tenantId: "acme",
    configVersion: "1.0.0",
    configHash: "hash-1",
    ...overrides,
  });

function partsOf(owner?: string) {
  const moves = { expired: vi.fn(() => Promise.resolve()) };
  const threadOwner = vi.fn(() => Promise.resolve(owner === undefined ? undefined : { owner }));
  const deps = asFixture<AppDeps>({
    config: { name: "desk-workflow", version: "2.0.0" },
    turns: { threadOwner },
  });
  const own = { application: "desk" };
  const parts = {
    deps,
    moves: asFixture<TreeMoves>(moves),
    current: { workflowVersion: "2.0.0", configHash: "hash-2" },
    policy: undefined,
    cancel: asFixture<Parameters<typeof expireRootOf>[0]["cancel"]>({}),
    ownBuild: asFixture<NonNullable<Parameters<typeof expireRootOf>[0]["ownBuild"]>>(own),
  };
  return { moves, threadOwner, parts, own };
}

const signal = new AbortController().signal;
const incompatible = (): ExecutionError.IncompatibleResume =>
  new ExecutionError.IncompatibleResume({
    threadId: "thread-1",
    executionId: "root-1",
    paused: { workflowVersion: "1.0.0", configHash: "hash-1" },
    current: { workflowVersion: "2.0.0", configHash: "hash-2" },
    problems: ["[resume.incompatible-scope] a node"],
  });

describe("#1465 decision 140: expireRoot never holds and never expires what this build may not continue", () => {
  it("an incompatible root is left and said to be (#786): no expiry, no hold, no look at its tree or its owner", async () => {
    const { moves, threadOwner, parts } = partsOf("alice");
    const refused = incompatible();
    mocks.decideResume.mockReset().mockRejectedValue(refused);
    mocks.withTreeOrigin.mockReset();
    const onTaken = vi.fn();

    await expect(expireRootOf(parts)(recordOf(), signal, onTaken)).rejects.toBe(refused);

    expect(moves.expired).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
    expect(mocks.withTreeOrigin).not.toHaveBeenCalled();
    expect(threadOwner).not.toHaveBeenCalled();
  });

  it("any other failure of the decision is the look's to see: rethrown, nothing expired", async () => {
    const { moves, parts } = partsOf();
    const failure = new Error("the store is down");
    mocks.decideResume.mockReset().mockRejectedValue(failure);

    await expect(expireRootOf(parts)(recordOf(), signal)).rejects.toBe(failure);

    expect(moves.expired).not.toHaveBeenCalled();
  });

  it("a record of no run (before #238) asks nothing and moves nothing", async () => {
    const { moves, parts } = partsOf();
    mocks.decideResume.mockReset();

    await expireRootOf(parts)(recordOf({ runId: null }), signal);

    expect(mocks.decideResume).not.toHaveBeenCalled();
    expect(moves.expired).not.toHaveBeenCalled();
  });

  it("asks the decision about the root as its record names it, on the version it started on", async () => {
    const { parts, own } = partsOf();
    mocks.decideResume.mockReset().mockResolvedValue(undefined);
    mocks.withTreeOrigin.mockReset().mockImplementation((_deps, state) => Promise.resolve(state));
    mocks.restingPointOfRoot.mockReset().mockResolvedValue({ node: "n" });

    await expireRootOf(parts)(recordOf(), signal);
    await expireRootOf(parts)(recordOf({ configVersion: null, configHash: null }), signal);

    const [first, second] = mocks.decideResume.mock.calls;
    expect(first?.[0]).toBe(own);
    expect(first?.[1]).toMatchObject({
      tenantId: "acme",
      rootExecutionId: "root-1",
      threadId: "thread-1",
      paused: { workflowVersion: "1.0.0", configHash: "hash-1" },
      current: parts.current,
      policy: undefined,
      rootWorkflow: "desk-workflow",
    });
    // a record of before #78 names no version and no hash: the decision reads it as none, not as this build's
    expect(second?.[1]).toMatchObject({ paused: { workflowVersion: "", configHash: "" } });
    await expect(first?.[1].point()).resolves.toEqual({ node: "n" });
    expect(mocks.restingPointOfRoot).toHaveBeenCalledWith(parts.deps, {
      tenantId: "acme",
      runId: "root-1",
      workflow: "desk-workflow",
    });
  });

  it("a compatible root is expired with the owner of its thread, the signal and the taken callback", async () => {
    const { moves, threadOwner, parts } = partsOf("alice");
    mocks.decideResume.mockReset().mockResolvedValue(undefined);
    mocks.withTreeOrigin
      .mockReset()
      .mockImplementation((_deps, state: object) => Promise.resolve({ ...state, origin: "mesh" }));
    const onTaken = vi.fn();

    await expireRootOf(parts)(recordOf({ configVersion: null }), signal, onTaken);

    const facts = {
      runId: "root-1",
      threadId: "thread-1",
      tenantId: "acme",
      turnId: "tern-1",
      startedVersion: "2.0.0",
    };
    expect(mocks.withTreeOrigin).toHaveBeenCalledWith(parts.deps, facts);
    expect(threadOwner).toHaveBeenCalledWith("desk-workflow", "acme", "thread-1");
    expect(moves.expired).toHaveBeenCalledWith(
      { ...facts, origin: "mesh" },
      { signal, ownerId: "alice" },
      { onTaken, admit: expect.any(Function) },
    );
  });

  it("a thread with no owner is expired with none", async () => {
    const { moves, parts } = partsOf();
    mocks.decideResume.mockReset().mockResolvedValue(undefined);
    mocks.withTreeOrigin.mockReset().mockImplementation((_deps, state) => Promise.resolve(state));

    await expireRootOf(parts)(recordOf(), signal);

    expect(moves.expired).toHaveBeenCalledWith(
      expect.anything(),
      { signal, ownerId: undefined },
      { onTaken: undefined, admit: expect.any(Function) },
    );
  });
});
