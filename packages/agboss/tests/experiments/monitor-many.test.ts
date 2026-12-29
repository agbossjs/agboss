/**
 * #1665, review M2, M3, M4, B6: the monitor over many experiments and over a variant's whole way — one that cannot be read stops no
 * other, every active one is judged however many there are, `AutoProgressive` goes step by step, a variant nobody can run is
 * aborted, and missing control data never promotes.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ExperimentMonitor } from "../../src/experiments/experiment-monitor.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import {
  ExperimentMode,
  PromotionMode,
  type CreateExperimentInput,
  type ExperimentVariantSpec,
} from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import { hours as hoursOf } from "../../src/units/index.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);

/** `count` hours from the start with `runs` runs each, `failed` of them failed. */
const hours = (count: number, runs: number, failed: number): ObservedHour[] =>
  Array.from({ length: count }, (_, hour) => ({
    bucketStartMs: START + hour * HOUR,
    totalRuns: runs,
    failedRuns: failed,
    toolSpinRuns: 0,
    guardrailBlockedRuns: 0,
    stalledPauseRuns: 0,
    pauseCohortRuns: runs,
    pausesOpened: 0,
    pausesClosed: 0,
    totalSpendMicros: runs * 10_000,
    durationBuckets: [0, 0, runs, 0, 0, 0, 0, 0, 0],
  }));

const split = (
  variants: readonly ExperimentVariantSpec[],
  over: Partial<CreateExperimentInput> = {},
): CreateExperimentInput => ({
  name: "models",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "base" },
  variants,
  ...over,
});
const a = { variantId: "a", profile: "a", weightBps: 100 };
const b = { variantId: "b", profile: "b", weightBps: 100 };

function setup() {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const clock = { ms: START, ids: 0 };
  const now = () => new Date(clock.ms);
  const service = new ExperimentService({
    ...{
      repository,
      now,
      monitored: () => Promise.resolve({ monitor: true, runs: true }),
    },
    newId: () => `exp-${String((clock.ids += 1))}`,
    release: () => Promise.resolve(0),
  });
  const data = new Map<string, ObservedHour[]>();
  const unreadable = new Set<string>();
  const unavailable = new Set<string>();
  const alive = new Set<string>();
  const spent = new Map<string, number>();
  const held = new Map<string, number>();
  const monitor = new ExperimentMonitor({
    ...{ repository, service, now, stalledPauseAfter: hoursOf(24) },
    readSpend: (experimentId, variantId) => {
      const key = `${experimentId}/${variantId}`;
      return unreadable.has(`${key}/spend`)
        ? Promise.reject(new Error(`cannot read the spend of ${key}`))
        : Promise.resolve(spent.get(key) ?? 0);
    },
    readHolds: () =>
      unreadable.has("holds")
        ? Promise.reject(new Error("cannot read the holds"))
        : Promise.resolve(
            ({ experimentId }, variantId) => held.get(`${experimentId}/${variantId}`) ?? 0,
          ),
    readHours: ({ experimentId }, arm) => {
      const key = `${experimentId}/${arm}`;
      return unreadable.has(key)
        ? Promise.reject(new Error(`cannot read ${key}`))
        : Promise.resolve(data.get(key) ?? data.get(arm) ?? []);
    },
    hasLiveWorker: (buildId) => Promise.resolve(alive.has(buildId)),
    isUnavailable: (experimentId, { variantId }) =>
      Promise.resolve(unavailable.has(`${experimentId}/${variantId}`)),
  });
  const stateOf = async (experimentId = "exp-1") => {
    const record = await repository.find(experimentId);
    return [
      record?.status,
      ...(record?.variants ?? []).map(
        (one) => `${one.variantId} ${one.status} ${String(one.weightBps)}`,
      ),
    ];
  };
  return {
    repository,
    service,
    monitor,
    clock,
    data,
    unreadable,
    unavailable,
    alive,
    spent,
    held,
    stateOf,
  };
}

