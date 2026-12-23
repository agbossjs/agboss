/** #1664: the read side of the rollups: a summary, the samples, one sample's structure — all at $0, none with text. */
import { describe, expect, it } from "vitest";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { ReflectionService } from "../../src/reflection/service.js";
import { errorOf, runOf, SETTINGS, visit } from "./run-facts.js";

const HOUR = Date.UTC(2026, 11, 23, 10);

function world() {
  const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  const recorder = new ReflectionRecorder(store, SETTINGS, { warn: () => undefined });
  return { store, recorder, service: new ReflectionService(store) };
}

describe("ReflectionService.summarize (#1664)", () => {
  it("adds the buckets of the window into totals and per workflow, with p50 and p95 of the durations", async () => {
    const { recorder, service } = world();
    await recorder.recordEnded(
      runOf([visit("triage", 100, { tokens: [10, 2, 4], usd: 0.5 })], { durationMs: 100 }),
    );
    await recorder.recordEnded(
      runOf([visit("triage", 3000)], {
        executionId: "run-2",
        durationMs: 3000,
        status: ExecutionHistoryStatus.Failed,
        error: errorOf("model.timeout"),
      }),
    );
    await recorder.recordEnded(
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
    expect(support?.durationMs).toEqual({ p50: 200, p95: 5000 });
    expect(support?.nodes["triage"]).toMatchObject({
      visits: 2,
      latencyMs: { p50: 200, p95: 5000 },
    });
    expect(summary.errorCodeCounts).toEqual({ "model.timeout": 1 });
  });

  it("leaves a canary slice and a shadow run out unless asked, and names the window", async () => {
    const { recorder, service } = world();
    await recorder.recordEnded(runOf([visit("a", 1)]));
    await recorder.recordEnded(
      runOf([visit("a", 1)], { executionId: "r2", experimentId: "exp-1", variantId: "b" }),
    );
    await recorder.recordEnded(runOf([visit("a", 1)], { executionId: "r3", isShadowDryRun: true }));

    expect((await service.summarize({ tenantId: "acme" })).totals.totalRuns).toBe(1);
    expect(
      (await service.summarize({ tenantId: "acme", includeCanaries: true })).totals.totalRuns,
    ).toBe(3);
    expect(
      (await service.summarize({ tenantId: "acme", includeCanaries: true, experimentId: "exp-1" }))
        .totals.totalRuns,
    ).toBe(1);
    expect(
      await service.summarize({ tenantId: "acme", sinceMs: HOUR, untilMs: HOUR + 1 }),
    ).toMatchObject({
      window: { sinceMs: HOUR, untilMs: HOUR + 1 },
      scope: "primary",
    });
  });

  it("summarizes nothing as zeros, with no percentile", async () => {
    const summary = await world().service.summarize({ tenantId: "acme" });

    expect(summary.totals.totalRuns).toBe(0);
    expect(summary.workflows).toEqual([]);
    expect(summary.durationMs).toEqual({});
  });

  it("filters by workflow and build", async () => {
    const { recorder, service } = world();
    await recorder.recordEnded(runOf([visit("a", 1)]));
    await recorder.recordEnded(runOf([visit("a", 1)], { executionId: "r2", buildId: "build-2" }));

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
    await w.recorder.recordEnded(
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
});
