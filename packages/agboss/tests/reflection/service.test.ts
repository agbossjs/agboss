/** #1664: the read side of the rollups: a summary, the samples, one sample's structure — all at $0, none with text. */
import { describe, expect, it, vi } from "vitest";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { sampleIn } from "../../src/reflection/service-reads.js";
import {
  ReflectionService,
  type HotspotThresholds,
  type ReflectionAnomalyRequest,
  type ReflectionSummaryRequest,
} from "../../src/reflection/service.js";
import { asFixture } from "../helpers/as-fixture.js";
import { errorOf, recordNow, runOf, SETTINGS, visit } from "./run-facts.js";

const HOUR = Date.UTC(2026, 11, 23, 10);

function world() {
  const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  const recorder = new ReflectionRecorder(store, SETTINGS, { warn: () => undefined });
  return { store, recorder, service: new ReflectionService(store) };
}

describe("ReflectionService.summarize (#1664)", () => {
  it("adds up every tenant's runs only when asked for allTenants, and refuses a request that names neither or both", async () => {
    const { recorder, service } = world();
    await recordNow(recorder, runOf([visit("a", 1)]));
    await recordNow(recorder, runOf([visit("a", 1)], { executionId: "r2", tenantId: "globex" }));

    expect((await service.summarize({ allTenants: true })).totals.totalRuns).toBe(2);
    expect((await service.summarize({ tenantId: "acme" })).totals.totalRuns).toBe(1);
    for (const request of [{}, { allTenants: false }, { allTenants: "yes" }])
      await expect(
        service.summarize(asFixture<ReflectionSummaryRequest>(request)),
      ).rejects.toMatchObject({ code: "validation.tenant-required" });
    await expect(
      service.summarize(
        asFixture<ReflectionSummaryRequest>({ allTenants: true, tenantId: "acme" }),
      ),
    ).rejects.toMatchObject({
      code: "validation.dto-invalid",
      dto: "ReflectionAllTenantsRequest",
      issues: [{ path: "allTenants", reason: "allTenants and tenantId exclude each other" }],
    });
  });

  it("adds the buckets of the window into totals and per workflow, with p50 and p95 of the durations", async () => {
    const { recorder, service } = world();
    await recordNow(
      recorder,
      runOf([visit("triage", 100, { tokens: [10, 2, 4], usd: 0.5 })], { durationMs: 100 }),
    );
    await recordNow(
      recorder,
      runOf([visit("triage", 3000)], {
        executionId: "run-2",
        durationMs: 3000,
        status: ExecutionHistoryStatus.Failed,
        error: errorOf("model.timeout"),
      }),
    );
    await recordNow(
      recorder,
      runOf([visit("lookup", 40)], { executionId: "run-3", workflow: "billing", durationMs: 40 }),
    );

    const summary = await service.summarize({ tenantId: "acme" });

    expect(summary.totals).toMatchObject({
      totalRuns: 3,
      succeededRuns: 2,
      failedRuns: 1,
      totalInputTokens: 10,
      totalSpendMicros: 500_000,
    });
    expect(summary.workflows.map((one) => one.workflow)).toEqual(["billing", "support"]);
    const support = summary.workflows.find((one) => one.workflow === "support");
    expect(support?.totals.totalRuns).toBe(2);
    // one run in (50, 200], one in (2500, 5000]: p95 is 1.9 of 2, nine tenths into the second bucket
    expect(support?.durationMs).toEqual({ p50: 200, p95: 4750 });
    expect(support?.nodes.triage).toMatchObject({
      visits: 2,
      latencyMs: { p50: 200, p95: 4750 },
    });
    expect(summary.errorCodeCounts).toEqual({ "model.timeout": 1 });
  });

  it("leaves a canary slice and a shadow run out unless asked, and names the window", async () => {
    const { recorder, service } = world();
    await recordNow(recorder, runOf([visit("a", 1)]));
    await recordNow(
      recorder,
      runOf([visit("a", 1)], { executionId: "r2", experimentId: "exp-1", variantId: "b" }),
    );
    await recordNow(recorder, runOf([visit("a", 1)], { executionId: "r3", isShadowDryRun: true }));

    expect((await service.summarize({ tenantId: "acme" })).totals.totalRuns).toBe(1);
    expect(await service.summarize({ tenantId: "acme", scope: "include-canaries" })).toMatchObject({
      scope: "include-canaries",
      totals: { totalRuns: 2 },
    });
    expect(await service.summarize({ tenantId: "acme", scope: "shadow-only" })).toMatchObject({
      scope: "shadow-only",
      totals: { totalRuns: 1 },
    });
    // naming an experiment or a variant alone is asking for its canaries
    expect(await service.summarize({ tenantId: "acme", experimentId: "exp-1" })).toMatchObject({
      scope: "include-canaries",
      totals: { totalRuns: 1 },
    });
    expect(await service.summarize({ tenantId: "acme", variantId: "b" })).toMatchObject({
      scope: "include-canaries",
      totals: { totalRuns: 1 },
    });
    expect(
      await service.summarize({ tenantId: "acme", sinceMs: HOUR, untilMs: HOUR + 1 }),
    ).toMatchObject({
      window: { sinceMs: HOUR, untilMs: HOUR + 1 },
      scope: "primary",
    });
  });

  it("a window that starts inside a bucket counts that bucket whole, and says from when it counted", async () => {
    const { recorder, service } = world();
    const at = (minute: number) =>
      runOf([visit("a", 1)], {
        executionId: `at-${String(minute)}`,
        endedAt: new Date(HOUR + minute * 60_000),
      });
    await recordNow(recorder, at(-1));
    await recordNow(recorder, at(45));

    const half = await service.summarize({ tenantId: "acme", sinceMs: HOUR + 30 * 60_000 });
    expect(half.totals.totalRuns).toBe(1);
    expect(half.window).toEqual({ sinceMs: HOUR, untilMs: undefined });
    // the bucket that ends at the start holds nothing of the window, and an empty one starts where it was asked to
    const next = await service.summarize({ tenantId: "acme", sinceMs: HOUR + 3_600_000 });
    expect(next.totals.totalRuns).toBe(0);
    expect(next.window.sinceMs).toBe(HOUR + 3_600_000);
  });

  it("the last twelve hours of an application that counts by the day hold today's runs", async () => {
    const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
    const daily = { ...SETTINGS, bucketWidthMs: 86_400_000 };
    const recorder = new ReflectionRecorder(store, daily, { warn: () => undefined });
    await recordNow(recorder, runOf([visit("a", 1)], { endedAt: new Date(HOUR) }));

    const service = new ReflectionService(store);
    const { totals, window } = await service.summarize({ tenantId: "acme", sinceMs: HOUR - 1 });

    expect(totals.totalRuns).toBe(1);
    expect(window.sinceMs).toBe(Date.UTC(2026, 11, 23));
  });

  it("summarizes nothing as zeros, percentiles too", async () => {
    const summary = await world().service.summarize({ tenantId: "acme" });

    expect(summary.totals.totalRuns).toBe(0);
    expect(summary.workflows).toEqual([]);
    expect(summary.durationMs).toEqual({ p50: 0, p95: 0 });
  });

  it("filters by workflow and build", async () => {
    const { recorder, service } = world();
    await recordNow(recorder, runOf([visit("a", 1)]));
    await recordNow(recorder, runOf([visit("a", 1)], { executionId: "r2", buildId: "build-2" }));

    expect(
      (await service.summarize({ tenantId: "acme", buildId: "build-2" })).totals.totalRuns,
    ).toBe(1);
    expect(
      (await service.summarize({ tenantId: "acme", workflow: "billing" })).totals.totalRuns,
    ).toBe(0);
  });
});