let w: ReturnType<typeof setup>;
beforeEach(() => {
  w = setup();
  w.data.set("control", hours(24, 2_000, 40));
  w.data.set("a", hours(24, 2_000, 40));
  w.data.set("b", hours(24, 2_000, 1_200));
});

describe("many experiments (review M2)", () => {
  it("one whose control cannot be read is reported and stops no other", async () => {
    await w.service.create(split([a]));
    await w.service.create(split([b]));
    w.unreadable.add("exp-1/control");
    w.clock.ms += 2 * HOUR;

    const report = await w.monitor.tick();

    expect(report.failed).toEqual([
      { experimentId: "exp-1", message: "cannot read exp-1/control" },
    ]);
    expect(report.aborted.map((one) => one.experimentId)).toEqual(["exp-2"]);
  });

  it("an hour is judged a quarter of an hour after its end, once a run counted late is in", async () => {
    await w.service.create(split([b]));
    w.data.set("control", hours(1, 2_000, 40));
    w.data.set("b", hours(1, 2_000, 400)); // worse than control, far from failing on its own account

    w.clock.ms = START + HOUR + 15 * 60_000 - 1;
    expect((await w.monitor.tick()).aborted).toEqual([]);
    w.clock.ms += 1;

    expect((await w.monitor.tick()).aborted.map((one) => one.variantId)).toEqual(["b"]);
  });

  it("a variant that cannot be read stops no sibling", async () => {
    await w.service.create(split([a, b]));
    w.unreadable.add("exp-1/a");
    w.clock.ms += 2 * HOUR;

    const report = await w.monitor.tick();

    expect(report.failed).toEqual([
      { experimentId: "exp-1", variantId: "a", message: "cannot read exp-1/a" },
    ]);
    expect(await w.stateOf()).toEqual(["active", "a active 100", "b aborted-by-guardrail 0"]);
  });

  it("an experiment that cannot be changed is reported and stops no other", async () => {
    await w.service.create(split([b]));
    await w.service.create(split([b]));
    const failing = new ExperimentMonitor({
      repository: w.repository,
      service: {
        abortVariant: (experimentId, ...rest) =>
          experimentId === "exp-1"
            ? Promise.reject(new Error("the store is down"))
            : w.service.abortVariant(experimentId, ...rest),
        markReady: () => Promise.reject(new Error("unused")),
        withdrawReady: () => Promise.reject(new Error("unused")),
        promote: () => Promise.reject(new Error("unused")),
        step: () => Promise.reject(new Error("unused")),
      },
      now: () => new Date(w.clock.ms),
      stalledPauseAfter: hoursOf(24),
      readSpend: () => Promise.resolve(0),
      readHolds: () => Promise.resolve(() => 0),
      readHours: (_, arm) => Promise.resolve(w.data.get(arm) ?? []),
      hasLiveWorker: () => Promise.resolve(true),
    });
    w.clock.ms += 2 * HOUR;

    const report = await failing.tick();

    expect(report.failed).toEqual([{ experimentId: "exp-1", message: "the store is down" }]);
    expect((await w.stateOf("exp-2"))[0]).toBe("aborted");
  });

  it("every active experiment is judged, however many there are", async () => {
    for (let at = 0; at < 230; at += 1) await w.service.create(split([b]));
    w.clock.ms += 2 * HOUR;

    const report = await w.monitor.tick();

    expect(new Set(report.aborted.map((one) => one.experimentId)).size).toBe(230);
  });
});

