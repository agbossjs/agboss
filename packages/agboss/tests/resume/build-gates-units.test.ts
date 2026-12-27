/**
 * Unit tests for `resume` gate and build helpers: `hashedProvidersOf`, `OwnBuild`,
 * `pausePointsOf`/`restingPointOfRoot`, `restingRunOf`, `decideResume`, `answeredRootGateOf`,
 * `isForOwnSnapshot`, and `stampStart`.
 */
import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import { hashedProvidersOf } from "../../src/app/build-deps.js";
import { OwnBuild } from "../../src/app/own-build.js";
import { pausePointsOf, restingPointOfRoot } from "../../src/app/resting-point.js";
import * as resumeGate from "../../src/app/resume-gate.js";
import { restingRunOf } from "../../src/app/resting-run.js";
import { decideResume } from "../../src/app/resume-gate.js";
import { answeredRootGateOf } from "../../src/app/root-build-gate.js";
import { treesReadBy } from "../../src/app/recent-ids.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { isForOwnSnapshot } from "../../src/resume/child-entries.js";
import type { ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import { stampStart } from "../../src/run/build-stamp.js";
import * as runBudgets from "../../src/run/run-budgets.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildStore } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";
import type { AssembledWorkflow } from "../../src/workflow.js";
import { asFixture } from "../helpers/as-fixture.js";

const EMPTY_SNAPSHOT: ResumeSnapshot = asFixture<ResumeSnapshot>({
  workflows: {},
});

describe("build-deps: hashedProvidersOf", () => {
  it("copies all five provider fields into the returned object", () => {
    const bundle = asFixture<AssembledWorkflow>({
      modelProviders: ["m"],
      replyInterpreters: ["r"],
      rerankers: ["k"],
      ownFileRedactor: "redactor",
      ownFileTranscriber: "transcriber",
    });
    expect(hashedProvidersOf(bundle)).toStrictEqual({
      modelProviders: ["m"],
      replyInterpreters: ["r"],
      rerankers: ["k"],
      ownFileRedactor: "redactor",
      ownFileTranscriber: "transcriber",
    });
  });
});

describe("OwnBuild defaults and #said initialization", () => {
  it("starts with empty unavailableProfiles and skips redundant beat right after register", async () => {
    const heartbeatBuild = vi.fn(() => Promise.resolve(1));
    const records = asFixture<BuildStore>({
      registerBuild: vi.fn(() =>
        Promise.resolve({ buildId: "b-1", snapshotHash: "h-1", buildSequence: 1, drift: [] }),
      ),
      heartbeatBuild,
      ensureSnapshot: vi.fn(() => Promise.resolve()),
    });
    const own = new OwnBuild({
      application: "app",
      instanceId: "i-1",
      buildId: "b-1",
      snapshot: EMPTY_SNAPSHOT,
      snapshotHash: "h-1",
      records,
      clock: new VirtualClock(new Date(10_000)),
      log: asFixture<FrameworkLog>({ warn: vi.fn() }),
    });
    expect(own.unavailableProfiles()).toStrictEqual([]);
    await own.register({});
    expect(heartbeatBuild).toHaveBeenCalledTimes(1);
    await own.beat(false);
    expect(heartbeatBuild).toHaveBeenCalledTimes(1);
  });
});

describe("resting-point: pausePointsOf and restingPointOfRoot", () => {
  it("returns empty array for undefined/empty and deduplicates by workflow + NUL + nodeId", () => {
    expect(pausePointsOf(undefined)).toStrictEqual([]);
    expect(pausePointsOf([])).toStrictEqual([]);
    expect(
      pausePointsOf([
        { workflow: "a", nodeId: "bc" },
        { workflow: "ab", nodeId: "c" },
        { workflow: "a", nodeId: "bc" },
      ]),
    ).toStrictEqual([
      { workflow: "a", node: "bc" },
      { workflow: "ab", node: "c" },
    ]);
  });

  it("records root runId in treesReadBy when reading its checkpoint", async () => {
    const spy = vi.spyOn(runBudgets, "readingGraphOf").mockReturnValue(
      asFixture<ReturnType<typeof runBudgets.readingGraphOf>>({
        getState: vi.fn(() => Promise.resolve({ values: { next: "step-b", path: ["step-a"] } })),
      }),
    );
    try {
      const deps = asFixture<AppDeps>({
        config: { name: "wf", version: "1.0.0" },
        graph: { nodes: new Map(), dtos: new Map() },
      });
      const point = await restingPointOfRoot(deps, {
        tenantId: "acme",
        runId: "run-42",
        workflow: "wf",
      });
      expect(point).toEqual({ workflow: "wf", node: "step-b" });
      expect(treesReadBy(deps).has("run-42")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("restingRunOf: unseal errors and pins fallback", () => {
  const pause = {
    tenantId: "acme",
    threadId: "t-1",
    rootExecutionId: "run-1",
    workflow: "wf",
    nodeId: "ask",
  };

  it("returns undefined when waitingRunOf hits CheckpointUnsealError and rethrows other errors", async () => {
    const findUnseal = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new CheckpointUnsealError({ reason: UnsealReason.KeyLost }));
    const res = await restingRunOf(
      asFixture<Parameters<typeof restingRunOf>[0]>({
        paused: { find: findUnseal },
        ownBuild: undefined,
        current: { workflowVersion: "1.0.0", configHash: "h" },
        policy: undefined,
        rootWorkflow: "wf",
      }),
      asFixture<Parameters<typeof restingRunOf>[1]>(pause),
    );
    expect(res).toBeUndefined();

    // mismatched runId from paused.find is ignored for both resting and waiting lookups
    const otherRun = {
      run: { runId: "other-run" },
      workflowVersion: "1.0.0",
      configHash: "other-hash",
    };
    const findOther = vi.fn().mockResolvedValueOnce(otherRun).mockResolvedValueOnce(otherRun);
    expect(
      await restingRunOf(
        asFixture<Parameters<typeof restingRunOf>[0]>({
          paused: { find: findOther },
          ownBuild: undefined,
          current: { workflowVersion: "1.0.0", configHash: "h" },
          policy: undefined,
          rootWorkflow: "wf",
        }),
        asFixture<Parameters<typeof restingRunOf>[1]>(pause),
      ),
    ).toBeUndefined();

    const findBoom = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("store down"));
    await expect(
      restingRunOf(
        asFixture<Parameters<typeof restingRunOf>[0]>({
          paused: { find: findBoom },
          ownBuild: undefined,
          current: { workflowVersion: "1.0.0", configHash: "h" },
          policy: undefined,
          rootWorkflow: "wf",
        }),
        asFixture<Parameters<typeof restingRunOf>[1]>(pause),
      ),
    ).rejects.toThrow("store down");
  });

  it("defaults movesHere to true when pins is absent or returns undefined, and skips gate when false", async () => {
    const stored = {
      run: { runId: "run-1" },
      workflowVersion: "1.0.0",
      configHash: "h1",
    };
    const makeParts = (pins?: { movesHere: () => Promise<boolean | undefined> }) => ({
      paused: { find: vi.fn(() => Promise.resolve(stored)) },
      ownBuild: undefined,
      current: { workflowVersion: "1.0.0", configHash: "h2" },
      policy: undefined,
      rootWorkflow: "wf",
      ...(pins === undefined ? {} : { pins }),
    });

    await expect(
      restingRunOf(
        asFixture<Parameters<typeof restingRunOf>[0]>(makeParts()),
        asFixture<Parameters<typeof restingRunOf>[1]>(pause),
      ),
    ).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);

    await expect(
      restingRunOf(
        asFixture<Parameters<typeof restingRunOf>[0]>(
          makeParts({ movesHere: () => Promise.resolve(undefined) }),
        ),
        asFixture<Parameters<typeof restingRunOf>[1]>(pause),
      ),
    ).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);

    expect(
      await restingRunOf(
        asFixture<Parameters<typeof restingRunOf>[0]>(
          makeParts({ movesHere: () => Promise.resolve(false) }),
        ),
        asFixture<Parameters<typeof restingRunOf>[1]>(pause),
      ),
    ).toBe(stored.run);
  });
});

describe("decideResume without lease", () => {
  it("stamps cleanly when options.lease is undefined", async () => {
    const stampExecution = vi.fn(() =>
      Promise.resolve({
        isStamped: true,
        latest: { buildId: "b-2", snapshotHash: "h-1", buildSequence: 2 },
      }),
    );
    const records = asFixture<BuildStore>({
      registerBuild: vi.fn(() =>
        Promise.resolve({ buildId: "b-2", snapshotHash: "h-1", buildSequence: 2, drift: [] }),
      ),
      heartbeatBuild: vi.fn(() => Promise.resolve(2)),
      ensureSnapshot: vi.fn(() => Promise.resolve()),
      executionBuild: vi.fn(() =>
        Promise.resolve({
          application: "app",
          latest: { buildId: "b-1", snapshotHash: "h-1", buildSequence: 1 },
        }),
      ),
      stampExecution,
    });
    const own = new OwnBuild({
      application: "app",
      instanceId: "i-1",
      buildId: "b-2",
      snapshot: EMPTY_SNAPSHOT,
      snapshotHash: "h-1",
      records,
      clock: new VirtualClock(new Date(1000)),
      log: asFixture<FrameworkLog>({ warn: vi.fn() }),
    });
    await own.register({});
    await decideResume(
      own,
      {
        tenantId: "acme",
        rootExecutionId: "run-1",
        threadId: "t-1",
        paused: { workflowVersion: "1", configHash: "h" },
        current: { workflowVersion: "1", configHash: "h" },
        policy: undefined,
        rootWorkflow: "wf",
        point: () => Promise.resolve(undefined),
      },
      {},
    );
    expect(stampExecution).toHaveBeenCalledTimes(1);
  });
});

describe("root-build-gate: answeredRootGateOf", () => {
  const makeGate = (record: Record<string, unknown> | undefined) => {
    const admitted: unknown[] = [];
    const deps = asFixture<AppDeps>({
      config: { name: "wf", version: "1.0.0" },
      turns: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve(record)) },
    });
    const gate = answeredRootGateOf(
      {
        deps,
        current: { workflowVersion: "1.0.0", configHash: "new-hash" },
        policy: undefined,
        ownBuild: undefined,
      },
      (req, checks) => {
        admitted.push(req);
        return checks();
      },
    );
    return { gate, admitted };
  };

  it("passes non-IncompatibleResume errors unchanged, attaches problems on IncompatibleResume, and checks rest points before first", async () => {
    const state = { runId: "run-1", threadId: "t-1", tenantId: "acme", startedVersion: "1.0.0" };
    const { gate, admitted } = makeGate({ configVersion: "1.0.0", configHash: "old-hash" });

    const err: unknown = await gate(state, undefined, [
      { workflow: "wf", nodeId: "a" },
      { workflow: "wf", nodeId: "b" },
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(Object.hasOwn(err as object, "problems")).toBe(false);
    expect(err).toMatchObject({
      isAnswerRecorded: true,
      paused: { workflowVersion: "1.0.0", configHash: "old-hash" },
    });
    expect(admitted).toEqual([
      { operation: ExecutionOperation.Resume, tenantId: "acme", threadId: "t-1" },
    ]);

    const noVersion = makeGate({});
    const err2: unknown = await noVersion.gate(state).catch((e: unknown) => e);
    expect(err2).toMatchObject({
      paused: { workflowVersion: "", configHash: "" },
    });

    const otherErr = new Error("boom");
    const badAdmit = answeredRootGateOf(
      {
        deps: asFixture<AppDeps>({
          config: { name: "wf", version: "1.0.0" },
          turns: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve({})) },
        }),
        current: { workflowVersion: "1.0.0", configHash: "new" },
        policy: () => {
          throw otherErr;
        },
      },
      (_req, checks) => checks(),
    );
    await expect(badAdmit(state)).rejects.toBe(otherErr);
  });

  it("attaches problems when IncompatibleResume carries them, passes lease and rest points to decideResume", async () => {
    const state = { runId: "run-1", threadId: "t-1", tenantId: "acme", startedVersion: "1.0.0" };
    const { gate } = makeGate({ configVersion: "1.0.0", configHash: "old-hash" });
    const problems = [{ kind: "node-removed", workflow: "wf", node: "a" }];
    const graphSpy = vi.spyOn(runBudgets, "readingGraphOf").mockReturnValue(
      asFixture<ReturnType<typeof runBudgets.readingGraphOf>>({
        getState: vi.fn(() => Promise.resolve({ values: { next: "from-checkpoint", path: [] } })),
      }),
    );
    const decideSpy = vi
      .spyOn(resumeGate, "decideResume")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new ExecutionError.IncompatibleResume({
          threadId: "t-1",
          executionId: "run-1",
          paused: { workflowVersion: "1.0.0", configHash: "old" },
          current: { workflowVersion: "1.0.0", configHash: "new" },
          problems: problems as never,
        }),
      );
    try {
      const lease = { leaseId: "l-1" } as never;
      const withProblems = await gate(state, lease, [
        { workflow: "wf", nodeId: "first" },
        { workflow: "wf", nodeId: "second" },
      ]).catch((e: unknown) => e);
      expect(withProblems).toBeUndefined();
      expect(decideSpy).toHaveBeenCalledTimes(2);
      const restCall = decideSpy.mock.calls[0];
      expect(restCall?.[2]).toStrictEqual({ stamps: false });
      expect(await restCall?.[1].point()).toStrictEqual({ workflow: "wf", node: "second" });
      const firstCall = decideSpy.mock.calls[1];
      expect(firstCall?.[2]).toStrictEqual({ lease });
      expect(await firstCall?.[1].point()).toStrictEqual({ workflow: "wf", node: "first" });

      // third call rejects with problems attached; without pauses, point resolves from checkpoint
      const probErr = await gate(state, undefined, []).catch((e: unknown) => e);
      expect(probErr).toBeInstanceOf(ExecutionError.IncompatibleResume);
      expect(probErr).toMatchObject({ isAnswerRecorded: true, problems });
      const noFirstCall = decideSpy.mock.calls[2];
      expect(noFirstCall?.[2]).toStrictEqual({});
      expect(await noFirstCall?.[1].point()).toEqual({ workflow: "wf", node: "from-checkpoint" });
    } finally {
      decideSpy.mockRestore();
      graphSpy.mockRestore();
    }
  });

  it("isForOwnSnapshot returns false when entryKey is undefined, and stampStart handles undefined build", async () => {
    expect(isForOwnSnapshot({})).toBe(false);
    await expect(stampStart(undefined, "acme", "run-1")).resolves.toBeUndefined();
    expect(seconds(1)).toBe(1000);
  });
});
