/** #1664: what the history's save of an ended run hands the recorder: the facts of the run, from its checkpoint and its instance. */
import { describe, expect, it, vi } from "vitest";
import { errorRecordOf } from "../../src/core/error-record.js";
import { CostReport } from "../../src/finops/usage.js";
import { mergedRecordsOf } from "../../src/flow/runtime/carried-records.js";
import { reflectEnded, reflectNotCompared } from "../../src/app/reflection-hook.js";
import { inShadowRun, outcomeOf, type ShadowRun } from "../../src/experiments/shadow-run.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { LateFactsRead } from "../../src/reflection/recorder.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { asFixture } from "../helpers/as-fixture.js";
import { errorOf, SETTINGS, visit } from "./run-facts.js";

vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ executionId: "run-1", workflow: { name: "desk-workflow" } }),
}));

interface Recorded {
  readonly run: EndedRunFacts;
  readonly late: LateFactsRead | undefined;
}

/** A recorder that keeps what it is handed. */
const keepIn = (recorded: Recorded[]) => (run: EndedRunFacts, late?: LateFactsRead) =>
  void recorded.push({ run, late });

/** The facts as the recorder writes them: with the late ones read. */
const wholeOf = (recorded: readonly Recorded[]): Promise<EndedRunFacts[]> =>
  Promise.all(recorded.map(async ({ run, late }) => ({ ...run, ...(await late?.()) })));

const STARTED = "2026-12-23T10:00:00.000Z";
const NOW = new Date("2026-12-23T10:00:07.000Z");
const state = asFixture<never>({ tenantId: "acme", runId: "run-1", threadId: "thread-1" });

function depsOf(
  more: { recorded?: Recorded[]; owner?: string | null; hasRecorder?: boolean } = {},
) {
  const { recorded = [], owner = "ann", hasRecorder = true } = more;
  return asFixture<never>({
    config: { name: "desk-workflow" },
    turns: { threadOwner: () => Promise.resolve(owner === null ? undefined : { owner }) },
    expectations: {
      identity: () => ({ buildId: "build-9", snapshotHash: "snap", profile: "prod+economy" }),
    },
    reflection: hasRecorder ? { recordEnded: keepIn(recorded), settings: SETTINGS } : undefined,
  });
}

const values = (steps = [visit("triage", 2000)]) =>
  asFixture<never>({
    startedAt: STARTED,
    path: ["triage"],
    usage: [],
    stepRecords: steps,
    children: [],
  });