describe("AutoProgressive goes through stepsBps (review M3)", () => {
  const stepping = split([{ ...a, stepsBps: [500, 2_000] }], {
    promotionMode: PromotionMode.AutoProgressive,
    criteria: { minObservationWindow: hoursOf(24) },
  });

  it("a step a window, each on what was seen at the weight before it, and the promotion after the last", async () => {
    w.data.set("control", hours(24 * 5, 2_000, 40));
    w.data.set("a", hours(24 * 5, 2_000, 40));
    await w.service.create(stepping);
    const seen: string[] = [];
    for (let hour = 1; hour <= 24 * 4; hour += 1) {
      w.clock.ms = START + hour * HOUR;
      const { stepped, promoted } = await w.monitor.tick();
      if (stepped.length + promoted.length > 0)
        seen.push(`${String(hour)} ${(await w.stateOf()).join(" ")}`);
    }

    expect(seen).toEqual([
      "24 active a active 500",
      "48 active a active 2000",
      "72 promoted a promoted 10000",
    ]);
  });

  it("two instances that look at once make one step", async () => {
    await w.service.create(stepping);
    w.clock.ms += 25 * HOUR;

    await Promise.all([w.monitor.tick(), w.monitor.tick()]);

    expect(await w.stateOf()).toEqual(["active", "a active 500"]);
  });

  it("a variant that turns bad between two steps is rolled back, never stepped", async () => {
    await w.service.create(stepping);
    w.clock.ms += 25 * HOUR;
    await w.monitor.tick();
    w.data.set("a", [...hours(24, 2_000, 40), ...hours(30, 2_000, 900).slice(24)]);
    w.data.set("control", hours(30, 2_000, 40));
    w.clock.ms = START + 31 * HOUR;

    const report = await w.monitor.tick();

    expect(report.stepped).toEqual([]);
    expect(await w.stateOf()).toEqual(["aborted", "a aborted-by-guardrail 0"]);
  });

  it("ManualGate: the mark is taken back at the first look whose figures do not carry it, and set again when they do", async () => {
    await w.service.create(split([a]));
    w.clock.ms += 25 * HOUR;
    await w.monitor.tick();
    expect(await w.stateOf()).toEqual(["active", "a ready-to-promote 100"]);

    // no worse than control, and twice as dear
    const fine = w.data.get("a") ?? [];
    w.data.set(
      "a",
      fine.map((hour) => ({ ...hour, totalSpendMicros: 2 * hour.totalSpendMicros })),
    );
    expect(await w.monitor.tick()).toMatchObject({
      ...{ aborted: [], ready: [], withdrawn: [{ experimentId: "exp-1", variantId: "a" }] },
    });
    expect(await w.stateOf()).toEqual(["active", "a active 100"]);
    expect((await w.monitor.tick()).withdrawn).toEqual([]);

    w.data.set("a", fine);
    expect((await w.monitor.tick()).ready).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
    // what cannot be read says nothing: the mark stays until it can
    w.unreadable.add("exp-1/a");
    expect((await w.monitor.tick()).withdrawn).toEqual([]);
    expect(await w.stateOf()).toEqual(["active", "a ready-to-promote 100"]);
  });

  it("holds that cannot be read are reported, stop no rollback and every promotion", async () => {
    await w.service.create(split([a, b]));
    w.unreadable.add("holds");
    w.clock.ms += 30 * HOUR;

    const report = await w.monitor.tick();

    expect(report.failed).toEqual([{ experimentId: "exp-1", message: "cannot read the holds" }]);
    expect(report.aborted.map((one) => one.variantId)).toEqual(["b"]);
    expect(report.ready).toEqual([]);
    w.unreadable.clear();
    expect((await w.monitor.tick()).ready).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
  });

  it("ManualGate: a mark stays while the holds cannot be read, unless the figures themselves do not carry it", async () => {
    await w.service.create(split([a]));
    w.clock.ms += 25 * HOUR;
    await w.monitor.tick();
    w.unreadable.add("holds");

    expect((await w.monitor.tick()).withdrawn).toEqual([]);
    expect(await w.stateOf()).toEqual(["active", "a ready-to-promote 100"]);

    const fine = w.data.get("a") ?? [];
    w.data.set(
      "a",
      fine.map((hour) => ({ ...hour, totalSpendMicros: 2 * hour.totalSpendMicros })),
    );
    expect((await w.monitor.tick()).withdrawn).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
  });

  it("ManualGate: a new weight has to earn the mark again", async () => {
    await w.service.create(split([a]));
    w.clock.ms += 25 * HOUR;
    await w.monitor.tick();
    expect(await w.stateOf()).toEqual(["active", "a ready-to-promote 100"]);

    await w.service.reweight("exp-1", { weights: { a: 1_000 } });

    expect(await w.stateOf()).toEqual(["active", "a active 1000"]);
    w.data.set("control", hours(48, 2_000, 40)).set("a", hours(48, 2_000, 40));
    w.clock.ms += 23 * HOUR;
    expect((await w.monitor.tick()).ready).toEqual([]);
    w.clock.ms += HOUR;
    expect((await w.monitor.tick()).ready).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
  });
});

