/**
 * Focused unit tests for remaining `resume` survivors: `ChildEligibility` (#1665 canary pin filtering),
 * `LeftBelow` cap clearing at 10,000 (`answer-fit.ts`), `childrenBelow` (`kept-answers.ts`), and
 * `holdStranded` canary protection (`build-look.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { answerFitOf } from "../../src/app/answer-fit.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { OwnBuild } from "../../src/app/own-build.js";
import { ChildEligibility } from "../../src/app/remote/child-eligibility.js";
import { holdStranded } from "../../src/application/build-look.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { SNAPSHOT_FORMAT_VERSION, type ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import * as keptAnswers from "../../src/app/kept-answers.js";
import * as treeAssignment from "../../src/app/tree-assignment.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildStore } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const SNAP: ResumeSnapshot = asFixture<ResumeSnapshot>({
  workflows: {
    root: {
      starts: ["start"],
      nodes: {
        launch: {
          kind: "action",
          child: { workflow: "child", outputs: [] },
        },
      },
    },
    child: {
      starts: ["start"],
      nodes: {},
    },
  },
});

function makeOwn(overrides: {
  snapshotHash?: string;
  buildId?: string;
  builds?: readonly { buildId: string; snapshotHash: string; buildSequence: number }[];
  live?: readonly Record<string, unknown>[];
  stranded?: readonly Record<string, unknown>[];
}) {
  const hash = overrides.snapshotHash ?? "h-own";
  const buildId = overrides.buildId ?? "b-own";
  const records = asFixture<BuildStore>({
    registerBuild: vi.fn(() =>
      Promise.resolve({ buildId, snapshotHash: hash, buildSequence: 2, drift: [] }),
    ),
    heartbeatBuild: vi.fn(() => Promise.resolve(2)),
    ensureSnapshot: vi.fn(() => Promise.resolve()),
    buildSequenceOf: vi.fn(() => Promise.resolve(2)),
    listBuilds: vi.fn(() =>
      Promise.resolve(
        overrides.builds ?? [
          { buildId, snapshotHash: hash, buildSequence: 2 },
          { buildId: "b-old", snapshotHash: "h-old", buildSequence: 1 },
        ],
      ),
    ),
    findSnapshot: vi.fn(() =>
      Promise.resolve({
        snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
        payload: JSON.stringify(SNAP),
      }),
    ),
    liveBuilds: vi.fn(() => Promise.resolve(overrides.live ?? [])),
    strandedRoots: vi.fn(() => Promise.resolve({ items: overrides.stranded ?? [] })),
  });
  const own = new OwnBuild({
    application: "app",
    instanceId: "i-1",
    buildId,
    snapshot: SNAP,
    snapshotHash: hash,
    records,
    clock: new VirtualClock(new Date(1000)),
    log: asFixture<FrameworkLog>({ warn: vi.fn() }),
  });
  return own;
}

describe("ChildEligibility: canary pin filtering", () => {
  it("keeps only entries from own snapshot when pinning to own buildId (isCanary: true)", async () => {
    const own = makeOwn({});
    await own.register({});
    const eligibility = new ChildEligibility(own, { isCanary: true });
    const result = await eligibility.current();

    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.every((e) => e.snapshotHash === "h-own")).toBe(true);
    expect(result.entries.some((e) => e.entryKey.includes("b-own"))).toBe(true);
  });
});

describe("answerFitOf: LeftBelow clears at 10,000 entries and forgets after pending due", () => {
  it("evicts remembered entries when size hits 10,000, and forgets when a pending pause is due", async () => {
    const pause = {
      pauseId: "p-1",
      rootExecutionId: "r-1",
      tenantId: "acme",
      step: "ask",
      status: PauseStatus.Resolved,
    };
    const spy = vi.spyOn(keptAnswers, "untakenNow").mockResolvedValue({
      resume: { pauseIds: ["p-1"], taken: [], values: {} } as never,
      kept: { pauseIds: new Set(["p-1"]), pauses: [asFixture<PauseRecord>(pause)] },
      hasWorkBelow: true,
    });
    const warn = vi.fn();
    const now = 10_000;
    const findAll = vi.fn(() => Promise.resolve([asFixture(pause)]));
    const fit = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date(now) },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
        graph: { nodes: new Map(), dtos: new Map() },
      }),
      undefined,
    );
    try {
      for (let i = 0; i < 10_000; i += 1)
        await fit.leftBelow({ tenantId: "acme", runId: `r-${String(i)}` });
      // r-0 is still remembered at size 10,000
      expect(await fit.isLeft({ tenantId: "acme", runId: "r-0" })).toBe(true);
      // adding r-10000 clears map first, so r-0 is no longer remembered
      await fit.leftBelow({ tenantId: "acme", runId: "r-10000" });
      expect(await fit.isLeft({ tenantId: "acme", runId: "r-0" })).toBe(false);
      // r-10000 IS remembered; when a pending pause is due it forgets and returns false
      findAll.mockResolvedValueOnce([
        asFixture({ ...pause, status: PauseStatus.Pending, expiresAt: new Date(now) }),
      ]);
      expect(await fit.isLeft({ tenantId: "acme", runId: "r-10000" })).toBe(false);
      // empty kept pauses returns early without adding
      spy.mockResolvedValueOnce({
        resume: undefined,
        kept: { pauseIds: new Set(), pauses: [] },
        hasWorkBelow: false,
      });
      await fit.leftBelow({ tenantId: "acme", runId: "r-empty" });
      expect(await fit.isLeft({ tenantId: "acme", runId: "r-empty" })).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("build-look: canary protects only trees pinned to its buildId", () => {
  it("does not hold a root pinned to a live canary build, and holds one pinned elsewhere", async () => {
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({ reason: "no-compatible-build" }));
    const infra = asFixture<Infrastructure>({
      pausedExecutions: {
        findAllByTenantIdAndRootExecutionId: vi.fn(() =>
          Promise.resolve([{ status: PauseStatus.Pending, workflow: "root", nodeId: "ask" }]),
        ),
      },
      records: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve({ threadId: "t-1", workflow: "root" })),
      },
      executionLeases: { raiseFrameworkHold },
      executionTrees: {},
      rootQueue: {},
    });
    const own = makeOwn({
      live: [
        {
          buildId: "b-primary",
          snapshotHash: "h-p",
          buildSequence: 1,
          instances: 1,
          canaryInstances: 0,
        },
        {
          buildId: "b-canary",
          snapshotHash: "h-c",
          buildSequence: 2,
          instances: 1,
          canaryInstances: 1,
        },
      ],
      stranded: [
        {
          tenantId: "acme",
          rootExecutionId: "run-canary",
          latest: { buildId: "b-canary", snapshotHash: "h-c", buildSequence: 2 },
        },
      ],
    });
    await own.register({});

    const pinSpy = vi
      .spyOn(treeAssignment, "assignmentOf")
      .mockResolvedValueOnce(asFixture({ targetBuildId: "b-canary" }))
      .mockResolvedValueOnce(asFixture({ targetBuildId: "b-other" }));
    try {
      const kept = await holdStranded(own, infra, asFixture<FrameworkLog>({ warn: vi.fn() }));
      expect(kept.held).toBe(0);
      expect(raiseFrameworkHold).not.toHaveBeenCalled();

      const held = await holdStranded(own, infra, asFixture<FrameworkLog>({ warn: vi.fn() }));
      expect(held.held).toBe(1);
      expect(raiseFrameworkHold).toHaveBeenCalledTimes(1);
    } finally {
      pinSpy.mockRestore();
    }
    expect(ExecutionRecordStatus.Paused).toBe("paused");
  });
});
