/** #1664: what an ended run adds to its hourly bucket, and the sample it leaves in the reservoir. */
import { describe, expect, it } from "vitest";
import { GuardrailSide } from "../../src/components/policy-decorators.js";
import { ComponentKind, bareRecordOf } from "../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { NO_METRICS } from "../../src/infrastructure/reflection-rollup-merge.js";
import { runRollupOf } from "../../src/reflection/run-delta.js";
import { latencyOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import { errorOf, runOf, SETTINGS, visit } from "./run-facts.js";

const rollupOf = (...args: Parameters<typeof runOf>) => {
  const made = runRollupOf(runOf(...args), SETTINGS);
  if ("refused" in made) throw new Error(`refused: ${made.refused}`);
  return made;
};

describe("the delta of an ended run (#1664)", () => {
  it("keys the bucket by the hour the run ended in, its build, profile and the control slice", () => {
    const { delta } = rollupOf([visit("triage", 100)]);

    expect(delta).toMatchObject({
      tenantId: "acme",
      bucketStartMs: Date.UTC(2026, 11, 23, 10),
      bucketWidthMs: 3_600_000,
      workflow: "support",
      buildId: "build-1",
      profile: "default",
      experimentId: "",
      variantId: "",
      isShadowDryRun: false,
      anomalyReservoirPerBucket: 25,
    });
  });

  it("expires the bucket rollupTtl after the run ended", () => {
    const { delta } = rollupOf([visit("a", 1)]);

    expect(delta.expiresAt).toEqual(
      new Date(Date.UTC(2026, 11, 23, 10, 20, 1, 500) + SETTINGS.rollupTtlMs),
    );
  });

  it("carries the experiment and variant a run belongs to", () => {
    const { delta } = rollupOf([visit("a", 1)], { experimentId: "exp-1", variantId: "b" });

    expect(delta).toMatchObject({ experimentId: "exp-1", variantId: "b" });
  });

  it.each([
    [ExecutionHistoryStatus.Finished, { succeededRuns: 1 }],
    [ExecutionHistoryStatus.Failed, { failedRuns: 1 }],
    [ExecutionHistoryStatus.Cancelled, { cancelledRuns: 1 }],
    [ExecutionHistoryStatus.Stopped, { cancelledRuns: 1 }],
  ])("counts a %s run once, in its own counter", (status, counted) => {
    const { delta } = rollupOf([visit("a", 1)], { status });

    expect(delta.metrics).toMatchObject({ totalRuns: 1, ...counted });
    const others = ["succeededRuns", "failedRuns", "cancelledRuns", "heldRuns"] as const;
    const sum = others.reduce((total, name) => total + delta.metrics[name], 0);
    expect(sum).toBe(1);
  });

  it("counts a shadow that is no comparison by its reason alone, and keeps no sample of it (#1665)", () => {
    const { delta, anomaly } = rollupOf([visit("a", 1, { error: errorOf("limit.tool-spin") })], {
      status: ExecutionHistoryStatus.Failed,
      isShadowDryRun: true,
      notCompared: "refused",
    });

    expect(delta.metrics).toEqual({
      ...NO_METRICS,
      errorCodeCounts: { "not-compared:refused": 1 },
    });
    expect(anomaly).toBeUndefined();
  });

  it("counts a run that rests at a pause as held, never as a finished run", () => {
    const { delta, anomaly } = rollupOf([visit("a", 1)], { status: ExecutionHistoryStatus.Paused });

    expect(delta.metrics).toMatchObject({ totalRuns: 0, heldRuns: 1, succeededRuns: 0 });
    expect(delta.metrics.nodes).toEqual({});
    expect(anomaly).toBeUndefined();
  });

  it("puts the active duration and the queue wait in their histograms: what nobody knows is in none", () => {
    const direct = rollupOf([visit("a", 1)], { durationMs: 300 });
    const unknown = rollupOf([visit("a", 1)], { endedAt: new Date(0), durationMs: undefined });
    const queued = rollupOf([visit("a", 1)], { durationMs: 70_000, queueWaitMs: 1200 });

    expect(direct.delta.metrics.durationBuckets).toEqual(latencyOf({ 2: 1 }));
    expect(unknown.delta.metrics.durationBuckets).toEqual(latencyOf());
    expect(direct.delta.metrics.queueWaitBuckets).toEqual(latencyOf());
    expect(queued.delta.metrics.durationBuckets).toEqual(latencyOf({ 8: 1 }));
    expect(queued.delta.metrics.queueWaitBuckets).toEqual(latencyOf({ 4: 1 }));
  });

  it("sums the run's tokens and spend in micro-dollars", () => {
    const { delta } = rollupOf([
      visit("a", 10, { tokens: [100, 20, 60], usd: 0.0125 }),
      visit("b", 10, { tokens: [50, 5, 0], usd: 0.000001 }),
    ]);

    expect(delta.metrics).toMatchObject({
      totalInputTokens: 150,
      totalOutputTokens: 25,
      totalCachedInputTokens: 60,
      totalSpendMicros: 12_501,
    });
  });

  it("makes a node of each visited name: visits, tokens, spend, latency", () => {
    const { delta } = rollupOf([
      visit("triage", 40, { tokens: [10, 2, 4], usd: 0.5 }),
      visit("triage", 3000),
      visit("answer", 600),
    ]);

    expect(Object.keys(delta.metrics.nodes).sort()).toEqual(["answer", "triage"]);
    expect(delta.metrics.nodes.triage).toMatchObject({
      visits: 2,
      inputTokens: 10,
      outputTokens: 2,
      cachedInputTokens: 4,
      spendMicros: 500_000,
      latencyBuckets: latencyOf({ 0: 1, 5: 1 }),
    });
    expect(delta.metrics.nodes.answer?.latencyBuckets).toEqual(latencyOf({ 3: 1 }));
  });

  it("counts a visit that failed as an error of its node and its error code", () => {
    const { delta } = rollupOf([visit("a", 1, { error: errorOf("tool.failed") }), visit("a", 1)]);

    expect(delta.metrics.nodes.a).toMatchObject({ visits: 2, errors: 1 });
    expect(delta.metrics.errorCodeCounts).toEqual({ "tool.failed": 1 });
  });

  it("counts the run's own error code once beside its steps'", () => {
    const { delta } = rollupOf([visit("a", 1)], {
      status: ExecutionHistoryStatus.Failed,
      error: errorOf("model.timeout"),
    });

    expect(delta.metrics.errorCodeCounts).toEqual({ "model.timeout": 1 });
  });

  it("counts the error of the visit that ended the run once, not again as the run's own", () => {
    const { delta } = rollupOf(
      [
        visit("a", 1, { error: errorOf("tool.failed") }),
        visit("b", 1, { error: errorOf("limit.visits") }),
      ],
      { status: ExecutionHistoryStatus.Failed, error: errorOf("limit.visits") },
    );

    expect(delta.metrics.errorCodeCounts).toEqual({ "tool.failed": 1, "limit.visits": 1 });
  });

  it("names the run and its phase, so a store counts a repeat of it once for 48 hours", () => {
    const ended = rollupOf([visit("a", 1)], { endedAt: new Date(Date.UTC(2026, 11, 23, 10)) });
    const held = rollupOf([visit("a", 1)], { status: ExecutionHistoryStatus.Paused });

    expect(ended.delta).toMatchObject({
      rootExecutionId: "run-1",
      runPhase: "ended",
      countedUntil: new Date(Date.UTC(2026, 11, 25, 10)),
    });
    expect(held.delta.runPhase).toBe("held");
  });

  it("counts no verdict and no block of a judge and a guardrail whose own call failed", () => {
    const judge = bareRecordOf("tone-judge", ComponentKind.Judge);
    const guardrail = bareRecordOf("safe", ComponentKind.Guardrail);
    const { delta } = rollupOf([
      visit("writer", 1, {
        judgeVerdicts: [{ judge, attempt: 0, passed: false, isCallFailure: true }],
        guardrailDecisions: [
          { guardrail, side: GuardrailSide.Input, isBlocked: true, isCallFailure: true },
        ],
      }),
    ]);

    expect(delta.metrics.nodes.writer).toMatchObject({ judgeFailures: 0, guardrailBlocks: 0 });
    expect(delta.metrics).toMatchObject({
      judgePassedRuns: 0,
      judgeFailedRuns: 0,
      guardrailBlockedRuns: 0,
    });
  });

  it("holds a visit to its last verdict: a judge that failed to answer the retry leaves the verdict before it", () => {
    const judge = bareRecordOf("tone-judge", ComponentKind.Judge);
    const { delta } = rollupOf([
      visit("writer", 1, {
        judgeVerdicts: [
          { judge, attempt: 0, passed: true },
          { judge, attempt: 1, passed: false, isCallFailure: true },
        ],
      }),
    ]);

    expect(delta.metrics).toMatchObject({ judgePassedRuns: 1, judgeFailedRuns: 0 });
  });

  it("keeps no sample of a run whose owner could not be read: the run still counts", () => {
    const { delta, anomaly } = rollupOf([visit("a", 1, { error: errorOf("limit.visits") })], {
      status: ExecutionHistoryStatus.Failed,
      isOwnerUnknown: true,
    });

    expect(delta.metrics.failedRuns).toBe(1);
    expect(anomaly).toBeUndefined();
  });

  it("counts the retries a judge caused and a visit whose last verdict failed", () => {
    const judge = bareRecordOf("tone-judge", ComponentKind.Judge);
    const { delta } = rollupOf([
      visit("writer", 1, {
        judgeVerdicts: [
          { judge, attempt: 0, passed: false, reason: "x" },
          { judge, attempt: 1, passed: false, reason: "y" },
          { judge, attempt: 2, passed: true },
        ],
      }),
      visit("writer", 1, {
        judgeVerdicts: [
          { judge, attempt: 0, passed: false },
          { judge, attempt: 1, passed: false },
        ],
      }),
    ]);

    expect(delta.metrics.nodes.writer).toMatchObject({ judgeRetries: 3, judgeFailures: 1 });
    expect(delta.metrics).toMatchObject({ judgePassedRuns: 0, judgeFailedRuns: 1 });
  });

  it("counts a run whose judges all passed as judge-passed", () => {
    const judge = bareRecordOf("tone-judge", ComponentKind.Judge);
    const { delta } = rollupOf([
      visit("writer", 1, { judgeVerdicts: [{ judge, attempt: 0, passed: true }] }),
    ]);

    expect(delta.metrics).toMatchObject({ judgePassedRuns: 1, judgeFailedRuns: 0 });
  });

  it("counts a blocked guardrail decision on its node and once on the run", () => {
    const guardrail = bareRecordOf("pii-guard", ComponentKind.Guardrail);
    const decision = { guardrail, side: GuardrailSide.Input, isBlocked: true };
    const { delta } = rollupOf([
      visit("a", 1, {
        guardrailDecisions: [decision, { ...decision, isBlocked: false }, decision],
      }),
    ]);

    expect(delta.metrics.nodes.a?.guardrailBlocks).toBe(2);
    expect(delta.metrics.guardrailBlockedRuns).toBe(1);
  });

  it("counts a node past its maxVisits and a tool spin on the run and the node that hit them", () => {
    const { delta } = rollupOf(
      [
        visit("loop", 1, { error: errorOf("limit.visits") }),
        visit("agent", 1, { error: errorOf("limit.tool-spin") }),
      ],
      { status: ExecutionHistoryStatus.Failed },
    );

    expect(delta.metrics).toMatchObject({ cycleSaturatedRuns: 1, toolSpinRuns: 1 });
    expect(delta.metrics.nodes.loop).toMatchObject({ maxVisitsHits: 1, toolSpins: 0 });
    expect(delta.metrics.nodes.agent).toMatchObject({ toolSpins: 1, maxVisitsHits: 0 });
  });

  it("finds a limit in the lineage of an error as well as in its code", () => {
    const wrapped = { ...errorOf("step.failed"), lineage: ["step.failed", "limit.tool-spin"] };
    const { delta } = rollupOf([visit("agent", 1, { error: wrapped })]);

    expect(delta.metrics.toolSpinRuns).toBe(1);
  });
});

describe("the anomaly sample of an ended run (#1664)", () => {
  it("keeps none for a run that went well", () => {
    expect(rollupOf([visit("a", 1)]).anomaly).toBeUndefined();
  });

  it.each([
    ["tool-spin", "limit.tool-spin", ExecutionHistoryStatus.Failed],
    ["cycle-saturation", "limit.visits", ExecutionHistoryStatus.Failed],
    ["incident-or-abandoned-pause", "model.timeout", ExecutionHistoryStatus.Failed],
  ])("keeps a %s sample for a run that failed with %s", (kind, code, status) => {
    const { anomaly } = rollupOf([visit("a", 5, { error: errorOf(code) })], {
      status,
      error: errorOf(code),
    });

    expect(anomaly).toMatchObject({
      bucketKind: kind,
      tenantId: "acme",
      executionId: "run-1",
      anomalyId: `run-1:${kind}`,
      threadId: "thread-1",
      ownerId: "ann",
      workflow: "support",
      buildId: "build-1",
      profile: "default",
      primaryNode: "a",
      errorCode: code,
      maskedPreviewPayload: null,
    });
  });

  it("names the node that spun and the code, and ranks a tool spin before a saturated cycle before an incident", () => {
    const { anomaly } = rollupOf(
      [
        visit("loop", 1, { error: errorOf("limit.visits") }),
        visit("agent", 1, { error: errorOf("limit.tool-spin") }),
      ],
      { status: ExecutionHistoryStatus.Failed },
    );

    expect(anomaly).toMatchObject({
      bucketKind: "tool-spin",
      primaryNode: "agent",
      errorCode: "limit.tool-spin",
    });
  });

  it("is dated when the run ended, expires after anomalyTtl, and carries spend and duration", () => {
    const { anomaly } = rollupOf([visit("a", 1, { error: errorOf("limit.visits"), usd: 0.002 })], {
      status: ExecutionHistoryStatus.Failed,
      durationMs: 4200,
    });

    expect(anomaly?.recordedAt).toEqual(new Date(Date.UTC(2026, 11, 23, 10, 20, 4, 200)));
    expect(anomaly?.expiresAt).toEqual(
      new Date(Date.UTC(2026, 11, 23, 10, 20, 4, 200) + SETTINGS.anomalyTtlMs),
    );
    expect(anomaly).toMatchObject({ spendMicros: 2000, durationMs: 4200 });
  });

  it("always expires at endedAt + anomalyTtl and keeps a preview only when endedAt + previewHistoryTtl >= endedAt + anomalyTtl", () => {
    const failing = [visit("a", 1, { error: errorOf("limit.visits") })];
    const endedAt = new Date(Date.UTC(2026, 11, 23, 10, 20, 4, 200));
    const sampleOf = (
      maskedPreviewPayload: string | null,
      previewHistoryTtls?: ReadonlyMap<string, number>,
    ) => {
      const made = runRollupOf(
        runOf(failing, { status: ExecutionHistoryStatus.Failed, endedAt, maskedPreviewPayload }),
        previewHistoryTtls === undefined ? SETTINGS : { ...SETTINGS, previewHistoryTtls },
      );
      return "anomaly" in made ? made.anomaly : undefined;
    };
    const preview = '{"input":{"text":"hi"}}';
    const exactMap = new Map([["support", SETTINGS.anomalyTtlMs]]);
    const justShortMap = new Map([["support", SETTINGS.anomalyTtlMs - 1]]);
    const longMap = new Map([["support", SETTINGS.anomalyTtlMs * 2]]);
    const anomalyExpiry = new Date(endedAt.getTime() + SETTINGS.anomalyTtlMs);

    expect(sampleOf(preview, exactMap)).toMatchObject({
      maskedPreviewPayload: preview,
      expiresAt: anomalyExpiry,
    });
    expect(sampleOf(preview, longMap)).toMatchObject({
      maskedPreviewPayload: preview,
      expiresAt: anomalyExpiry,
    });
    expect(sampleOf(preview, justShortMap)).toMatchObject({
      maskedPreviewPayload: null,
      expiresAt: anomalyExpiry,
    });
    expect(sampleOf(null, justShortMap)).toMatchObject({
      maskedPreviewPayload: null,
      expiresAt: anomalyExpiry,
    });
    expect(sampleOf(preview, new Map())).toMatchObject({
      maskedPreviewPayload: null,
      expiresAt: anomalyExpiry,
    });
    expect(sampleOf(preview)).toMatchObject({
      maskedPreviewPayload: null,
      expiresAt: anomalyExpiry,
    });
  });

  it("describes the run by names, statuses and codes only — never a value", () => {
    const { anomaly } = rollupOf([visit("a", 1, { error: errorOf("limit.visits") })], {
      status: ExecutionHistoryStatus.Failed,
    });

    expect(JSON.parse(anomaly?.structuralSummaryJson ?? "")).toEqual({
      status: "failed",
      path: ["a"],
      nodes: { a: { visits: 1, errors: 1 } },
      errorCodes: ["limit.visits"],
    });
  });

  it("keeps the path to its first 200 names, so a long loop stays small", () => {
    const steps = Array.from({ length: 500 }, () => visit("loop", 1));
    const { anomaly } = rollupOf([...steps, visit("loop", 1, { error: errorOf("limit.visits") })], {
      status: ExecutionHistoryStatus.Failed,
    });

    const summary = JSON.parse(anomaly?.structuralSummaryJson ?? "") as {
      path: string[];
      pathLength: number;
    };
    expect(summary.path).toHaveLength(200);
    expect(summary.pathLength).toBe(501);
  });

  it("keeps none when the ring is 0, and marks a shadow run's (Q6): the primary scope leaves it out", () => {
    const failing = [visit("a", 1, { error: errorOf("limit.visits") })];

    const none = runRollupOf(runOf(failing, { status: ExecutionHistoryStatus.Failed }), {
      ...SETTINGS,
      anomalyReservoirPerBucket: 0,
    });
    const shadow = rollupOf(failing, {
      status: ExecutionHistoryStatus.Failed,
      isShadowDryRun: true,
    });

    expect("anomaly" in none ? none.anomaly : "refused").toBeUndefined();
    expect(shadow.anomaly).toMatchObject({ bucketKind: "cycle-saturation", isShadowDryRun: true });
    expect(rollupOf(failing).anomaly?.isShadowDryRun).toBe(false);
    expect(shadow.delta.isShadowDryRun).toBe(true);
    expect(shadow.delta.metrics.failedRuns).toBe(1);
  });

  it("keeps a sample of the experiment slice a run belonged to", () => {
    const { anomaly } = rollupOf([visit("a", 1, { error: errorOf("limit.visits") })], {
      status: ExecutionHistoryStatus.Failed,
      experimentId: "exp-1",
      variantId: "b",
    });

    expect(anomaly).toMatchObject({ experimentId: "exp-1", variantId: "b" });
  });
});

describe("the names of a run are checked where the delta is built (#1664, Q5)", () => {
  it.each([
    ["a node", () => runOf([visit("__proto__", 1)])],
    ["a workflow", () => runOf([visit("a", 1)], { workflow: "constructor" })],
    ["a profile", () => runOf([visit("a", 1)], { profile: "x".repeat(300) })],
    ["an error code", () => runOf([visit("a", 1, { error: errorOf("__proto__") })])],
    ["the run's error code", () => runOf([visit("a", 1)], { error: errorOf("") })],
  ])("refuses the whole delta when %s has a name no store may key by", (_what, facts) => {
    const made = runRollupOf(facts(), SETTINGS);

    expect(made).toEqual({ refused: expect.stringContaining("name") as string });
  });

  it("reads a duration that is no number as the shortest, never writing a NaN", () => {
    const made = runRollupOf(runOf([visit("a", 1)], { durationMs: Number.NaN }), SETTINGS);

    expect("refused" in made).toBe(false);
    if (!("refused" in made))
      expect(made.delta.metrics.durationBuckets).toEqual(latencyOf({ 0: 1 }));
  });
});

describe("the pauses of an ended run (#1664)", () => {
  const pause = (nodeId: string, more: object = {}) => ({
    nodeId,
    isOpened: true,
    isAbandoned: false,
    isCorrected: false,
    ...more,
  });

  it("counts at each node the pauses opened, the ones nobody answered and the approvals a person corrected", () => {
    const { delta } = rollupOf([visit("clerk", 100)], {
      pauses: [
        pause("clerk"),
        pause("clerk", { isCorrected: true }),
        pause("clerk", { isAbandoned: true }),
        pause("clerk", { isOpened: false }),
        pause("manager-external-task", { isAbandoned: true }),
      ],
    });

    expect(delta.metrics.nodes.clerk).toMatchObject({
      visits: 1,
      pauseOpened: 3,
      pauseExpiredOrAbandoned: 1,
      toolApprovalsDeclinedOrEdited: 1,
    });
    // the bucket's own are counted when a pause opens and closes, not with its run
    expect(delta.metrics).toMatchObject({ pausesOpened: 0, pausesClosed: 0 });
    expect(delta.metrics.nodes["manager-external-task"]).toMatchObject({
      visits: 0,
      pauseOpened: 1,
      pauseExpiredOrAbandoned: 1,
    });
  });

  it("refuses a pause at a node no rollup may key by", () => {
    expect(runRollupOf(runOf([], { pauses: [pause("__proto__")] }), SETTINGS)).toEqual({
      refused: "a node has a name no rollup may key by",
    });
  });

  it("samples a corrected approval before any error, at the node that asked", () => {
    const { anomaly } = rollupOf([visit("triage", 1, { error: errorOf("limit.tool-spin") })], {
      status: ExecutionHistoryStatus.Failed,
      pauses: [pause("clerk", { isCorrected: true })],
    });

    expect(anomaly).toMatchObject({
      bucketKind: "tool-approval-intervention",
      primaryNode: "clerk",
      errorCode: undefined,
    });
  });

  it("samples a pause nobody answered when the run has no worse sign, at the node that asked", () => {
    const pauses = [pause("triage"), pause("clerk", { isAbandoned: true })];

    expect(rollupOf([visit("triage", 1)], { pauses }).anomaly).toMatchObject({
      bucketKind: "incident-or-abandoned-pause",
      primaryNode: "clerk",
      errorCode: undefined,
    });
    expect(
      rollupOf([visit("triage", 1, { error: errorOf("limit.tool-spin") })], { pauses }).anomaly,
    ).toMatchObject({ bucketKind: "tool-spin", primaryNode: "triage" });
  });

  it("an answered pause leaves no sample", () => {
    expect(rollupOf([visit("a", 1)], { pauses: [pause("a")] }).anomaly).toBeUndefined();
  });
});