describe("what nobody can run (review B6)", () => {
  it("a profile no worker can build is given up after the grace, its siblings run on", async () => {
    await w.service.create(split([a, { ...b, variantId: "c" }]));
    w.unavailable.add("exp-1/a");

    expect((await w.monitor.tick()).aborted).toEqual([]);
    w.clock.ms = START + 59_999;
    expect((await w.monitor.tick()).aborted).toEqual([]);
    w.clock.ms += 1;
    expect((await w.monitor.tick()).aborted).toEqual([
      { experimentId: "exp-1", variantId: "a", reasons: ["profile-unavailable"] },
    ]);
    expect(await w.stateOf()).toEqual(["active", "a aborted-by-guardrail 0", "c active 100"]);
  });

  it("the grace is counted again when somebody could at one look, or when nobody looked for a while", async () => {
    await w.service.create(split([a]));
    w.unavailable.add("exp-1/a");
    const after = async (ms: number) => {
      w.clock.ms += ms;
      return (await w.monitor.tick()).aborted.length;
    };
    expect(await after(0)).toBe(0);
    w.unavailable.clear();
    expect(await after(30_000)).toBe(0);
    w.unavailable.add("exp-1/a");
    expect(await after(30_000)).toBe(0);
    expect(await after(59_999)).toBe(0);

    // another instance had the monitoring meanwhile: what this one saw last says nothing of the time between
    expect(await after(180_001)).toBe(0);
    expect(await after(59_999)).toBe(0);
    expect(await after(1)).toBe(1);
  });

  it("a winner that serves gives everything back to control when its build has no worker left", async () => {
    w.alive.add("v2");
    await w.service.create(
      split([{ variantId: "v2", buildId: "v2", weightBps: 100 }], {
        mode: ExperimentMode.BuildSplit,
        control: { buildId: "v1" },
      }),
    );
    await w.service.promote("exp-1", "v2");
    w.data.set("v2", hours(24, 200, 200));
    await w.monitor.tick();
    expect((await w.stateOf())[0]).toBe("promoted");

    w.alive.delete("v2");
    await w.monitor.tick();
    w.clock.ms += 60_000;
    const report = await w.monitor.tick();

    expect(report.aborted[0]?.reasons).toEqual(["offline_build"]);
    expect(await w.stateOf()).toEqual(["aborted", "v2 aborted-by-guardrail 0"]);
  });
});

describe("no control data (review M4)", () => {
  it("is reported, promotes nothing, and a variant that fails every run is still rolled back", async () => {
    w.data.set("control", []);
    await w.service.create(split([a, b], { promotionMode: PromotionMode.AutoProgressive }));
    w.data.set("b", hours(24, 200, 200));
    w.clock.ms += 30 * HOUR;

    const report = await w.monitor.tick();

    expect(report.withoutControl).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
    expect(report.aborted).toEqual([
      { experimentId: "exp-1", variantId: "b", reasons: ["absolute_failure"] },
    ]);
    expect([report.promoted, report.stepped]).toEqual([[], []]);
  });

  it("a variant that ended still counts among those the error is split over", async () => {
    // enough to promote one variant alone, too little when it is one of two
    w.data.set("control", hours(24, 250, 5));
    w.data.set("a", hours(24, 250, 5));
    await w.service.create(split([a]));
    await w.service.create(split([a, b]));
    await w.service.abortVariant("exp-2", "b", "operator");
    w.clock.ms += 30 * HOUR;

    expect((await w.monitor.tick()).ready).toEqual([{ experimentId: "exp-1", variantId: "a" }]);
  });
});

