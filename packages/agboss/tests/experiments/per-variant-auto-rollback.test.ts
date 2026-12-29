/**
 * #1665 AC4: the monitor rolls back only the variant that crosses a guardrail — `v2-bad` — releases only its queued roots and leaves
 * `v3-good` (a 4 s cold start in its queue wait) running; a build with no live worker past the grace is aborted too; a verdict to
 * promote marks the variant ready (`ManualGate`) or promotes it (`AutoProgressive`).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ExperimentMonitor } from "../../src/experiments/experiment-monitor.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { emptyReport } from "../../src/experiments/monitor-report.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import {
  ExperimentMode,
  PromotionMode,
  type CreateExperimentInput,
} from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import { hours as hoursOf, seconds } from "../../src/units/index.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);

const hours = (runs: number, over: Partial<ObservedHour> = {}): ObservedHour[] =>
  Array.from({ length: 24 }, (_, hour) => ({
    bucketStartMs: START + hour * HOUR,
    totalRuns: runs,
    failedRuns: Math.round(runs * 0.05),
    toolSpinRuns: 0,
    guardrailBlockedRuns: 0,
    stalledPauseRuns: 0,
    pauseCohortRuns: runs,
    pausesOpened: 0,
    pausesClosed: 0,
    totalSpendMicros: runs * 10_000,
    durationBuckets: [0, 0, runs, 0, 0, 0, 0, 0, 0],
    ...over,
  }));

const builds = (promotionMode?: PromotionMode): CreateExperimentInput => ({
  name: "builds",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.BuildSplit,
  control: { buildId: "v1" },
  promotionMode,
  variants: [
    { variantId: "v2-bad", buildId: "v2", weightBps: 1_000 },
    { variantId: "v3-good", buildId: "v3", weightBps: 500 },
  ],
});

interface World {
  readonly monitor: ExperimentMonitor;
  readonly service: ExperimentService;
  readonly repository: InMemoryExperimentRepository;
  readonly released: [string, string | undefined][];
  readonly data: Map<string, ObservedHour[]>;
  readonly alive: Set<string>;
  clock: { ms: number };
}

function setup(): World {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const released: [string, string | undefined][] = [];
  const clock = { ms: START };
  const service = new ExperimentService({
    repository,
    now: () => new Date(clock.ms),
    newId: () => "exp-1",
    newSalt: () => "salt",
    monitored: () => Promise.resolve({ monitor: true, runs: true }),
    release: (experimentId, variantId) => {
      released.push([experimentId, variantId]);
      return Promise.resolve(0);
    },
  });
  const data = new Map<string, ObservedHour[]>([
    ["control", hours(2_000)],
    ["v2-bad", hours(2_000, { failedRuns: 400 })],
    ["v3-good", hours(2_000)],
  ]);
  const alive = new Set(["v1", "v2", "v3"]);
  const monitor = new ExperimentMonitor({
    repository,
    service,
    now: () => new Date(clock.ms),
    stalledPauseAfter: hoursOf(24),
    readSpend: () => Promise.resolve(0),
    readHolds: () => Promise.resolve(() => 0),
    readHours: (_record, arm) => Promise.resolve(data.get(arm) ?? []),
    hasLiveWorker: (buildId) => Promise.resolve(alive.has(buildId)),
  });
  return { monitor, service, repository, released, data, alive, clock };
}

/** Creates the experiment at the start of the data, then lets 30 hours pass. */
const create = async (world: World, input: CreateExperimentInput): Promise<void> => {
  world.clock.ms = START;
  await world.service.create(input);
  world.clock.ms = START + 30 * HOUR;
};

const statusOf = async (world: World) =>
  Object.fromEntries(
    ((await world.repository.find("exp-1"))?.variants ?? []).map((variant) => [
      variant.variantId,
      variant.status,
    ]),
  );

let w: World;
beforeEach(() => {
  w = setup();
});