describe("ReflectionService samples (#1664)", () => {
  async function failing() {
    const w = world();
    await recordNow(
      w.recorder,
      runOf([visit("agent", 5, { error: errorOf("limit.tool-spin") })], {
        status: ExecutionHistoryStatus.Failed,
      }),
    );
    return w;
  }

  it("lists the samples without a preview, newest first, to its limit", async () => {
    const { service } = await failing();

    const listed = await service.listAnomalies({ tenantId: "acme", limit: 5 });

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      bucketKind: "tool-spin",
      executionId: "run-1",
      workflow: "support",
    });
    expect(Object.keys(listed[0] ?? {})).not.toContain("maskedPreviewPayload");
    expect(Object.keys(listed[0] ?? {})).not.toContain("structuralSummaryJson");
    // an owner's id is often an e-mail address
    expect(
      JSON.stringify([listed, await service.getSample({ tenantId: "acme", executionId: "run-1" })]),
    ).not.toContain("ann");
  });

  it("leaves a canary's and a shadow run's samples out unless asked, and marks the shadow ones", async () => {
    const { recorder, service } = await failing();
    const failed = [visit("agent", 5, { error: errorOf("limit.tool-spin") })];
    const status = ExecutionHistoryStatus.Failed;
    const slice = { experimentId: "exp-1", variantId: "b", status };
    await recordNow(recorder, runOf(failed, { ...slice, executionId: "canary" }));
    await recordNow(
      recorder,
      runOf(failed, { ...slice, executionId: "shadow", isShadowDryRun: true }),
    );
    const listed = async (more: Partial<ReflectionAnomalyRequest>) =>
      (await service.listAnomalies({ tenantId: "acme", limit: 9, ...more })).map((one) => [
        one.executionId,
        one.isShadowDryRun,
      ]);

    expect(await listed({})).toEqual([["run-1", false]]);
    expect(await listed({ scope: "include-canaries" })).toEqual([
      ["run-1", false],
      ["canary", false],
    ]);
    expect(await listed({ scope: "shadow-only" })).toEqual([["shadow", true]]);
  });

  it("filters by kind and workflow", async () => {
    const { service } = await failing();

    expect(
      await service.listAnomalies({ tenantId: "acme", limit: 5, bucketKind: "negative-feedback" }),
    ).toEqual([]);
    expect(
      await service.listAnomalies({ tenantId: "acme", limit: 5, workflow: "billing" }),
    ).toEqual([]);
  });

  it("gives the structure of a run's sample, parsed, and never its preview", async () => {
    const { service } = await failing();

    const sample = await service.getSample({ tenantId: "acme", executionId: "run-1" });

    expect(sample).toMatchObject({ bucketKind: "tool-spin", errorCode: "limit.tool-spin" });
    expect(sample?.structure).toEqual({
      status: "failed",
      path: ["agent"],
      nodes: { agent: { visits: 1, errors: 1 } },
      errorCodes: ["limit.tool-spin"],
    });
    expect(JSON.stringify(sample)).not.toContain("maskedPreview");
  });

  it("answers undefined for a run with no sample, and for another tenant's", async () => {
    const { service } = await failing();

    expect(await service.getSample({ tenantId: "acme", executionId: "nope" })).toBeUndefined();
    expect(await service.getSample({ tenantId: "globex", executionId: "run-1" })).toBeUndefined();
  });

  it("checks retention policy before opening a stored preview and handles missing endedAtOf", async () => {
    const { store } = await failing();
    const endedAt = new Date(HOUR);
    await store.recordFeedbackDelta(
      {
        tenantId: "acme",
        rootExecutionId: "run-preview",
        bucketStartMs: HOUR,
        bucketWidthMs: 3_600_000,
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        feedbackPositive: 0,
        feedbackNegative: 0,
        judgeHumanDisagreements: 0,
        expiresAt: new Date(HOUR + 86_400_000),
        anomalyReservoirPerBucket: 10,
      },
      {
        tenantId: "acme",
        anomalyId: "anom-preview",
        executionId: "run-preview",
        threadId: "t-1",
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        bucketKind: "tool-spin",
        recordedAt: endedAt,
        expiresAt: new Date(HOUR + 86_400_000),
        primaryNode: "agent",
        errorCode: "limit.tool-spin",
        spendMicros: 0,
        durationMs: 10,
        structuralSummaryJson: JSON.stringify({ status: "failed" }),
        maskedPreviewPayload: JSON.stringify({ text: "secret" }),
      },
    );

    const expired = await sampleIn(
      store,
      { tenantId: "acme", executionId: "run-preview", showText: true },
      {
        historyTtls: new Map([["support", 1000]]),
        now: () => new Date(HOUR + 5000),
        endedAtOf: () => Promise.resolve(endedAt),
      },
    );
    expect(expired).toBeDefined();
    expect(expired).not.toHaveProperty("preview");

    const noEndedAt = await sampleIn(
      store,
      { tenantId: "acme", executionId: "run-preview", showText: true },
      { historyTtls: new Map([["support", 10_000]]), now: () => endedAt },
    );
    expect(noEndedAt).toBeDefined();
    expect(noEndedAt).not.toHaveProperty("preview");
  });

  it("names the sample kind and execution id when stored structure JSON is corrupt", async () => {
    const { store } = await failing();
    await store.recordFeedbackDelta(
      {
        tenantId: "acme",
        rootExecutionId: "run-corrupt-77",
        bucketStartMs: HOUR,
        bucketWidthMs: 3_600_000,
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        feedbackPositive: 0,
        feedbackNegative: 0,
        judgeHumanDisagreements: 0,
        expiresAt: new Date(HOUR + 86_400_000),
        anomalyReservoirPerBucket: 10,
      },
      {
        tenantId: "acme",
        anomalyId: "anom-corrupt",
        executionId: "run-corrupt-77",
        threadId: "t-1",
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        bucketKind: "tool-spin",
        recordedAt: new Date(HOUR),
        expiresAt: new Date(HOUR + 86_400_000),
        primaryNode: "agent",
        spendMicros: 0,
        durationMs: 10,
        structuralSummaryJson: "{broken",
        maskedPreviewPayload: null,
      },
    );

    await expect(
      sampleIn(store, { tenantId: "acme", executionId: "run-corrupt-77" }),
    ).rejects.toThrow(/reflection anomaly sample.*run-corrupt-77/);
  });
});

