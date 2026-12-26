import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAdmitted } from "../../src/app/answer-admission.js";
import { rootAdmissionOf } from "../../src/app/root-admission.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";

const mocks = vi.hoisted(() => ({
  decideResume: vi.fn(() => Promise.resolve()),
  restingPointOfRoot: vi.fn(() => Promise.resolve({ workflow: "w", nodeId: "rest" })),
  rootRecordOf: vi.fn(() => Promise.resolve({ threadId: "t-1", configVersion: "1.0.0" })),
}));

vi.mock("../../src/app/resume-gate.js", () => ({
  decideResume: mocks.decideResume,
}));
vi.mock("../../src/app/resting-point.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/resting-point.js")>()),
  restingPointOfRoot: mocks.restingPointOfRoot,
}));
vi.mock("../../src/app/ended-tree.js", () => ({
  rootRecordOf: mocks.rootRecordOf,
}));

const STATE = {
  runId: "root-1",
  threadId: "t-1",
  tenantId: "acme",
  startedVersion: "1.0.0",
};

const CURRENT = { workflowVersion: "2.0.0", configHash: "hash-2" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("rootAdmissionOf", () => {
  it("builds check and under with defaults for missing version/hash and restingPointOfRoot", async () => {
    const deps = { config: { name: "desk" } } as never;
    const ownBuild = { buildId: "b1" } as never;
    const admission = rootAdmissionOf({ deps, current: CURRENT, policy: undefined, ownBuild })({
      tenantId: "acme",
      runId: "root-1",
      threadId: "t-1",
    });

    await admission.check();
    expect(mocks.decideResume).toHaveBeenCalledTimes(1);
    const firstCall = mocks.decideResume.mock.calls[0] as unknown[];
    const checkBuild = firstCall[0];
    const checkReq = firstCall[1] as { paused: unknown; point: () => Promise<unknown> };
    const checkOpts = firstCall[2];
    expect(checkBuild).toBe(ownBuild);
    expect(checkReq.paused).toEqual({ workflowVersion: "", configHash: "" });
    expect(checkOpts).toEqual({ stamps: false });
    await expect(checkReq.point()).resolves.toEqual({ workflow: "w", nodeId: "rest" });
    expect(mocks.restingPointOfRoot).toHaveBeenCalledWith(deps, {
      tenantId: "acme",
      runId: "root-1",
      workflow: "desk",
    });

    const lease = { token: 7, assertHeld: vi.fn() };
    await admission.under(lease);
    expect(mocks.decideResume).toHaveBeenCalledTimes(2);
    expect((mocks.decideResume.mock.calls[1] as unknown[])[2]).toEqual({ lease });
  });

  it("uses provided configVersion, configHash, and point when given", async () => {
    const customPoint = vi.fn(() => Promise.resolve({ workflow: "w", node: "custom" }));
    const deps = { config: { name: "desk" } } as never;
    const admission = rootAdmissionOf({ deps, current: CURRENT, policy: undefined })(
      {
        tenantId: "acme",
        runId: "root-1",
        threadId: "t-1",
        configVersion: "1.5.0",
        configHash: "hash-1",
      },
      customPoint,
    );

    await admission.check();
    const req = (mocks.decideResume.mock.calls[0] as unknown[])[1] as {
      paused: unknown;
      point: () => Promise<unknown>;
    };
    expect(req.paused).toEqual({ workflowVersion: "1.5.0", configHash: "hash-1" });
    await expect(req.point()).resolves.toEqual({ workflow: "w", node: "custom" });
    expect(customPoint).toHaveBeenCalledOnce();
    expect(mocks.restingPointOfRoot).not.toHaveBeenCalled();
  });
});

describe("isAdmitted (answer-admission)", () => {
  it("passes no point when pauses are absent, and resolves each pause point when present", async () => {
    const calls: {
      check: ReturnType<typeof vi.fn>;
      under: ReturnType<typeof vi.fn>;
      point?: () => Promise<unknown>;
    }[] = [];
    const admissionOf = vi.fn((_root: unknown, point?: () => Promise<unknown>) => {
      const check = vi.fn(() => Promise.resolve());
      const under = vi.fn(() => Promise.resolve());
      calls.push({ check, under, point });
      return { check, under };
    });
    const deps = { log: { warn: vi.fn() } } as never;
    const lease = {
      release: vi.fn(() => Promise.resolve()),
      token: 1,
      assertHeld: vi.fn(),
    } as never;

    expect(await isAdmitted({ deps, admissionOf }, STATE, lease)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.point).toBeUndefined();
    expect(calls[0]?.under).toHaveBeenCalledWith(lease);

    calls.length = 0;
    const pauses = [
      { workflow: "w", nodeId: "p-1" },
      { workflow: "w", nodeId: "p-2" },
    ];
    expect(await isAdmitted({ deps, admissionOf }, STATE, lease, pauses)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.check).toHaveBeenCalledOnce();
    expect(await calls[0]?.point?.()).toEqual({ workflow: "w", node: "p-2" });
    expect(calls[1]?.under).toHaveBeenCalledWith(lease);
    expect(await calls[1]?.point?.()).toEqual({ workflow: "w", node: "p-1" });
  });

  it("warns and returns false on IncompatibleResume", async () => {
    const warn = vi.fn();
    const incompatible = new ExecutionError.IncompatibleResume({
      threadId: "t-1",
      executionId: "root-1",
      problems: ["mismatch"],
      paused: { workflowVersion: "1", configHash: "a" },
      current: { workflowVersion: "2", configHash: "b" },
    });
    const admissionOf = () => ({
      check: () => Promise.resolve(),
      under: () => Promise.reject(incompatible),
    });
    const lease = {
      release: vi.fn(() => Promise.resolve()),
      token: 1,
      assertHeld: vi.fn(),
    } as never;

    expect(await isAdmitted({ deps: { log: { warn } } as never, admissionOf }, STATE, lease)).toBe(
      false,
    );
    expect(warn).toHaveBeenCalledOnce();
  });
});
