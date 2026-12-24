/** #1664: what the history's save of an ended run hands the recorder: the facts of the run, from its checkpoint and its instance. */
import { describe, expect, it, vi } from "vitest";
import { errorRecordOf } from "../../src/core/error-record.js";
import { reflectEnded } from "../../src/app/reflection-hook.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { LateFactsRead } from "../../src/reflection/recorder.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { asFixture } from "../helpers/as-fixture.js";
import { errorOf, visit } from "./run-facts.js";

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
    reflection: hasRecorder ? { recordEnded: keepIn(recorded) } : undefined,
  });
}

const values = (steps = [visit("triage", 2000)]) =>
  asFixture<never>({
    startedAt: STARTED,
    path: ["triage"],
    usage: [],
    stepRecords: steps,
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

  it("records a run that rests at a pause as held, a run without a start time as one that lasted nothing", async () => {
    const recorded: Recorded[] = [];

    reflectEnded(
      depsOf({ recorded }),
      state,
      asFixture<never>({ startedAt: "", path: [], usage: [], stepRecords: [] }),
      { status: ExecutionHistoryStatus.Paused },
      NOW,
    );

    expect((await wholeOf(recorded))[0]).toMatchObject({
      status: ExecutionHistoryStatus.Paused,
      durationMs: 0,
      startedAt: NOW,
    });
  });

  it("keeps a run of a thread with no owner, and of an instance with no identity", async () => {
    const recorded: Recorded[] = [];
    const deps = asFixture<never>({
      config: { name: "desk-workflow" },
      turns: { threadOwner: () => Promise.resolve(undefined) },
      reflection: { recordEnded: keepIn(recorded) },
    });

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect((await wholeOf(recorded))[0]).toMatchObject({
      ownerId: undefined,
      buildId: "unknown",
      profile: "base",
    });
  });

  it("leaves the time somebody was asked out, and nobody knows the time when the pauses cannot be read", async () => {
    const recorded: Recorded[] = [];
    const asked = {
      askedAt: new Date("2026-12-23T10:00:01.000Z"),
      resolvedAt: new Date("2026-12-23T10:00:06.000Z"),
    };
    const finished = { status: ExecutionHistoryStatus.Finished };
    const withAnswers = (find: () => Promise<unknown>) =>
      asFixture<never>({
        ...asFixture<object>(depsOf({ recorded })),
        pause: { answers: { findPauseAnswersByTenantIdAndRootExecutionId: find } },
      });

    reflectEnded(
      withAnswers(() => Promise.resolve([asked])),
      state,
      values(),
      finished,
      NOW,
    );
    reflectEnded(
      withAnswers(() => Promise.reject(new Error("down"))),
      state,
      values(),
      finished,
      NOW,
    );

    expect((await wholeOf(recorded)).map((run) => run.durationMs)).toEqual([2000, undefined]);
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

  it("does nothing, and reads nothing, when the instance does not record", () => {
    const threadOwner = vi.fn();
    const deps = asFixture<never>({ turns: { threadOwner }, reflection: undefined });

    reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect(threadOwner).not.toHaveBeenCalled();
  });
});
