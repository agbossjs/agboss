/** #1664: what a feedback on a kept run adds to the rollups: its counters, and the disagreement of a judge and a person. */
import { describe, expect, it } from "vitest";
import { ComponentKind, bareRecordOf } from "../../src/flow/runtime/records.js";
import { feedbackRollupOf } from "../../src/reflection/feedback-delta.js";
import { runOf, SETTINGS, visit } from "./run-facts.js";

const AT = new Date(Date.UTC(2026, 11, 24, 8, 30));
const judge = bareRecordOf("tone-judge", ComponentKind.Judge);
const judged = (passed: boolean) =>
  runOf([visit("writer", 1, { judgeVerdicts: [{ judge, attempt: 0, passed }] })]);

const feedback = (facts: ReturnType<typeof runOf>, score: number, settings = SETTINGS) => {
  const made = feedbackRollupOf(facts, { recordedAt: AT, score }, settings);
  if ("refused" in made) throw new Error(`refused: ${made.refused}`);
  return made;
};

describe("the delta of a feedback (#1664)", () => {
  it("goes to the hour the feedback was given in, under the run's own key", () => {
    const { delta } = feedback(judged(true), 1);

    expect(delta).toMatchObject({
      tenantId: "acme",
      bucketStartMs: Date.UTC(2026, 11, 24, 8),
      workflow: "support",
      buildId: "build-1",
      profile: "default",
      experimentId: "",
      variantId: "",
      isShadowDryRun: false,
      expiresAt: new Date(AT.getTime() + SETTINGS.rollupTtlMs),
      anomalyReservoirPerBucket: 25,
    });
  });

  it("counts a good score as positive, a bad one as negative and a neutral one as neither", () => {
    expect(feedback(judged(true), 0.5).delta).toMatchObject({
      feedbackPositive: 1,
      feedbackNegative: 0,
    });
    expect(feedback(judged(false), -0.1).delta).toMatchObject({
      feedbackPositive: 0,
      feedbackNegative: 1,
    });
    expect(feedback(judged(true), 0).delta).toMatchObject({
      feedbackPositive: 0,
      feedbackNegative: 0,
    });
  });

  it("counts a disagreement when the judges passed a run a person scored bad, or failed one a person scored good", () => {
    expect(feedback(judged(true), -1).delta.judgeHumanDisagreements).toBe(1);
    expect(feedback(judged(false), 1).delta.judgeHumanDisagreements).toBe(1);
    expect(feedback(judged(true), 1).delta.judgeHumanDisagreements).toBe(0);
    expect(feedback(judged(false), -1).delta.judgeHumanDisagreements).toBe(0);
    expect(feedback(judged(true), 0).delta.judgeHumanDisagreements).toBe(0);
    expect(feedback(judged(false), 0).delta.judgeHumanDisagreements).toBe(0);
  });

  it("counts no disagreement with a judge whose own call failed: it gave no verdict", () => {
    const run = runOf([
      visit("writer", 1, {
        judgeVerdicts: [{ judge, attempt: 0, passed: false, isCallFailure: true }],
      }),
    ]);

    expect(feedback(run, 1).delta.judgeHumanDisagreements).toBe(0);
    expect(feedback(run, 1).anomaly).toBeUndefined();
  });

  it("keeps no sample of a run whose owner could not be read", () => {
    const made = feedback({ ...judged(true), isOwnerUnknown: true }, -1);

    expect(made.delta.feedbackNegative).toBe(1);
    expect(made.anomaly).toBeUndefined();
  });

  it("counts no disagreement for a run no judge looked at", () => {
    expect(feedback(runOf([visit("a", 1)]), -1).delta.judgeHumanDisagreements).toBe(0);
  });

  it("keeps a judge-human-disagreement sample for a disagreement, a negative-feedback one for other bad scores", () => {
    expect(feedback(judged(true), -1).anomaly).toMatchObject({
      bucketKind: "judge-human-disagreement",
      anomalyId: "run-1:judge-human-disagreement",
      executionId: "run-1",
      recordedAt: AT,
      maskedPreviewPayload: null,
    });
    expect(feedback(judged(false), -1).anomaly).toMatchObject({ bucketKind: "negative-feedback" });
    expect(feedback(runOf([visit("a", 1)]), -0.2).anomaly).toMatchObject({
      bucketKind: "negative-feedback",
    });
  });

  it("keeps a judge-human-disagreement sample for a good score on a run the judges failed", () => {
    expect(feedback(judged(false), 1).anomaly).toMatchObject({
      bucketKind: "judge-human-disagreement",
    });
  });

  it("always expires at recordedAt + anomalyTtl and keeps a preview only when endedAt + previewHistoryTtl >= recordedAt + anomalyTtl", () => {
    const endedAt = new Date(AT.getTime() - 60_000);
    const preview = '{"input":{"text":"hi"}}';
    const withPreview = { ...judged(true), endedAt, maskedPreviewPayload: preview };
    const withoutPreview = { ...judged(true), endedAt, maskedPreviewPayload: null };
    const anomalyExpiry = new Date(AT.getTime() + SETTINGS.anomalyTtlMs);
    const exactTtl = AT.getTime() - endedAt.getTime() + SETTINGS.anomalyTtlMs;

    // Exact boundary: endedAt + previewTtl === recordedAt + anomalyTtlMs -> stored
    expect(
      feedback(withPreview, -1, {
        ...SETTINGS,
        previewHistoryTtls: new Map([["support", exactTtl]]),
      }).anomaly,
    ).toMatchObject({ maskedPreviewPayload: preview, expiresAt: anomalyExpiry });

    // Late feedback: previewTtl >= anomalyTtlMs alone would pass, but endedAt + previewTtl < recordedAt + anomalyTtlMs -> null
    expect(
      feedback(withPreview, -1, {
        ...SETTINGS,
        previewHistoryTtls: new Map([["support", exactTtl - 1]]),
      }).anomaly,
    ).toMatchObject({ maskedPreviewPayload: null, expiresAt: anomalyExpiry });

    // Shorter history without preview keeps full anomaly expiry
    expect(
      feedback(withoutPreview, -1, {
        ...SETTINGS,
        previewHistoryTtls: new Map([["support", 1_000]]),
      }).anomaly,
    ).toMatchObject({ maskedPreviewPayload: null, expiresAt: anomalyExpiry });

    // Longer history keeps preview and expires at recordedAt + anomalyTtlMs
    expect(
      feedback(withPreview, -1, {
        ...SETTINGS,
        previewHistoryTtls: new Map([["support", SETTINGS.anomalyTtlMs * 2]]),
      }).anomaly,
    ).toMatchObject({ maskedPreviewPayload: preview, expiresAt: anomalyExpiry });

    // No history / Ttl.None (empty map) or omitted map -> null preview, full anomaly expiry
    expect(
      feedback(withPreview, -1, {
        ...SETTINGS,
        previewHistoryTtls: new Map(),
      }).anomaly,
    ).toMatchObject({ maskedPreviewPayload: null, expiresAt: anomalyExpiry });
    expect(feedback(withPreview, -1, SETTINGS).anomaly).toMatchObject({
      maskedPreviewPayload: null,
      expiresAt: anomalyExpiry,
    });
  });

  it("keeps no sample for a good or neutral score or a ring of 0, and marks a shadow run's", () => {
    expect(feedback(judged(true), 1).anomaly).toBeUndefined();
    expect(feedback(judged(true), 0).anomaly).toBeUndefined();
    expect(
      feedback(judged(true), -1, { ...SETTINGS, anomalyReservoirPerBucket: 0 }).anomaly,
    ).toBeUndefined();
    expect(feedback(judged(true), -1).anomaly?.isShadowDryRun).toBe(false);
    expect(feedback({ ...judged(true), isShadowDryRun: true }, -1).anomaly).toMatchObject({
      bucketKind: "judge-human-disagreement",
      isShadowDryRun: true,
    });
  });

  it("refuses a feedback whose run has a name no store may key by, and a score that is no number", () => {
    expect(
      feedbackRollupOf(
        { ...judged(true), workflow: "__proto__" },
        { recordedAt: AT, score: -1 },
        SETTINGS,
      ),
    ).toEqual({
      refused: expect.stringContaining("name") as string,
    });
    expect(feedbackRollupOf(judged(true), { recordedAt: AT, score: Number.NaN }, SETTINGS)).toEqual(
      {
        refused: expect.stringContaining("score") as string,
      },
    );
  });
});