describe("tick (#1665 AC4)", () => {
  it("rolls v2-bad back alone and releases only its roots; v3-good, with a cold start in its queue wait, keeps running", async () => {
    await create(w, builds());
    w.data.set(
      "v3-good",
      hours(2_000, { queueWaitBuckets: [0, 0, 0, 0, 0, 2_000, 0, 0, 0] } as Partial<ObservedHour>),
    );

    const report = await w.monitor.tick();

    expect(await statusOf(w)).toEqual({
      "v2-bad": "aborted-by-guardrail",
      "v3-good": "ready-to-promote",
    });
    expect(w.released).toEqual([["exp-1", "v2-bad"]]);
    expect(report.aborted).toEqual([
      { experimentId: "exp-1", variantId: "v2-bad", reasons: ["worse", "error"] },
    ]);
  });

  it("does nothing while the verdicts say collecting", async () => {
    await create(w, builds());
    w.data.set("v2-bad", hours(2_000));
    w.clock.ms = START + 2 * HOUR;

    const report = await w.monitor.tick();

    expect(report).toEqual(emptyReport());
    expect(await statusOf(w)).toEqual({ "v2-bad": "active", "v3-good": "active" });
  });

  it("a build with no live worker past targetBuildOfflineGrace is aborted, not before; a worker back in time resets it", async () => {
    await create(w, { ...builds(), guardrails: { targetBuildOfflineGrace: seconds(60) } });
    w.data.set("v2-bad", hours(2_000));
    w.clock.ms = START + 2 * HOUR;
    w.alive.delete("v3");

    await w.monitor.tick();
    w.clock.ms += 59_000;
    await w.monitor.tick();
    expect((await statusOf(w))["v3-good"]).toBe("active");

    w.alive.add("v3");
    w.clock.ms += 1_000;
    await w.monitor.tick();
    w.alive.delete("v3");
    w.clock.ms += 59_000;
    await w.monitor.tick();
    expect((await statusOf(w))["v3-good"]).toBe("active");

    w.clock.ms += 61_000;
    const report = await w.monitor.tick();
    expect(await statusOf(w)).toMatchObject({ "v3-good": "aborted-by-guardrail" });
    expect(report.aborted).toEqual([
      { experimentId: "exp-1", variantId: "v3-good", reasons: ["offline_build"] },
    ]);
    expect(w.released).toEqual([["exp-1", "v3-good"]]);
  });

  it("a promote verdict marks the variant ready under ManualGate and promotes it under AutoProgressive", async () => {
    await create(w, builds());
    w.data.set("v2-bad", hours(2_000));
    const manual = await w.monitor.tick();
    expect(manual.ready).toEqual([
      { experimentId: "exp-1", variantId: "v2-bad" },
      { experimentId: "exp-1", variantId: "v3-good" },
    ]);
    expect(await statusOf(w)).toEqual({
      "v2-bad": "ready-to-promote",
      "v3-good": "ready-to-promote",
    });
    // a ready variant is not marked again
    expect((await w.monitor.tick()).ready).toEqual([]);

    const auto = setup();
    await create(auto, builds(PromotionMode.AutoProgressive));
    auto.data.set("v2-bad", hours(2_000));
    const report = await auto.monitor.tick();
    expect(report.promoted).toEqual([{ experimentId: "exp-1", variantId: "v2-bad" }]);
    expect((await auto.repository.find("exp-1"))?.status).toBe("promoted");
  });

  it("a shadow mirror's variant is rolled back by its guardrails but never promoted", async () => {
    await create(w, {
      ...builds(),
      mode: ExperimentMode.ShadowMirror,
      control: { buildId: "v1" },
    });
    w.data.set("v2-bad", hours(2_000));

    const report = await w.monitor.tick();

    expect(report.ready).toEqual([]);
    expect(report.promoted).toEqual([]);
    expect(await statusOf(w)).toEqual({ "v2-bad": "active", "v3-good": "active" });
  });

  it("an experiment past maxDuration is reported stale and is not ended", async () => {
    await create(w, { ...builds(), maxDuration: seconds(1) });
    w.data.set("v2-bad", hours(2_000));

    const report = await w.monitor.tick();

    expect(report).toMatchObject({ stale: ["exp-1"] });
  });
});
