/** #1665: what the two experiment stores do beyond the contract — erase a subject's pins, read a stored document back, refuse an unreadable one. */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExperimentMode, PromotionMode } from "../../src/experiments/types.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import { isSqliteImplementation } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExperimentRepository } from "../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
import { experimentOf, pinnedIn, pinOf } from "../../src/testing/contracts/experiment-data.js";
import { ms } from "../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const NO_KEYS = () => Promise.resolve({ roots: [], threads: [] });
const erasing = (scope: ErasureScope) => ({ scope, keys: NO_KEYS });

const inMemory = () => new InMemoryExperimentRepository(new InMemoryDatabase());
const sqlite = () => new SqliteExperimentRepository(connectionTo(temporarySqlitePath()));

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("the experiment store on %s: an erasure (#1665)", (_name, make) => {
  async function planted() {
    const store = make();
    await store.create(experimentOf("exp-1"));
    await pinnedIn(store, pinOf("th1", "v1", { ownerId: "u1" }));
    await pinnedIn(store, pinOf("th2", "v1", { ownerId: "u2" }));
    await pinnedIn(store, pinOf("u1", "v1", { kind: "owner", ownerId: "u1", threadId: undefined }));
    await pinnedIn(store, pinOf("acme", "v1", { kind: "tenant", threadId: undefined }));
    await pinnedIn(store, pinOf("th1", "v1", { tenantId: "beta", ownerId: "u1" }));
    return store;
  }
  it("an owner's erasure takes the pins that name the owner, in any thread, and nothing else", async () => {
    const store = await planted();

    const report = await store.eraseData(
      erasing({ kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u1" }),
    );

    expect(report.erased.agboss_experiment_sticky_pins).toBe(2);
    expect(await store.findPin(pinOf("th1"))).toBeUndefined();
    expect(await store.findPin(pinOf("u1", "v1", { kind: "owner" }))).toBeUndefined();
    expect(await store.findPin(pinOf("th2"))).toBeDefined();
    expect(await store.findPin(pinOf("acme", "v1", { kind: "tenant" }))).toBeDefined();
    expect(await store.findPin(pinOf("th1", "v1", { tenantId: "beta" }))).toBeDefined();
    expect(await store.find("exp-1")).toBeDefined();
  });

  it("a thread's erasure takes the pins of that thread only", async () => {
    const store = await planted();

    const report = await store.eraseData(
      erasing({ kind: ErasureKind.Thread, tenantId: "acme", threadId: "th2" }),
    );

    expect(report.erased.agboss_experiment_sticky_pins).toBe(1);
    expect(await store.findPin(pinOf("th2"))).toBeUndefined();
    expect(await store.findPin(pinOf("th1"))).toBeDefined();
  });

  it("a tenant's erasure takes every pin of the tenant — the tenant-wide ones too — and no other tenant's, and keeps the experiments", async () => {
    const store = await planted();

    const report = await store.eraseData(erasing({ kind: ErasureKind.Tenant, tenantId: "acme" }));

    expect(report.erased.agboss_experiment_sticky_pins).toBe(4);
    expect(await store.findPin(pinOf("acme", "v1", { kind: "tenant" }))).toBeUndefined();
    expect(await store.findPin(pinOf("th1", "v1", { tenantId: "beta" }))).toBeDefined();
    expect(await store.find("exp-1")).toBeDefined();
  });
});

describe("the SQLite experiment store (#1665)", () => {
  it("is a SQLite implementation, which the file's connection serves", () => {
    expect(isSqliteImplementation(sqlite())).toBe(true);
  });

  it("reads a document back with every field it was written with, durations as milliseconds", async () => {
    const store = sqlite();
    const record = experimentOf("exp-full", {
      mode: ExperimentMode.BuildSplit,
      stickyBy: "owner",
      control: { buildId: "v1" },
      variants: [
        {
          variantId: "v2",
          buildId: "v2",
          weightBps: 150,
          stepsBps: [50, 150],
          maxSpendUsd: 2.5,
          status: "ready-to-promote",
        },
      ],
      promotionMode: PromotionMode.AutoProgressive,
      maxConcurrentShadows: 3,
      maxDuration: ms(86_400_000),
      guardrails: {
        maxSpendUsdPerVariant: 5,
        guardrailMinRuns: 20,
        maxHoldCount: 0,
        maxErrorRateDelta: 0.05,
        grossErrorRateDelta: 0.3,
        maxFailedRunRate: 0.6,
        maxSpinRateDelta: 0.05,
        maxGuardrailBlockDelta: 0.1,
        maxStalledPauseDelta: 0.1,
        maxP95ExecutionLatencyFactor: 2,
        targetBuildOfflineGrace: ms(60_000),
      },
      criteria: {
        minRunsPerVariant: 100,
        minObservationWindow: ms(1_000),
        maturityLag: ms(3_600_000),
        objective: "pareto",
        nonInferiorityMargin: 0.01,
        maxCostIncreaseRatio: 0.1,
      },
      status: "promoted",
      endedAt: new Date("2026-01-06T00:00:00.000Z"),
      expiresAt: new Date("2026-02-05T00:00:00.000Z"),
    });

    await store.create(record);

    expect(await store.find("exp-full")).toEqual(record);
  });

  it("an unreadable document is StoreError.UnreadableRecord, never a half record", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const store = new SqliteExperimentRepository(connection);
    await store.create(experimentOf("exp-1"));
    connection.database
      .prepare("UPDATE agboss_experiments SET doc = ? WHERE experiment_id = ?")
      .run(JSON.stringify({ experimentId: "exp-1" }), "exp-1");

    await expect(store.find("exp-1")).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
    await expect(store.list({ limit: 5 })).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("lists in the order of the creation instants, not of the ids", async () => {
    const store = sqlite();
    await store.create(experimentOf("exp-z", {}, 0));
    await store.create(experimentOf("exp-a", {}, 5));

    expect((await store.list({ limit: 5 })).map((record) => record.experimentId)).toEqual([
      "exp-z",
      "exp-a",
    ]);
  });
});
