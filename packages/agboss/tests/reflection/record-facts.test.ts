/** #1664: the facts of a kept run, read from its history record (what a feedback names), and the feedback's way to the recorder. */
import { describe, expect, it, vi } from "vitest";
import { recordFeedbackIn } from "../../src/application/execution-feedback.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { FeedbackFacts } from "../../src/reflection/feedback-delta.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { factsOfRecord } from "../../src/reflection/record-facts.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { asFixture } from "../helpers/as-fixture.js";
import { errorOf, visit } from "./run-facts.js";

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

    expect(factsOfRecord(record, "ann")).toMatchObject({
      tenantId: "acme",
      executionId: "run-1",
      threadId: "thread-1",
      ownerId: "ann",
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

  it("falls back to its wall time and to an unknown build when the record has no summary", () => {
    const facts = factsOfRecord(recordOf("run-1"), undefined);

    expect(facts).toMatchObject({
      durationMs: 5000,
      buildId: "unknown",
      profile: "base",
      ownerId: undefined,
    });
  });

  it("carries a failure and a run that rests (no end: it began now)", () => {
    const failed = factsOfRecord(
      recordOf("run-1", { status: ExecutionHistoryStatus.Failed, error: errorOf("model.timeout") }),
      undefined,
    );
    const resting = factsOfRecord(
      recordOf("run-2", { status: ExecutionHistoryStatus.Paused }),
      undefined,
    );

    expect(failed.error?.code).toBe("model.timeout");
    expect(resting.durationMs).toBe(0);
    expect(resting.endedAt).toEqual(resting.startedAt);
  });
});

describe("app.recordFeedback and the reflection recorder (#1664)", () => {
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
        executionHistory: { clock: { now: () => AT } },
        turns: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
        reflection: recorder,
      },
    });
    return { history: asFixture<never>(history), workflows: [workflow] };
  }

  it("tells the recorder the run and the feedback once it is appended", async () => {
    const recordFeedback = vi.fn((_run: EndedRunFacts, _feedback: FeedbackFacts) =>
      Promise.resolve(),
    );

    const done = await recordFeedbackIn(sources({ recorder: { recordFeedback } }), {
      executionId: "run-1",
      score: -1,
      kind: "thumbs",
    });

    expect(done).toBe(true);
    expect(recordFeedback).toHaveBeenCalledTimes(1);
    const [run, feedback] = recordFeedback.mock.calls[0] ?? [];
    expect(run).toMatchObject({ executionId: "run-1", ownerId: "ann" });
    expect(feedback).toEqual({ recordedAt: AT, score: -1 });
  });

  it("tells it nothing when no execution was found or the append found none", async () => {
    const recordFeedback = vi.fn((_run: EndedRunFacts, _feedback: FeedbackFacts) =>
      Promise.resolve(),
    );
    const request = { executionId: "run-1", score: 1, kind: "thumbs" };

    expect(
      await recordFeedbackIn(sources({ found: false, recorder: { recordFeedback } }), request),
    ).toBe(false);
    expect(
      await recordFeedbackIn(sources({ appended: false, recorder: { recordFeedback } }), request),
    ).toBe(false);
    expect(recordFeedback).not.toHaveBeenCalled();
  });

  it("is unchanged for an instance that records nothing", async () => {
    expect(
      await recordFeedbackIn(sources({}), { executionId: "run-1", score: 1, kind: "thumbs" }),
    ).toBe(true);
  });
});
