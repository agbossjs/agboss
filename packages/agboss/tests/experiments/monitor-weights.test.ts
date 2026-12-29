/**
 * #1665: the monitor advances a variant only on what was seen at the weight it has. A variant the operator took all traffic from is
 * never advanced; what an earlier weight showed promotes nothing; and what one look decides is not done to a variant whose weight an
 * operator changed during the look.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ExperimentMonitor } from "../../src/experiments/experiment-monitor.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import { ExperimentMode, PromotionMode } from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import { ms } from "../../src/units/index.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);
const AT = { experimentId: "exp-1", variantId: "a" };

/** The hours from `from` until before `to`, each with `runs` runs, `failed` of them failed. */
const hours = (from: number, to: number, runs: number, failed: number): ObservedHour[] =>
  Array.from({ length: to - from }, (_, at) => ({
    bucketStartMs: START + (from + at) * HOUR,
    totalRuns: runs,
    failedRuns: failed,
    toolSpinRuns: 0,
    guardrailBlockedRuns: 0,
    stalledPauseRuns: 0,
    pauseCohortRuns: runs,
    pausesOpened: 0,
    pausesClosed: 0,
    totalSpendMicros: runs * 10_000,
    durationBuckets: [0, 0, runs],
  }));

function setup() {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const clock = { ms: START };
  const now = () => new Date(clock.ms);
  const released: (string | undefined)[] = [];
  const service = new ExperimentService({
    repository,
    now,
    newId: () => "exp-1",
    monitored: () => Promise.resolve({ monitor: true, runs: true }),
    release: (_experimentId, variantId) => {
      released.push(variantId);
      return Promise.resolve(0);
    },
  });
  const data = new Map<string, ObservedHour[]>();
  /** What an operator does while the monitor reads the variant's hours. */
  const during: { act?: (() => Promise<unknown>) | undefined } = {};
  const monitor = new ExperimentMonitor({
    ...{ repository, service, now, stalledPauseAfter: ms(24 * HOUR) },
    readSpend: () => Promise.resolve(0),
    readHolds: () => Promise.resolve(() => 0),
    readHours: async (_record, arm) => {
      const { act } = during;
      if (arm !== "control") {
        during.act = undefined;
        await act?.();
      }
      return data.get(arm) ?? [];
    },
    hasLiveWorker: () => Promise.resolve(true),
  });
  const create = (promotionMode: PromotionMode, stepsBps?: readonly number[]) =>
    service.create({
      ...{ name: "models", workflow: "support", tenantScope: "*", promotionMode },
      ...{ mode: ExperimentMode.ProfileSplit, control: { profile: "base" } },
      variants: [{ variantId: "a", profile: "a", weightBps: 5_000, stepsBps }],
    });
  const passTo = (hour: number): void => {
    clock.ms = START + hour * HOUR;
  };
  const lookAt = (hour: number) => {
    passTo(hour);
    return monitor.tick();
  };
  const state = async () => {
    const record = await repository.find("exp-1");
    const [one] = record?.variants ?? [];
    return `${String(record?.status)}: ${String(one?.status)} ${String(one?.weightBps)}`;
  };
  return { service, data, during, released, create, passTo, lookAt, state };
}

let w: ReturnType<typeof setup>;
beforeEach(() => {
  w = setup();
});

const { AutoProgressive, ManualGate } = PromotionMode;
const WAYS: readonly (readonly [string, PromotionMode, readonly number[] | undefined])[] = [
  ["promoted", AutoProgressive, undefined],
  ["stepped", AutoProgressive, [6_000, 8_000]],
  ["marked", ManualGate, undefined],
];

describe("a variant the operator gave weight 0 (#1665)", () => {
  it.each(WAYS)(
    "is never %s, whatever its pinned threads still show",
    async (_way, mode, steps) => {
      await w.create(mode, steps);
      w.passTo(20);
      await w.service.reweight("exp-1", { weights: { a: 0 } });
      w.data.set("control", hours(0, 60, 1_000, 20)).set("a", hours(0, 60, 1_000, 20));

      const report = await w.lookAt(61);

      expect(report).toMatchObject({ promoted: [], stepped: [], ready: [], failed: [] });
      expect(await w.state()).toBe("active: active 0");
    },
  );
});

describe("the hours a promotion is weighed on (#1665)", () => {
  it("are those at the weight it has: a variant sound at 50 % and broken since is not promoted at 1 %", async () => {
    await w.create(AutoProgressive);
    w.passTo(240);
    await w.service.reweight("exp-1", { weights: { a: 100 } });
    w.data.set("control", [...hours(0, 240, 200, 10), ...hours(240, 264, 380, 19)]);
    // 10 % against 5 %, on too few runs to be sure of it
    w.data.set("a", [...hours(0, 240, 200, 10), ...hours(240, 264, 20, 2)]);

    const report = await w.lookAt(265);

    expect(report).toMatchObject({ promoted: [], aborted: [] });
    expect(await w.state()).toBe("active: active 100");
  });

  it("begin with the first hour that starts at or after the change of the weight", async () => {
    await w.create(ManualGate);
    // at the very start of an hour: that hour counts, and with it the variant has its 100 runs
    w.passTo(30);
    await w.service.reweight("exp-1", { weights: { a: 100 } });
    const seen = [...hours(0, 30, 2_000, 0), ...hours(30, 54, 2_000, 0)];
    w.data.set("control", seen).set("a", seen);
    expect((await w.lookAt(55)).ready).toEqual([AT]);

    const later = setup();
    await later.create(ManualGate);
    // the change is within hour 30, the only one of the variant's runs since: it is of two weights
    later.passTo(30.5);
    await later.service.reweight("exp-1", { weights: { a: 100 } });
    later.data.set("control", seen).set("a", seen.slice(0, 31));
    expect((await later.lookAt(55)).ready).toEqual([]);
  });

  it("are not those of a rollback: what a variant did at an earlier weight still stops it", async () => {
    await w.create(ManualGate);
    w.passTo(20);
    await w.service.reweight("exp-1", { weights: { a: 100 } });
    w.data.set("control", hours(0, 20, 200, 10)).set("a", hours(0, 20, 200, 40));

    expect((await w.lookAt(21)).aborted).toEqual([{ ...AT, reasons: ["worse", "error"] }]);
  });
});

describe("an operator's change during a look (#1665)", () => {
  beforeEach(() => {
    w.data.set("control", hours(0, 30, 1_000, 20)).set("a", hours(0, 30, 1_000, 20));
  });

  it.each(WAYS)(
    "a variant that would be %s keeps the operator's weight",
    async (_way, mode, steps) => {
      await w.create(mode, steps);
      w.during.act = () => w.service.reweight("exp-1", { weights: { a: 100 } });

      const report = await w.lookAt(31);

      expect(report).toMatchObject({ promoted: [], stepped: [], ready: [], failed: [] });
      expect(await w.state()).toBe("active: active 100");
      // nothing was promoted, so no queued root loses its place
      expect(w.released).toEqual([]);
    },
  );

  it.each([
    ["promoted", AutoProgressive, undefined, "promoted: promoted 10000"],
    ["stepped", AutoProgressive, [6_000, 8_000], "active: active 6000"],
    ["ready", ManualGate, undefined, "active: ready-to-promote 5000"],
  ] as const)("with none it is %s, and the report says so", async (way, mode, steps, state) => {
    await w.create(mode, steps);

    const report = await w.lookAt(31);

    expect(report).toMatchObject({ promoted: [], stepped: [], ready: [], [way]: [AT] });
    expect(await w.state()).toBe(state);
  });
});