describe("the spend cap is the ledger's (#1665)", () => {
  const capped = { ...a, maxSpendUsd: 5 };

  it("aborts at the cap, by the lower of the two, before any rollup is there", async () => {
    w.data.clear();
    await w.service.create(split([capped, b], { guardrails: { maxSpendUsdPerVariant: 8 } }));
    w.spent.set("exp-1/a", 4.99).set("exp-1/b", 7.99);
    expect((await w.monitor.tick()).aborted).toEqual([]);
    w.spent.set("exp-1/a", 5);
    expect((await w.monitor.tick()).aborted).toEqual([
      { experimentId: "exp-1", variantId: "a", reasons: ["spend"] },
    ]);
    w.spent.set("exp-1/b", 8);
    expect((await w.monitor.tick()).aborted.map((one) => one.variantId)).toEqual(["b"]);
  });

  it("holds while no rollup can be read, and a rollup's own spend never fires it", async () => {
    await w.service.create(split([capped]));
    // the rollups say 480 USD, the ledger nothing: only the ledger counts
    expect((await w.monitor.tick()).aborted).toEqual([]);
    w.unreadable.add("exp-1/control").add("exp-1/a");
    w.spent.set("exp-1/a", 6);
    expect((await w.monitor.tick()).aborted.map((one) => one.reasons)).toEqual([["spend"]]);
  });

  it("a ledger that does not answer is reported, never taken for nothing spent", async () => {
    await w.service.create(split([capped]));
    w.unreadable.add("exp-1/a/spend");
    const report = await w.monitor.tick();
    expect(report.failed).toEqual([
      { experimentId: "exp-1", variantId: "a", message: "cannot read the spend of exp-1/a" },
    ]);
  });
});

describe("late and lost rollups (#1665)", () => {
  /** `count` hours in which the queue saw `ended` roots end and the rollups count `runs`. */
  const seen = (count: number, runs: number, ended: number): ObservedHour[] =>
    hours(count, runs, Math.round(runs * 0.02)).map((hour) => ({ ...hour, endedRuns: ended }));

  it("a variant whose missing runs could have failed is not promoted; it is once they are counted", async () => {
    await w.service.create(split([a], { promotionMode: PromotionMode.AutoProgressive }));
    w.data.set("control", seen(24, 2_000, 2_000)).set("a", seen(24, 1_500, 2_000));
    w.clock.ms += 30 * HOUR;

    const report = await w.monitor.tick();
    expect(report.unknown).toEqual([
      { experimentId: "exp-1", variantId: "a", missingRuns: 24 * 500 },
    ]);
    expect(report.promoted).toEqual([]);
    expect(report.aborted).toEqual([]);

    w.data.set("a", seen(24, 2_000, 2_000));
    const later = await w.monitor.tick();
    expect(later.unknown).toEqual([]);
    expect(later.promoted.map((one) => one.variantId)).toEqual(["a"]);
  });

  it("no rollup at all promotes nothing", async () => {
    await w.service.create(split([a]));
    w.data.set("a", seen(24, 0, 2_000));
    w.clock.ms += 30 * HOUR;
    const report = await w.monitor.tick();
    expect(report.unknown[0]?.missingRuns).toBe(48_000);
    expect(report.ready).toEqual([]);
  });

  it("an execution the framework holds rolls its variant back alone, at once", async () => {
    w.data.clear();
    await w.service.create(split([a, b]));
    w.held.set("exp-1/a", 1);
    expect((await w.monitor.tick()).aborted).toEqual([
      { experimentId: "exp-1", variantId: "a", reasons: ["holds"] },
    ]);
  });
});
