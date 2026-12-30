/** #1609: one pass of the monitor and what it is made of — the reader of the hours, the marks, the watch of the workers, the caps — each at its edges. */
import { describe, expect, it, vi } from "vitest";
import { advanced, type AdvanceService } from "../../src/experiments/advance.js";
import {
  ExperimentMonitor,
  type ExperimentMonitorDeps,
} from "../../src/experiments/experiment-monitor.js";
import {
  capOf,
  EXPERIMENT_BUDGET,
  spendCapOf,
  variantAccount,
  variantAccountOf,
} from "../../src/experiments/experiment-spend.js";
import { ExperimentRouter } from "../../src/experiments/experiment-router.js";
import { emptyReport } from "../../src/experiments/monitor-report.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import { fallenOf, markedRecord } from "../../src/experiments/readiness.js";
import type {
  ExperimentRecord,
  ExperimentVariantRecord,
  StickyPin,
} from "../../src/experiments/record.js";
import { hoursOfRollups, type RollupHour } from "../../src/experiments/rollup-hours.js";
import { RunnableWatch } from "../../src/experiments/runnable-watch.js";
import { allocated, unitOfSubject } from "../../src/experiments/slot-ring.js";
import { overspentOf } from "../../src/experiments/spend-watch.js";
import { ExperimentMode, PromotionMode } from "../../src/experiments/types.js";
import type { VariantVerdict } from "../../src/experiments/verdict.js";
import type { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const HOUR = hours(1);
const CREATED = new Date("2026-01-05T00:00:00.000Z");
const NOW = new Date(CREATED.getTime() + days(2));

const variant = (
  variantId: string,
  over: Partial<ExperimentVariantRecord> = {},
): ExperimentVariantRecord => ({
  ...{ variantId, profile: "economy", weightBps: 1_000, status: "active" },
  ...over,
});
const recordOf = (
  variants: readonly ExperimentVariantRecord[],
  over: Partial<ExperimentRecord> = {},
): ExperimentRecord => ({
  ...{ experimentId: "e-1", name: "models", workflow: "support", tenantScope: "acme" },
  ...{ mode: ExperimentMode.ProfileSplit, control: { profile: "base" }, stickyBy: "thread" },
  ...{ variants, salt: "salt-1", slotMap: allocated("salt-1", {}), status: "active", version: 1 },
  ...{ createdAt: CREATED, updatedAt: CREATED },
  ...over,
});
const idIn = (variantId: string, experimentId = "e-1") => ({ experimentId, variantId });

/** `count` sound hours of `runs` runs each from the start of the experiment. */
const soundHours = (count: number, runs: number): ObservedHour[] =>
  Array.from({ length: count }, (_, at) => ({
    ...{ bucketStartMs: CREATED.getTime() + at * HOUR, totalRuns: runs, failedRuns: 0 },
    ...{ toolSpinRuns: 0, guardrailBlockedRuns: 0, stalledPauseRuns: 0, pauseCohortRuns: runs },
    ...{ pausesOpened: 0, pausesClosed: 0, totalSpendMicros: runs, durationBuckets: [0, 0, runs] },
  }));

function monitorOf(
  records: readonly ExperimentRecord[],
  over: Partial<Pick<ExperimentMonitorDeps, "hasLiveWorker" | "readSpend" | "readHours">> = {},
) {
  const [record] = records;
  const answers = () => Promise.resolve(record ?? recordOf([]));
  const deps = {
    now: () => NOW,
    repository: {
      list: vi.fn<ExperimentMonitorDeps["repository"]["list"]>(() => Promise.resolve(records)),
    },
    service: {
      abortVariant: vi.fn(answers),
      withdrawReady: vi.fn(answers),
      markReady: vi.fn((experimentId: string, variantId: string) => {
        const of = records.find((one) => one.experimentId === experimentId) ?? recordOf([]);
        return Promise.resolve(markedRecord(of, variantId, true));
      }),
      promote: vi.fn(answers),
      step: vi.fn(answers),
    },
    hasLiveWorker: vi.fn(over.hasLiveWorker ?? (() => Promise.resolve(true))),
    isUnavailable: vi.fn(() => Promise.resolve(false)),
    readSpend: vi.fn(over.readSpend ?? (() => Promise.resolve(0))),
    readHours: vi.fn(over.readHours ?? (() => Promise.resolve([]))),
    readHolds: () => Promise.resolve(() => 0),
    stalledPauseAfter: hours(1),
  };
  return { deps, monitor: new ExperimentMonitor(deps) };
}

describe("a pass of the monitor", () => {
  it("reads a page after the last experiment of the one before, and no more once one is not full", async () => {
    const page = Array.from({ length: 100 }, (_, at) =>
      recordOf([], { experimentId: `e-${String(at)}` }),
    );
    const { deps, monitor } = monitorOf([]);
    deps.repository.list.mockResolvedValueOnce(page).mockResolvedValueOnce([recordOf([])]);

    await monitor.tick();

    const asked = { statuses: ["active", "promoted"], limit: 100 };
    expect(deps.repository.list.mock.calls).toEqual([
      [{ ...asked, after: undefined }],
      [{ ...asked, after: page[99] }],
    ]);
  });

  it("looks at nothing of an experiment that is over", async () => {
    const { deps, monitor } = monitorOf([
      recordOf([variant("a")], { endedAt: CREATED, createdAt: new Date(0) }),
    ]);

    expect((await monitor.tick()).stale).toEqual([]);
    expect(deps.readHours).not.toHaveBeenCalled();
  });

  it("of a promoted one asks only whether somebody runs its winner", async () => {
    const winner = variant("a", { status: "promoted", profile: undefined, buildId: "b-1" });
    const loser = variant("b", { status: "aborted-by-operator", buildId: "b-2" });
    const { deps, monitor } = monitorOf([
      recordOf([winner, loser], { status: "promoted", createdAt: new Date(0) }),
    ]);

    // older than any experiment should run, but it is decided
    expect((await monitor.tick()).stale).toEqual([]);
    expect(deps.hasLiveWorker.mock.calls).toEqual([["b-1", idIn("a")]]);
  });

  it("reads no hours of a variant it has just aborted, nor of one that is closed", async () => {
    const { deps, monitor } = monitorOf(
      [
        recordOf(
          [
            variant("offline", { buildId: "b-1" }),
            variant("dear", { maxSpendUsd: 1 }),
            variant("closed", { status: "aborted-by-operator", weightBps: 0 }),
            variant("open"),
          ],
          { guardrails: { targetBuildOfflineGrace: seconds(0) } },
        ),
      ],
      { hasLiveWorker: () => Promise.resolve(false), readSpend: () => Promise.resolve(1) },
    );

    const { aborted } = await monitor.tick();

    expect(aborted).toEqual([
      { ...idIn("offline"), reasons: ["offline_build"] },
      { ...idIn("dear"), reasons: ["spend"] },
    ]);
    const arms = deps.readHours.mock.calls.map(([, arm]) => arm);
    expect(arms).toEqual(["control", "open"]);
  });

  it("reads no hours at all when no variant is left to judge", async () => {
    const closed = variant("a", { status: "aborted-by-operator", weightBps: 0 });
    const { deps, monitor } = monitorOf([recordOf([closed])]);

    await monitor.tick();

    expect(deps.readHours).not.toHaveBeenCalled();
  });

  it("goes on to the next variant after one that control ran beside too little", async () => {
    const { monitor } = monitorOf([recordOf([variant("a"), variant("b")])], {
      readHours: (_record, arm) => Promise.resolve(arm === "control" ? [] : soundHours(24, 50)),
    });

    expect((await monitor.tick()).withoutControl).toEqual([idIn("a"), idIn("b")]);
  });

  it("goes on to the next variant after one that had its weight too short a time", async () => {
    const { monitor } = monitorOf(
      [
        recordOf([
          // what it did at its weight would carry it, but an operator holds it at 0
          variant("held", { weightBps: 0 }),
          variant("fit"),
        ]),
      ],
      { readHours: () => Promise.resolve(soundHours(40, 5_000)) },
    );

    expect((await monitor.tick()).ready).toEqual([idIn("fit")]);
  });
});

describe("a variant fit to promote", () => {
  const auto = { promotionMode: PromotionMode.AutoProgressive };
  const serviceOf = (record: ExperimentRecord) => {
    const answer = () => Promise.resolve(record);
    return { markReady: vi.fn(answer), promote: vi.fn(answer), step: vi.fn(answer) };
  };
  const moved = async (
    before: ExperimentRecord,
    after: ExperimentRecord,
    service: AdvanceService = serviceOf(after),
  ) => {
    const report = emptyReport();
    const [first] = before.variants;
    if (first === undefined) throw new Error("no variant");
    return { isPromoted: await advanced(service, before, first, report), report };
  };

  it("ends the pass over its experiment only when it was promoted", async () => {
    const active = recordOf([variant("a")]);
    const ready = recordOf([variant("a", { status: "ready-to-promote" })]);
    expect(await moved(active, ready)).toMatchObject({
      isPromoted: false,
      report: { ready: [idIn("a")] },
    });
    // it has its mark already
    const service = serviceOf(ready);
    expect(await moved(ready, ready, service)).toMatchObject({
      isPromoted: false,
      report: { ready: [] },
    });
    expect(service.markReady).not.toHaveBeenCalled();

    const stepping = recordOf([variant("a", { stepsBps: [2_000] })], auto);
    const stepped = recordOf([variant("a", { weightBps: 2_000 })], auto);
    expect(await moved(stepping, stepped)).toMatchObject({
      isPromoted: false,
      report: { stepped: [idIn("a")] },
    });

    const last = recordOf([variant("a")], auto);
    expect(await moved(last, last)).toMatchObject({ isPromoted: false, report: { promoted: [] } });
    expect(await moved(last, { ...last, status: "promoted" })).toMatchObject({
      isPromoted: true,
      report: { promoted: [idIn("a")] },
    });
  });

  it("loses its mark when the figures do not carry it, not when it is promoted or rolled back", () => {
    const verdict = (
      kind: VariantVerdict["kind"],
      reasons: VariantVerdict["reasons"] = [],
    ): VariantVerdict => ({ kind, reasons, missingRuns: 0 });
    const marked = (variantId: string) => variant(variantId, { status: "ready-to-promote" });
    const open = [
      ...["promoted", "rolled", "fallen", "unread", "unexplained", "unjudged"].map(marked),
      variant("unmarked"),
    ];
    const verdicts = {
      promoted: verdict("promote", [{ code: "cost", message: "" }]),
      rolled: verdict("rollback", [{ code: "error", message: "" }]),
      fallen: verdict("inconclusive", [{ code: "cost", message: "" }]),
      unread: verdict("inconclusive", [{ code: "holds-unknown", message: "" }]),
      unexplained: verdict("inconclusive"),
      unmarked: verdict("inconclusive", [{ code: "cost", message: "" }]),
    };

    expect(fallenOf(open, verdicts).map((one) => one.variantId)).toEqual(["fallen", "unexplained"]);
  });

  it("is marked only while it is open and unmarked, and the other way round", () => {
    const record = recordOf([
      variant("a"),
      variant("ready", { status: "ready-to-promote" }),
      variant("gone", { status: "aborted-by-guardrail" }),
    ]);

    expect(markedRecord(record, "gone", true)).toBe(record);
    expect(markedRecord(record, "gone", false)).toBe(record);
    expect(markedRecord(record, "ready", true)).toBe(record);
    expect(markedRecord(record, "a", false)).toBe(record);
    expect(markedRecord(record, "a", true).variants[0]?.status).toBe("ready-to-promote");
    expect(markedRecord(record, "ready", false).variants[1]?.status).toBe("active");
  });
});

describe("the watch of who runs a variant", () => {
  it("holds a sight for three minutes, and not a moment longer", async () => {
    const state = { at: 0 };
    const watch = new RunnableWatch({
      now: () => new Date(state.at),
      hasLiveWorker: () => Promise.resolve(false),
    });
    const at = (ms: number) => {
      state.at = ms;
      return watch.reasonAgainst(recordOf([]), variant("a", { buildId: "b-1" }));
    };

    expect(await at(0)).toBeUndefined();
    expect(await at(minutes(3))).toBe("offline_build");
    // nobody knows what was between these two
    expect(await at(minutes(6) + 1)).toBeUndefined();
  });

  it("finds nothing against a variant somebody runs, with no patience at all either", async () => {
    const isUnavailable = vi.fn(() => Promise.resolve(true));
    const watch = new RunnableWatch({
      ...{ now: () => NOW, hasLiveWorker: () => Promise.resolve(true), isUnavailable },
    });
    const record = recordOf([], { guardrails: { targetBuildOfflineGrace: seconds(0) } });

    // a variant of a build names no profile a worker could refuse
    const build = variant("a", { buildId: "b-1", profile: undefined });
    expect(await watch.reasonAgainst(record, build)).toBeUndefined();
    expect(isUnavailable).not.toHaveBeenCalled();
    expect(await watch.reasonAgainst(record, variant("a"))).toBe("profile-unavailable");
  });
});

describe("what a variant spends", () => {
  it("is charged to the account of the variant, and of no other arm", () => {
    expect(EXPERIMENT_BUDGET).toBe("experiment-variant");
    expect(variantAccountOf({ experimentId: "e-1", variantId: "a" })).toEqual(
      variantAccount("e-1", "a"),
    );
    expect(variantAccount("e-1", "a")).toMatchObject({
      budget: { name: "experiment-variant" },
      key: "experiment:e-1:a",
    });
    expect(variantAccountOf({ experimentId: "e-1", variantId: "control" })).toBeUndefined();
    expect(variantAccountOf({ experimentId: "e-1" })).toBeUndefined();
    expect(variantAccountOf({ variantId: "a" })).toBeUndefined();
    expect(variantAccountOf({})).toBeUndefined();
  });

  it("is held by the lower of two caps, and of a shadow by its own budget", () => {
    const { ProfileSplit, ShadowMirror } = ExperimentMode;
    const guardrails = { maxSpendUsdPerVariant: 5 };

    expect(capOf({ guardrails }, { maxSpendUsd: 3 })).toBe(3);
    expect(spendCapOf({ mode: ProfileSplit, guardrails }, {})).toBe(5);
    expect(spendCapOf({ mode: ProfileSplit }, {})).toBeUndefined();
    expect(spendCapOf({ mode: ShadowMirror, guardrails }, { maxSpendUsd: 3 })).toBeUndefined();
  });

  it("is read only of an open variant that has a cap", async () => {
    const readSpend = vi.fn(() => Promise.resolve(9));
    const capped = { maxSpendUsd: 9 };
    const record = recordOf([
      variant("uncapped"),
      variant("closed", { ...capped, status: "aborted-by-guardrail" }),
      variant("gone", capped),
      variant("over", capped),
    ]);

    const over = await overspentOf({ readSpend }, record, new Set(["gone"]), emptyReport());

    expect(over.map((one) => one.variantId)).toEqual(["over"]);
    expect(readSpend.mock.calls).toEqual([["e-1", "over"]]);
  });
});

describe("the hours of an arm", () => {
  const EMPTY = {
    ...{ totalRuns: 0, failedRuns: 0, toolSpinRuns: 0, guardrailBlockedRuns: 0 },
    ...{ stalledPauseRuns: 0, pauseCohortRuns: 0, pausesOpened: 0, pausesClosed: 0 },
    ...{ totalSpendMicros: 0, durationBuckets: [] },
  };
  const bucket = (at: number, totalRuns: number, width = 1): RollupHour => ({
    ...EMPTY,
    ...{ bucketStartMs: at * HOUR, bucketWidthMs: width * HOUR, totalRuns },
  });
  const read = (
    buckets: readonly RollupHour[],
    ended: readonly (readonly [number, number])[],
    mode = ExperimentMode.ProfileSplit,
  ) =>
    hoursOfRollups({
      rollups: { queryBuckets: () => Promise.resolve(buckets) },
      rootQueue: {
        endedOfExperiment: () =>
          Promise.resolve(
            ended.map(([at, count]) => ({ variantId: "a", hourStartMs: at * HOUR, ended: count })),
          ),
      },
      widthMs: HOUR,
    })(recordOf([], { mode }), "a");

  it("that has roots and no rollup is empty but for them", async () => {
    expect(await read([], [[4, 2]])).toEqual([
      { ...EMPTY, bucketStartMs: 4 * HOUR, bucketWidthMs: HOUR, endedRuns: 2 },
    ]);
  });

  it("come oldest first, of a mirror too", async () => {
    const mirrored = await read([bucket(2, 1), bucket(1, 1)], [], ExperimentMode.ShadowMirror);

    expect(mirrored.map((one) => one.bucketStartMs / HOUR)).toEqual([1, 2]);
  });

  it("around a change of the width count each root once, with the period it shares time with", async () => {
    // three hours wide from 3 to 6, five runs in it: the hours beside it, and the ones far off, keep their own
    const observed = await read(
      [bucket(3, 5, 3), bucket(3, 1)],
      [
        [0, 6],
        [2, 9],
        [3, 4],
        [5, 1],
        [6, 7],
        [9, 6],
      ],
    );

    expect(
      observed.map((one) => [
        one.bucketStartMs / HOUR,
        (one.bucketWidthMs ?? 0) / HOUR,
        one.endedRuns,
      ]),
    ).toEqual([
      [0, 1, 6],
      [2, 1, 9],
      [3, 1, 1],
      [3, 3, 4],
      [5, 1, 0],
      [6, 1, 7],
      [9, 1, 6],
    ]);
  });
});

describe("where a root goes", () => {
  const SUBJECT = {
    ...{ workflow: "support", tenantId: "acme", threadId: "t-1", executionId: "x-1" },
    ownerId: "o-1",
  };
  function routerOf(record: ExperimentRecord, kept?: string) {
    const pin = vi.fn((given: StickyPin) =>
      Promise.resolve({ kind: "pinned" as const, pin: given }),
    );
    const findPin = vi.fn((key: object) =>
      Promise.resolve(kept === undefined ? undefined : { ...key, variantId: kept }),
    );
    const list = () => Promise.resolve([record]);
    const repository = asFixture<ExperimentRepository>({ list, pin, findPin });
    return { router: new ExperimentRouter({ repository, now: () => NOW }), pin, findPin };
  }

  it("is kept by its owner, and by its thread when it has none", async () => {
    const { router, pin } = routerOf(recordOf([variant("a")], { stickyBy: "owner" }));

    await router.assign(SUBJECT);
    await router.assign({ ...SUBJECT, ownerId: undefined });

    expect(pin.mock.calls.map(([one]) => [one.kind, one.subjectKey])).toEqual([
      ["owner", "o-1"],
      ["thread", "t-1"],
    ]);
  });

  it("is where it went before, and nothing is written again", async () => {
    const { router, pin } = routerOf(recordOf([variant("a")]), "a");

    expect(await router.assign(SUBJECT)).toMatchObject(idIn("a"));
    expect(pin).not.toHaveBeenCalled();
  });

  it("is mirrored below the rate of a shadow, never at it, and never once the mirror is decided", async () => {
    const unit = unitOfSubject("salt-1", "a", "x-1");
    const mirrored = (weightBps: number, over: Partial<ExperimentRecord> = {}) => {
      const mode = ExperimentMode.ShadowMirror;
      const record = recordOf([variant("a", { weightBps })], { mode, ...over });
      return routerOf(record).router.mirrors(SUBJECT);
    };

    expect(await mirrored(unit)).toEqual([]);
    expect(await mirrored(unit + 1)).toHaveLength(1);
    expect(await mirrored(unit + 1, { status: "promoted" })).toEqual([]);
  });
});