describe("ReflectionService.detectHotspots (#1664)", () => {
  const spun = [visit("agent", 5, { error: errorOf("limit.tool-spin") })];
  const failed = { status: ExecutionHistoryStatus.Failed };
  const FEW = { minRuns: 1 };
  const hotspotsOf = async (
    service: ReflectionService,
    more: Partial<ReflectionSummaryRequest>,
    thresholds: Partial<HotspotThresholds> = {},
  ) =>
    (await service.detectHotspots({ tenantId: "acme", ...more }, { ...FEW, ...thresholds }))
      .hotspots;

  it("says that a workflow has too few runs to tell, never that nothing is wrong", async () => {
    const { recorder, service } = world();
    await recordNow(recorder, runOf(spun, failed));

    expect(await service.detectHotspots({ tenantId: "acme" })).toEqual({
      hotspots: [],
      workflows: [
        { workflow: "support", status: "insufficient-data", observedRuns: 1, requiredRuns: 20 },
      ],
    });
    // a workflow asked for by name that ran nothing is no healthy one either
    expect(await service.detectHotspots({ tenantId: "acme", workflow: "billing" })).toMatchObject({
      workflows: [{ workflow: "billing", status: "insufficient-data", observedRuns: 0 }],
    });
    // no workflow asked for and no buckets found reports no workflows at all
    expect(await world().service.detectHotspots({ tenantId: "acme" })).toEqual({
      hotspots: [],
      workflows: [],
    });
  });

  it("queries no earlier window when sinceMs is omitted or the current window has no buckets", async () => {
    const { recorder, service, store } = world();
    await recordNow(recorder, runOf(spun, failed));
    const querySpy = vi.spyOn(store, "queryBuckets");

    await service.detectHotspots({ tenantId: "acme" }, FEW);
    expect(querySpy).toHaveBeenCalledTimes(1);

    querySpy.mockClear();
    await service.detectHotspots({ tenantId: "acme", sinceMs: HOUR + 10 * 3_600_000 }, FEW);
    expect(querySpy).toHaveBeenCalledTimes(1);
  });

  it("holds the only node of a workflow to the window of the same length before", async () => {
    const { recorder, service } = world();
    const at = (hour: number, ms: number) =>
      runOf([visit("agent", ms)], {
        executionId: `at-${String(hour)}`,
        endedAt: new Date(HOUR + hour * 3_600_000 + 1),
        durationMs: ms,
      });
    await recordNow(recorder, at(-3, 9000));
    await recordNow(recorder, at(-1, 1500));
    await recordNow(recorder, at(0, 4000));

    // one hour against the hour before it: 1 500 ms became 4 000 ms (4 875 of 2 425 by the histogram)
    const slower = [{ kind: "latency-bottleneck", severity: "high", node: "agent" }];
    expect(await hotspotsOf(service, { sinceMs: HOUR })).toMatchObject(slower);
    const window = { sinceMs: HOUR, untilMs: HOUR + 3_600_000 };
    expect(await hotspotsOf(service, window)).toMatchObject(slower);
    // no start, no window before it
    expect(await hotspotsOf(service, {})).toEqual([]);
  });

  it("a window that starts inside a bucket counts it in neither half twice, and names its runs", async () => {
    const { recorder, service } = world();
    const at = (hour: number, ms: number, more: Parameters<typeof runOf>[1] = {}) =>
      runOf([visit("agent", ms)], {
        executionId: `at-${String(hour)}`,
        endedAt: new Date(HOUR + hour * 3_600_000 + 1),
        durationMs: ms,
        ...more,
      });
    await recordNow(recorder, at(-1, 1500));
    await recordNow(recorder, at(0, 4000));

    // the hour from 10:00 against the one from 09:00, not against the two hours 10:00 is one of
    expect(await hotspotsOf(service, { sinceMs: HOUR + 1_800_000 })).toMatchObject([
      { kind: "latency-bottleneck", severity: "high", node: "agent" },
    ]);
    const failing = [visit("agent", 5, { error: errorOf("limit.tool-spin") })];
    await recordNow(
      recorder,
      runOf(failing, { executionId: "spun", endedAt: new Date(HOUR + 60_000) }),
    );
    const found = await hotspotsOf(service, { sinceMs: HOUR + 1_800_000 });
    expect(found.flatMap((one) => one.sampleExecutionIds)).toContain("spun");
  });

  it("ranks the hotspots of the window with the runs that show them, the newest first", async () => {
    const { recorder, service } = world();
    await recordNow(recorder, runOf(spun, { ...failed, executionId: "run-1" }));
    const later = new Date(HOUR + 40 * 60_000);
    await recordNow(recorder, runOf(spun, { ...failed, executionId: "run-2", endedAt: later }));

    const { hotspots, workflows } = await service.detectHotspots({ tenantId: "acme" }, FEW);

    expect(workflows).toEqual([
      { workflow: "support", status: "assessed", observedRuns: 2, requiredRuns: 1 },
    ]);
    expect(hotspots).toHaveLength(1);
    expect(hotspots[0]).toMatchObject({
      kind: "tool-spin-hotspot",
      severity: "high",
      workflow: "support",
      node: "agent",
      sampleExecutionIds: ["run-2", "run-1"],
    });
  });

  it("names at most five runs, of the hotspot's own node, build and window", async () => {
    const { recorder, service } = world();
    for (let n = 0; n < 7; n++)
      await recordNow(recorder, runOf(spun, { ...failed, executionId: `run-${String(n)}` }));
    const other = [visit("other", 5, { error: errorOf("limit.tool-spin") })];
    await recordNow(recorder, runOf(other, { ...failed, executionId: "elsewhere" }));
    await recordNow(
      recorder,
      runOf(spun, { ...failed, executionId: "build-2-run", buildId: "build-2" }),
    );

    const all = await hotspotsOf(service, {});
    expect(all.find((one) => one.node === "agent")?.sampleExecutionIds).toHaveLength(5);
    expect(all.find((one) => one.node === "other")?.sampleExecutionIds).toEqual(["elsewhere"]);

    const [build] = await hotspotsOf(service, { buildId: "build-2" });
    expect(build).toMatchObject({ buildId: "build-2", sampleExecutionIds: ["build-2-run"] });
    // the bucket of the window holds the runs, the samples taken at or after `untilMs` are not named
    const exactAt = new Date(HOUR + 1000);
    await recordNow(
      recorder,
      runOf(spun, { ...failed, executionId: "at-boundary", endedAt: exactAt }),
    );
    const exact = await hotspotsOf(service, { sinceMs: HOUR, untilMs: exactAt.getTime() });
    expect(exact[0]?.sampleExecutionIds).toEqual([]);
    const window = { sinceMs: HOUR, untilMs: HOUR + 1 };
    const [early] = await hotspotsOf(service, window);
    expect(early?.sampleExecutionIds).toEqual([]);
    const inclusive = await hotspotsOf(service, { sinceMs: HOUR, untilMs: HOUR + 60_000 });
    expect(inclusive.find((one) => one.node === "agent")?.sampleExecutionIds).toContain(
      "at-boundary",
    );
  });

  it("names no sample runs for a hotspot kind without an anomaly ring", async () => {
    const { recorder, service, store } = world();
    await recordNow(
      recorder,
      runOf([visit("a", 10, { usd: 0.9 }), visit("b", 10, { usd: 0.1 })], {
        executionId: "cost-1",
      }),
    );
    await recordNow(recorder, runOf(spun, { ...failed, executionId: "spin-1" }));
    const listSpy = vi.spyOn(store, "listAnomalies");

    const cost = (await hotspotsOf(service, {})).find((one) => one.kind === "cost-pareto-hotspot");
    expect(cost).toBeDefined();
    expect(cost?.sampleExecutionIds).toEqual([]);
    expect(listSpy.mock.calls.every(([query]) => query.bucketKind !== undefined)).toBe(true);
  });

  it("leaves the canaries out unless the experiment is named, and takes thresholds", async () => {
    const { recorder, service } = world();
    const slice = { experimentId: "exp-1", variantId: "b" };
    await recordNow(recorder, runOf(spun, { ...failed, ...slice, executionId: "canary" }));

    expect(await hotspotsOf(service, {})).toEqual([]);
    expect(await hotspotsOf(service, { experimentId: "exp-1", variantId: "b" })).toMatchObject([
      { kind: "tool-spin-hotspot", sampleExecutionIds: ["canary"] },
    ]);
    expect(
      await hotspotsOf(
        service,
        { experimentId: "exp-1" },
        { affectedRate: 2, affectedRateHigh: 2 },
      ),
    ).toEqual([]);
  });

  it("flags every hotspot of a workflow whose judge people disagree with, even when the sample names a node", async () => {
    const { recorder, service, store } = world();
    const run = runOf(spun, failed);
    await recordNow(recorder, run);
    const passed = visit("agent", 5, {
      judgeVerdicts: [
        { judge: bareRecordOf("tone", ComponentKind.Judge), attempt: 0, passed: true },
      ],
    });
    const praised = runOf([passed], { executionId: "run-2" });
    await recordNow(recorder, praised);
    recorder.recordFeedback(praised, { recordedAt: praised.endedAt, score: -1 });
    await recorder.flush();
    await store.recordFeedbackDelta(
      {
        tenantId: "acme",
        rootExecutionId: "run-3-node",
        bucketStartMs: HOUR,
        bucketWidthMs: 3_600_000,
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        feedbackPositive: 0,
        feedbackNegative: 0,
        judgeHumanDisagreements: 0,
        expiresAt: new Date(HOUR + 86_400_000),
        anomalyReservoirPerBucket: 10,
      },
      {
        tenantId: "acme",
        anomalyId: "anom-drift-node",
        executionId: "run-3-node",
        threadId: "t-1",
        workflow: "support",
        buildId: "b1",
        profile: "base",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        bucketKind: "judge-human-disagreement",
        recordedAt: new Date(HOUR + 60_000),
        expiresAt: new Date(HOUR + 86_400_000),
        primaryNode: "agent",
        spendMicros: 0,
        durationMs: 10,
        structuralSummaryJson: "{}",
        maskedPreviewPayload: null,
      },
    );

    const hotspots = await hotspotsOf(service, {});

    expect(hotspots.map((one) => [one.kind, one.judgeFirstBlocked])).toEqual([
      ["judge-human-drift", true],
      ["tool-spin-hotspot", true],
    ]);
    expect(hotspots[0]?.sampleExecutionIds).toEqual(["run-2", "run-3-node"]);
  });
});