describe("what an ended run hands the reflection recorder (#1664)", () => {
  it("builds the facts from the checkpoint's steps, the thread's owner and the instance's identity", async () => {
    const recorded: Recorded[] = [];

    reflectEnded(
      depsOf({ recorded }),
      state,
      values(),
      { status: ExecutionHistoryStatus.Finished },
      NOW,
    );

    expect(await wholeOf(recorded)).toHaveLength(1);
    expect((await wholeOf(recorded))[0]).toMatchObject({
      tenantId: "acme",
      executionId: "run-1",
      threadId: "thread-1",
      ownerId: "ann",
      workflow: "desk-workflow",
      buildId: "build-9",
      profile: "prod+economy",
      isShadowDryRun: false,
      status: ExecutionHistoryStatus.Finished,
      startedAt: new Date(STARTED),
      endedAt: NOW,
      durationMs: 7000,
      path: ["triage"],
    });
    expect(recorded[0]?.run.steps).toHaveLength(1);
    expect(recorded[0]?.run.error).toBeUndefined();
  });

  it("carries the error that ended a failed run", () => {
    const recorded: Recorded[] = [];
    const failed = new Error("x");

    reflectEnded(
      depsOf({ recorded }),
      state,
      values([visit("triage", 5, { error: errorOf("limit.visits") })]),
      { status: ExecutionHistoryStatus.Failed, error: failed },
      NOW,
    );

    expect(recorded[0]?.run.status).toBe(ExecutionHistoryStatus.Failed);
    expect(recorded[0]?.run.error).toEqual(errorRecordOf(failed));
  });

  it("adds the visit that ended the run, and what it spent, which no checkpoint holds (#899)", () => {
    const recorded: Recorded[] = [];
    const last = visit("clerk", 5, { error: errorOf("limit.visits") });
    const usage = { caller: "node:clerk", model: "m", costUsd: 0.25 };
    const failedVisit = { ...mergedRecordsOf([]), steps: [last] };

    reflectEnded(
      depsOf({ recorded }),
      state,
      values(),
      {
        status: ExecutionHistoryStatus.Failed,
        error: new Error("x"),
        failedVisit,
        lostUsage: [asFixture<never>(usage)],
      },
      NOW,
    );

    expect(recorded[0]?.run.steps.map(({ step }) => step.nodeId)).toEqual(["triage", "clerk"]);
    expect(recorded[0]?.run.spend).toEqual(CostReport.fromUsage([asFixture<never>(usage)]));
  });

  it("records a run that rests at a pause as held, a run without a start time as one that began now", async () => {
    const recorded: Recorded[] = [];

    reflectEnded(
      depsOf({ recorded }),
      state,
      asFixture<never>({ startedAt: "", path: [], usage: [], stepRecords: [], children: [] }),
      { status: ExecutionHistoryStatus.Paused },
      NOW,
    );

    expect((await wholeOf(recorded))[0]).toMatchObject({
      status: ExecutionHistoryStatus.Paused,
      startedAt: NOW,
    });
    // how long it runs is known when it ends
    expect((await wholeOf(recorded))[0]?.durationMs).toBeUndefined();
  });

  it("keeps a run of a thread with no owner, and of an instance with no identity", async () => {
    const recorded: Recorded[] = [];
    const deps = asFixture<never>({
      config: { name: "desk-workflow" },
      turns: { threadOwner: () => Promise.resolve(undefined) },
      reflection: { recordEnded: keepIn(recorded), settings: SETTINGS },
    });

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect((await wholeOf(recorded))[0]).toMatchObject({
      ownerId: undefined,
      buildId: "unknown",
      profile: "base",
    });
  });

  it("says that the owner could not be read, never that there is none", async () => {
    const recorded: Recorded[] = [];
    const deps = asFixture<never>({
      ...asFixture<object>(depsOf({ recorded })),
      turns: { threadOwner: () => Promise.reject(new Error("down")) },
    });

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect((await wholeOf(recorded))[0]).toMatchObject({ isOwnerUnknown: true });
  });

  describe("of an experiment's shadow (#1665 r2 N1)", () => {
    const { Failed, Finished, Cancelled, Stopped } = ExecutionHistoryStatus;
    const ended = (status: ExecutionHistoryStatus, steps = [visit("triage", 5)]) => {
      const recorded: Recorded[] = [];
      const run: ShadowRun = { experimentId: "e-1", variantId: "v1" };
      inShadowRun(run, () => {
        reflectEnded(depsOf({ recorded }), state, values(steps), { status }, NOW);
      });
      return { recorded, outcome: outcomeOf(run) };
    };

    it("records what the variant did itself, its failure too", () => {
      for (const status of [Finished, Failed]) {
        const { recorded, outcome } = ended(status, [
          visit("triage", 5, { error: errorOf("tool.failed") }),
        ]);
        expect(recorded[0]?.run).toMatchObject({
          ...{ experimentId: "e-1", variantId: "v1", isShadowDryRun: true, status },
          durationMs: 7_000,
        });
        expect(outcome).toBeUndefined();
      }
    });

    it("leaves one that met its spend cap or was stopped to whoever counts them apart", () => {
      const capped = [visit("triage", 5, { error: errorOf("limit.budget") })];
      // a side path took the error and the run finished: it is no comparison all the same
      for (const status of [Failed, Finished])
        expect(ended(status, capped)).toEqual({ recorded: [], outcome: "spend_cap" });
      for (const status of [Cancelled, Stopped])
        expect(ended(status)).toEqual({ recorded: [], outcome: "stopped" });
    });

    it("is counted by the reason for the profile and the hour of its row", () => {
      const recorded: Recorded[] = [];
      const row = asFixture<QueuedRootExecution>({
        ...{ tenantId: "acme", executionId: "shadow-1", threadId: "t", workflow: "desk-workflow" },
        ...{ experimentId: "e-1", variantId: "v1", targetProfile: "economy" },
      });
      reflectNotCompared(depsOf({ recorded }), row, "stale", NOW);
      expect(recorded[0]?.run).toMatchObject({
        ...{ executionId: "shadow-1", experimentId: "e-1", variantId: "v1", profile: "economy" },
        ...{ isShadowDryRun: true, notCompared: "stale", endedAt: NOW },
      });
    });
  });

  it("does nothing, and reads nothing, when the instance does not record", () => {
    const threadOwner = vi.fn();
    const deps = asFixture<never>({ turns: { threadOwner }, reflection: undefined });

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect(threadOwner).not.toHaveBeenCalled();
  });

  const NO_PAUSES = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) };
  const pausing = (recorded: Recorded[], find: () => Promise<readonly object[]>, warn = vi.fn()) =>
    asFixture<never>({
      ...asFixture<object>(depsOf({ recorded })),
      log: { warn },
      pause: {
        answers: { findPauseAnswersByTenantIdAndRootExecutionId: find },
        pauses: NO_PAUSES,
      },
    });
  const expired = {
    pauseId: "pause-1",
    executionId: "run-1",
    step: { nodeId: "triage" },
    resolution: PauseResolution.Expired,
    askedAt: new Date("2026-12-23T10:00:01.000Z"),
    resolvedAt: new Date("2026-12-23T10:00:05.000Z"),
  };

  it("hands over the tree's pauses and leaves the time they waited out of the run's duration", async () => {
    const recorded: Recorded[] = [];
    const deps = pausing(recorded, () => Promise.resolve([expired]));

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect((await wholeOf(recorded))[0]).toMatchObject({
      durationMs: 3000,
      pauses: [{ nodeId: "triage", isAbandoned: true }],
    });
  });

  it("counts the run without its pauses and its time when they cannot be read, and says so without the error's text", async () => {
    const recorded: Recorded[] = [];
    const warn = vi.fn();
    const down = () => Promise.reject(new Error("postgres://user:secret@db"));

    reflectEnded(
      pausing(recorded, down, warn),
      state,
      values(),
      { status: ExecutionHistoryStatus.Finished },
      NOW,
    );

    const [run] = await wholeOf(recorded);
    expect(run?.durationMs).toBeUndefined();
    expect(run?.pauses).toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "reflection.failed",
      "the pauses of execution run-1 could not be read: its rollup counts none",
      { executionId: "run-1", tenantId: "acme" },
    );
  });

  it("does not read the pauses of a run that rests at one", async () => {
    const recorded: Recorded[] = [];
    const find = vi.fn();

    reflectEnded(
      pausing(recorded, find),
      state,
      values(),
      { status: ExecutionHistoryStatus.Paused },
      NOW,
    );
    await wholeOf(recorded);

    expect(find).not.toHaveBeenCalled();
  });
});
