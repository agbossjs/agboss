/** #1664: the facts of a kept run, read from its history record (what a feedback names), and the feedback's way to the recorder. */
import { describe, expect, it, vi } from "vitest";
import { recordFeedbackIn } from "../../src/application/execution-feedback.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import type { FeedbackFacts } from "../../src/reflection/feedback-delta.js";
import type { LateFactsRead } from "../../src/reflection/recorder.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { factsOfRecord } from "../../src/reflection/record-facts.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { latencyOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import { asFixture } from "../helpers/as-fixture.js";
import { runRollupOf } from "../../src/reflection/run-delta.js";
import { errorOf, SETTINGS, visit } from "./run-facts.js";

const HERE = { buildId: "build-now", profile: "live" };

describe("the facts of a kept run (#1664)", () => {
  it("reads the run's identity, steps, path and times from its record, and the build and profile from its summary", () => {
    const record = recordOf("run-1", {
      steps: [visit("triage", 10)],
      path: ["triage"],
      treeSummary: {
        totalUsd: 0.5,
        outputTokens: 1,
        totalTokens: 2,
        activeDurationMs: 3200,
        wallDurationMs: 9000,
        pauseWaitMs: 5800,
        buildId: "build-9",
        profile: "prod",
      },
    });

    expect(factsOfRecord(record, HERE)).toMatchObject({
      tenantId: "acme",
      executionId: "run-1",
      threadId: "thread-1",
      workflow: "desk-workflow",
      buildId: "build-9",
      profile: "prod",
      isShadowDryRun: false,
      status: ExecutionHistoryStatus.Finished,
      startedAt: new Date("2026-01-05T09:00:00.000Z"),
      endedAt: new Date("2026-01-05T09:00:05.000Z"),
      durationMs: 3200,
      path: ["triage"],
    });
  });

  it("reads the pauses of its whole tree, a child's at the node that launched it", () => {
    const pause = (executionId: string, nodeId: string, resolution: PauseResolution) => ({
      executionId,
      step: { nodeId },
      resolution,
      decision: undefined,
    });
    const record = recordOf("run-1", {
      pauses: asFixture<[]>([
        pause("run-1", "clerk", PauseResolution.Replied),
        pause("child-1", "critic", PauseResolution.Expired),
      ]),
      children: asFixture<[]>([
        { executionId: "child-1", launchedBy: { nodeId: "review-workflow" }, children: [] },
      ]),
    });

    expect(factsOfRecord(record, HERE).pauses).toEqual([
      { nodeId: "clerk", isOpened: true, isAbandoned: false, isCorrected: false },
      { nodeId: "review-workflow", isOpened: true, isAbandoned: true, isCorrected: false },
    ]);
  });

  it("adds the visit that ended the run, which is in none of its steps, with the run's own error and no time (#1664 r4)", () => {
    const failed = {
      steps: [visit("triage", 10)],
      status: ExecutionHistoryStatus.Failed,
      error: errorOf("limit.visits"),
      failedStep: { nodeId: "clerk", visitNumber: 3 },
    };

    const facts = factsOfRecord(recordOf("run-1", failed), HERE);
    const made = runRollupOf(facts, SETTINGS);

    expect(facts.steps).toHaveLength(2);
    if ("refused" in made) throw new Error(made.refused);
    expect(made.delta.metrics).toMatchObject({
      cycleSaturatedRuns: 1,
      errorCodeCounts: { "limit.visits": 1 },
    });
    expect(made.delta.metrics.nodes.clerk).toMatchObject({
      visits: 1,
      errors: 1,
      maxVisitsHits: 1,
      latencyBuckets: latencyOf(),
    });
    expect(made.anomaly).toMatchObject({ primaryNode: "clerk" });
    // a record kept before it: nothing is made up
    expect(
      factsOfRecord(recordOf("run-1", { ...failed, failedStep: undefined }), HERE).steps,
    ).toHaveLength(1);
  });

  it("counts the visit that ended the run once when the record's steps hold it (#899)", () => {
    const kept = visit("clerk", 10, { error: errorOf("limit.visits") });
    const { nodeId, visitNumber } = kept.step;
    const record = recordOf("run-1", {
      steps: [visit("triage", 10), kept],
      status: ExecutionHistoryStatus.Failed,
      error: errorOf("limit.visits"),
      failedStep: { nodeId, visitNumber },
    });

    expect(factsOfRecord(record, HERE).steps).toEqual(record.steps);

    const later = { ...record, failedStep: { nodeId, visitNumber: visitNumber + 1 } };
    expect(factsOfRecord(later, HERE).steps).toHaveLength(3);
  });

  it("falls back to its wall time and to an unknown build when an ended record has no summary", () => {
    const facts = factsOfRecord(recordOf("run-1"), HERE);

    expect(facts).toMatchObject({
      durationMs: 5000,
      buildId: "unknown",
      profile: "base",
    });
  });

  it("carries a failure and a run that rests (no end: it began now)", () => {
    const failed = factsOfRecord(
      recordOf("run-1", { status: ExecutionHistoryStatus.Failed, error: errorOf("model.timeout") }),
      HERE,
    );
    const resting = factsOfRecord(
      recordOf("run-2", { status: ExecutionHistoryStatus.Paused }),
      HERE,
    );

    expect(failed.error?.code).toBe("model.timeout");
    // what it runs on is this instance, how long it ran nobody knows yet
    expect(resting).toMatchObject({ ...HERE, durationMs: undefined });
    expect(resting.endedAt).toEqual(resting.startedAt);
  });
});

describe("app.recordFeedback and the reflection recorder (#1664)", () => {
  const warn = vi.fn();
  const AT = new Date("2026-12-24T08:30:00.000Z");

  function sources(more: { found?: boolean; appended?: boolean; recorder?: object | undefined }) {
    const { found = true, appended = true, recorder } = more;
    const history = {
      findByTenantIdAndExecutionId: () => Promise.resolve(found ? recordOf("run-1") : undefined),
      appendFeedback: () => Promise.resolve(appended),
    };
    const workflow = asFixture<never>({
      deps: {
        config: { name: "desk-workflow" },
        pii: undefined,
        steering: { seal: undefined },
        executionHistory: { clock: { now: () => AT } },
        turns: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
        reflection: recorder,
        log: { warn },
      },
    });
    return { history: asFixture<never>(history), workflows: [workflow] };
  }

  it("tells the recorder the run and the feedback once it is appended", async () => {
    const recordFeedback = vi.fn(
      (_run: EndedRunFacts, _feedback: FeedbackFacts, _late?: LateFactsRead) => undefined,
    );

    const done = await recordFeedbackIn(
      sources({ recorder: { recordFeedback, settings: SETTINGS } }),
      {
        executionId: "run-1",
        score: -1,
        kind: "thumbs",
      },
    );

    expect(done).toBe(true);
    expect(recordFeedback).toHaveBeenCalledTimes(1);
    const [run, feedback, late] = recordFeedback.mock.calls[0] ?? [];
    expect(run).toMatchObject({ executionId: "run-1" });
    expect(await late?.()).toEqual({ ownerId: "ann" });
    expect(feedback).toEqual({ recordedAt: AT, score: -1 });
  });

  it("tells it nothing when no execution was found or the append found none", async () => {
    const recordFeedback = vi.fn((_run: EndedRunFacts, _feedback: FeedbackFacts) =>
      Promise.resolve(),
    );
    const request = { executionId: "run-1", score: 1, kind: "thumbs" };

    expect(
      await recordFeedbackIn(
        sources({ found: false, recorder: { recordFeedback, settings: SETTINGS } }),
        request,
      ),
    ).toBe(false);
    expect(
      await recordFeedbackIn(
        sources({ appended: false, recorder: { recordFeedback, settings: SETTINGS } }),
        request,
      ),
    ).toBe(false);
    expect(recordFeedback).not.toHaveBeenCalled();
  });

  it("answers a kept feedback though the rollup cannot be made: a caller told of a failure would send it twice", async () => {
    const recordFeedback = vi.fn(() => {
      throw new Error("secret");
    });

    const request = { executionId: "run-1", score: 1, kind: "thumbs" };
    expect(
      await recordFeedbackIn(
        sources({ recorder: { recordFeedback, settings: SETTINGS } }),
        request,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "reflection.failed",
      expect.not.stringContaining("secret"),
      expect.objectContaining({ executionId: "run-1" }),
    );
  });

  it("is unchanged for an instance that records nothing", async () => {
    expect(
      await recordFeedbackIn(sources({}), { executionId: "run-1", score: 1, kind: "thumbs" }),
    ).toBe(true);
  });
});
