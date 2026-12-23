/** #1664: what the history's save of an ended run hands the recorder: the facts of the run, from its checkpoint and its instance. */
import { describe, expect, it, vi } from "vitest";
import { errorRecordOf } from "../../src/core/error-record.js";
import { reflectEnded } from "../../src/app/reflection-hook.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { asFixture } from "../helpers/as-fixture.js";
import { errorOf, visit } from "./run-facts.js";

vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ executionId: "run-1", workflow: { name: "desk-workflow" } }),
}));

const STARTED = "2026-12-23T10:00:00.000Z";
const NOW = new Date("2026-12-23T10:00:07.000Z");
const state = asFixture<never>({ tenantId: "acme", runId: "run-1", threadId: "thread-1" });

function depsOf(
  more: { recorded?: EndedRunFacts[]; owner?: string | undefined; hasRecorder?: boolean } = {},
) {
  const { recorded = [], owner = "ann", hasRecorder = true } = more;
  return asFixture<never>({
    config: { name: "desk-workflow" },
    turns: { threadOwner: () => Promise.resolve(owner === undefined ? undefined : { owner }) },
    expectations: {
      identity: () => ({ buildId: "build-9", snapshotHash: "snap", profile: "prod+economy" }),
    },
    reflection: hasRecorder
      ? { recordEnded: (facts: EndedRunFacts) => void recorded.push(facts) }
      : undefined,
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
    const recorded: EndedRunFacts[] = [];

    await reflectEnded(
      depsOf({ recorded }),
      state,
      values(),
      { status: ExecutionHistoryStatus.Finished },
      NOW,
    );

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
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
    expect(recorded[0]?.steps).toHaveLength(1);
    expect(recorded[0]?.error).toBeUndefined();
  });

  it("carries the error that ended a failed run", async () => {
    const recorded: EndedRunFacts[] = [];
    const failed = new Error("x");

    await reflectEnded(
      depsOf({ recorded }),
      state,
      values([visit("triage", 5, { error: errorOf("limit.visits") })]),
      { status: ExecutionHistoryStatus.Failed, error: failed },
      NOW,
    );

    expect(recorded[0]?.status).toBe(ExecutionHistoryStatus.Failed);
    expect(recorded[0]?.error).toEqual(errorRecordOf(failed));
  });

  it("records a run that rests at a pause as held, a run without a start time as one that lasted nothing", async () => {
    const recorded: EndedRunFacts[] = [];

    await reflectEnded(
      depsOf({ recorded }),
      state,
      asFixture<never>({ startedAt: "", path: [], usage: [], stepRecords: [] }),
      { status: ExecutionHistoryStatus.Paused },
      NOW,
    );

    expect(recorded[0]).toMatchObject({
      status: ExecutionHistoryStatus.Paused,
      durationMs: 0,
      startedAt: NOW,
    });
  });

  it("keeps a run of a thread with no owner, and of an instance with no identity", async () => {
    const recorded: EndedRunFacts[] = [];
    const deps = asFixture<never>({
      config: { name: "desk-workflow" },
      turns: { threadOwner: () => Promise.resolve(undefined) },
      reflection: { recordEnded: (facts: EndedRunFacts) => void recorded.push(facts) },
    });

    await reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect(recorded[0]).toMatchObject({ ownerId: undefined, buildId: "unknown", profile: "base" });
  });

  it("does nothing, and reads nothing, when the instance does not record", async () => {
    const threadOwner = vi.fn();
    const deps = asFixture<never>({ turns: { threadOwner }, reflection: undefined });

    await reflectEnded(deps, state, values(), { status: ExecutionHistoryStatus.Finished }, NOW);

    expect(threadOwner).not.toHaveBeenCalled();
  });
});
