/** #1665 AC4, AC5: the verdict of each variant against control — per-variant rollback reasons, the cold-start immunity, collecting, promote, stale. */
import { describe, expect, it } from "vitest";
import {
  evaluateVariants,
  isStale,
  type EvaluationInput,
} from "../../src/experiments/evaluator.js";
import { strataOf, type ObservedHour } from "../../src/experiments/observation.js";
import { LAST, latencyOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import { hours as hoursOf, minutes, ms } from "../../src/units/index.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);

/** `count` hours from `START` of `runs` runs each: `over` is what differs from a clean run. */
const arm = (
  count: number,
  runs: number,
  over: Partial<ObservedHour> | ((hour: number) => Partial<ObservedHour>) = {},
): ObservedHour[] =>
  Array.from({ length: count }, (_, hour) => ({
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
    // all runs between 200 and 500 ms
    durationBuckets: [0, 0, runs, 0, 0, 0, 0, 0, 0],
    ...(typeof over === "function" ? over(hour) : over),
  }));

const input = (
  variants: EvaluationInput["variants"],
  over: Partial<EvaluationInput> = {},
): EvaluationInput => ({
  nowMs: START + 30 * HOUR,
  startedAtMs: START,
  guardrails: {},
  criteria: {},
  control: arm(24, 200),
  variants,
  ...over,
});

describe("evaluateVariants: a guardrail rolls one variant back (#1665 AC4)", () => {
  it("v2-bad's errors roll v2-bad back alone while v3-good, with a 4 s cold start in its queue wait, is not touched", () => {
    const verdicts = evaluateVariants(
      input({
        "v2-bad": { hours: arm(24, 200, { failedRuns: 30 }) },
        "v3-good": {
          hours: arm(24, 200, {
            queueWaitBuckets: [0, 0, 0, 0, 0, 200, 0, 0, 0],
          } as Partial<ObservedHour>),
        },
      }),
    );

    expect(verdicts["v2-bad"]?.kind).toBe("rollback");
    expect(verdicts["v2-bad"]?.reasons.map((reason) => reason.code)).toContain("error");
    expect(verdicts["v3-good"]?.kind).not.toBe("rollback");
  });

  it("each guardrail names itself: spin, guardrail block, stalled pause, execution p95", () => {
    const cases: readonly (readonly [string, Partial<ObservedHour>])[] = [
      ["spin", { toolSpinRuns: 20 }],
      ["guardrail_block", { guardrailBlockedRuns: 30 }],
      ["stalled_pause", { stalledPauseRuns: 30 }],
      // p95 in the 2 500 ms bin against control's 500 ms: a factor of 5
      ["execution_p95", { durationBuckets: [0, 0, 0, 0, 200, 0, 0, 0, 0] }],
    ];
    for (const [code, over] of cases) {
      const verdicts = evaluateVariants(input({ v: { hours: arm(24, 200, over) } }));

      expect(
        verdicts.v?.reasons.map((reason) => reason.code),
        code,
      ).toContain(code);
      expect(verdicts.v?.kind, code).toBe("rollback");
    }
  });

  it("each rate over its limit by little, but not beyond chance, rolls nothing back", () => {
    // the observed excess is over the limit in every one of them; the certain part of it is not
    const noisy: readonly Partial<ObservedHour>[] = [
      { failedRuns: 4 },
      { toolSpinRuns: 2 },
      { guardrailBlockedRuns: 3 },
      { stalledPauseRuns: 3 },
    ];
    for (const over of noisy) {
      const verdicts = evaluateVariants(input({ v: { hours: arm(1, 20, over) } }));

      expect(verdicts.v?.kind, JSON.stringify(over)).toBe("collecting");
    }
  });

  it("a hold rolls back at once, whatever the runs; a rate breach waits for guardrailMinRuns", () => {
    const held = evaluateVariants(input({ v: { hours: arm(1, 3), heldRuns: 1 } }));
    const few = evaluateVariants(input({ v: { hours: arm(1, 10, { failedRuns: 9 }) } }));
    const enough = evaluateVariants(input({ v: { hours: arm(1, 40, { failedRuns: 36 }) } }));

    expect(held.v?.kind).toBe("rollback");
    expect(few.v?.kind).toBe("collecting");
    expect(enough.v?.kind).toBe("rollback");
  });

  it("maxHoldCount allows that many held runs", () => {
    const verdicts = evaluateVariants(
      input({ v: { hours: arm(1, 40), heldRuns: 2 } }, { guardrails: { maxHoldCount: 2 } }),
    );

    expect(verdicts.v?.kind).not.toBe("rollback");
  });
});

/** 24 hours of 1 000 runs a side: what an always-valid proof of a 1-point margin at a 5 % error rate takes. */
const promotable = (over: Partial<EvaluationInput> = {}): EvaluationInput =>
  input({ v: { hours: arm(24, 1_000) } }, { control: arm(24, 1_000), ...over });

describe("evaluateVariants: with no control to compare with (#1665 M4)", () => {
  const failing = (runs: number, failedRuns: number): EvaluationInput["variants"] => ({
    v: { hours: arm(1, runs, { failedRuns }) },
  });

  it("a variant with runs and no control hour is no-control-data, however good it looks", () => {
    const none = evaluateVariants(input(failing(300, 0), { control: [] }));
    const elsewhere = evaluateVariants(
      input({ v: { hours: arm(24, 200).slice(12) } }, { control: arm(12, 200) }),
    );

    expect(none.v).toMatchObject({
      kind: "no-control-data",
      reasons: [{ code: "no-control-runs" }],
    });
    expect(elsewhere.v?.kind).toBe("no-control-data");
  });

  it("a variant that fails nearly always is stopped all the same, in the hour that still runs too", () => {
    const over = evaluateVariants(input(failing(300, 300), { control: [] }));
    const during = evaluateVariants(
      input(failing(20, 20), { control: [], nowMs: START + 5 * 60_000 }),
    );
    const few = evaluateVariants(input(failing(19, 19), { control: [] }));
    const half = evaluateVariants(input(failing(300, 155), { control: [] }));

    for (const verdicts of [over, during])
      expect(verdicts.v).toMatchObject({
        kind: "rollback",
        reasons: [{ code: "absolute_failure" }],
      });
    expect(few.v?.kind).toBe("collecting");
    expect(half.v?.kind).toBe("no-control-data");
  });

  it("maxFailedRunRate is the experiment's to set, up to off", () => {
    const kindAt = (maxFailedRunRate: number) =>
      evaluateVariants(input(failing(300, 155), { control: [], guardrails: { maxFailedRunRate } }))
        .v?.kind;

    expect(kindAt(0.3)).toBe("rollback");
    expect(kindAt(1)).toBe("no-control-data");
  });

  it("a cost nobody recorded is no cost of 0: neither side's unknown cost promotes", () => {
    const kindOf = (control: number, variant: number, objective: "pareto" | "cost" | "quality") =>
      evaluateVariants(
        input(
          { v: { hours: arm(24, 1_000, { totalSpendMicros: variant }) } },
          { control: arm(24, 1_000, { totalSpendMicros: control }), criteria: { objective } },
        ),
      ).v;

    for (const [control, variant] of [
      [0, 20_000_000_000],
      [2_000_000, 0],
      [0, 0],
    ] as const)
      for (const objective of ["pareto", "cost"] as const)
        expect(kindOf(control, variant, objective)).toMatchObject({
          kind: "inconclusive",
          reasons: [{ code: "cost-unknown" }],
        });
    expect(kindOf(0, 0, "quality")?.kind).toBe("promote");
  });
});

describe("evaluateVariants: runs of minutes and hours (#1665 r2 N2)", () => {
  const timed = (control: readonly number[], variant: readonly number[], criteria = {}) =>
    evaluateVariants(
      input(
        { v: { hours: arm(24, 1_000, { durationBuckets: variant }) } },
        { control: arm(24, 1_000, { durationBuckets: control }), criteria },
      ),
    ).v;
  /** Every run of the hour in one bin. */
  const all = (bin: number) => latencyOf({ [bin]: 1_000 });

  it("a variant of ten minutes against a control of one is slower, not fit to promote", () => {
    const verdict = timed(all(8), all(10));

    expect(verdict).toMatchObject({ kind: "rollback", reasons: [{ code: "execution_p95" }] });
  });

  it("runs of hours that are as quick as control's are promoted", () => {
    expect(timed(all(13), all(13))).toMatchObject({ kind: "promote", reasons: [] });
  });

  it.each(["pareto", "cost", "latency", "quality"] as const)(
    "a p95 beyond the last edge is never promoted, whatever is asked for: %s",
    (objective) => {
      for (const [control, variant, whose] of [
        [all(LAST), all(LAST), ["its", "control's"]],
        [all(LAST), all(13), ["control's"]],
        [all(13), [], ["its"]],
      ] as const) {
        const verdict = timed(control, variant, { objective });

        expect(verdict?.kind).toBe("inconclusive");
        expect(verdict?.reasons).toEqual(
          whose.map((one) => ({
            code: "latency-unknown",
            message: `${one} execution p95 is not known (over 24 hours, or no times are recorded): nothing to compare`,
          })),
        );
      }
    },
  );
});

describe("evaluateVariants: which runs count (#1665 B1)", () => {
  it("guardrailMinRuns counts the runs beside control's, not the ones in hours control did not run in", () => {
    // one matched run that failed, and 19 good runs elsewhere
    const verdicts = evaluateVariants(
      input(
        {
          v: {
            hours: [...arm(1, 1, { failedRuns: 1 }), ...arm(2, 19, { failedRuns: 0 }).slice(1)],
          },
        },
        { control: arm(1, 1, { failedRuns: 0 }) },
      ),
    );

    expect(verdicts.v?.kind).toBe("no-control-data");
  });

  it("an hour that is not over is compared only when it is", () => {
    const at = (nowMs: number) =>
      evaluateVariants(
        input({ v: { hours: arm(1, 100, { failedRuns: 40 }) } }, { control: arm(1, 100), nowMs }),
      ).v?.kind;

    expect(at(START + HOUR - 1)).toBe("collecting");
    expect(at(START + HOUR)).toBe("rollback");
  });

  it("a bucket wider than an hour is over at its own end", () => {
    const day = (failedRuns: number) => arm(1, 100, { failedRuns, bucketWidthMs: 24 * HOUR });
    const at = (nowMs: number) =>
      evaluateVariants(input({ v: { hours: day(40) } }, { control: day(5), nowMs })).v?.kind;

    expect(at(START + 23 * HOUR)).toBe("collecting");
    expect(at(START + 24 * HOUR)).toBe("rollback");
  });

  it("the error is split over every variant the experiment has had: one that ended does not loosen the others' test", () => {
    // 11.5 % against 5 %: beyond chance for the one variant of an experiment, not for one of eight
    const kindOf = (variantCount: number) =>
      evaluateVariants(
        input(
          { v: { hours: arm(3, 200, { failedRuns: 23 }) } },
          { control: arm(3, 200), variantCount },
        ),
      ).v?.kind;

    expect(kindOf(1)).toBe("rollback");
    expect(kindOf(8)).toBe("inconclusive");
  });
});

describe("evaluateVariants: collecting, promote, inconclusive (#1665 AC5)", () => {
  it("collects until the variant has minRunsPerVariant runs and the observation window has passed", () => {
    const fewRuns = evaluateVariants(input({ v: { hours: arm(24, 3) } }));
    const early = evaluateVariants(
      input({ v: { hours: arm(24, 200) } }, { nowMs: START + 2 * HOUR }),
    );

    expect(fewRuns.v?.kind).toBe("collecting");
    expect(fewRuns.v?.reasons.map((reason) => reason.code)).toContain("collecting-runs");
    expect(early.v?.kind).toBe("collecting");
    expect(early.v?.reasons.map((reason) => reason.code)).toContain("collecting-window");
  });

  it("promotes a variant whose error rate is as good as control's with enough runs over the window", () => {
    const verdicts = evaluateVariants(promotable());

    expect(verdicts.v).toMatchObject({ kind: "promote", reasons: [] });
  });

  it("is inconclusive when the runs are in but non-inferiority is not shown", () => {
    // 5.5 % against 5 %: not worse beyond chance over 4 800 runs each, not provably within 1 point either
    const verdicts = evaluateVariants(input({ v: { hours: arm(24, 200, { failedRuns: 11 }) } }));

    expect(verdicts.v?.kind).toBe("inconclusive");
    expect(verdicts.v?.reasons.map((reason) => reason.code)).toContain("not-non-inferior");
  });

  it("rolls back a variant that is significantly worse though no guardrail of its own is crossed", () => {
    // 8 % against 5 %: under the 5-point guardrail, but over 4 800 runs each far beyond chance
    const verdicts = evaluateVariants(input({ v: { hours: arm(24, 200, { failedRuns: 16 }) } }));

    expect(verdicts.v?.kind).toBe("rollback");
    expect(verdicts.v?.reasons.map((reason) => reason.code)).toEqual(["worse"]);
  });

  it("a variant cheaper by the cost objective and dearer by more than maxCostIncreaseRatio is not promoted", () => {
    const dear = evaluateVariants(
      promotable({
        variants: { v: { hours: arm(24, 1_000, { totalSpendMicros: 1_000 * 10_000 * 1.5 }) } },
      }),
    );

    expect(dear.v?.kind).toBe("inconclusive");
    expect(dear.v?.reasons.map((reason) => reason.code)).toContain("cost");
  });

  it("a cohort younger than maturityLag with open pauses is left out, and so is what follows it", () => {
    // the last hour but one has failures still hidden behind open pauses: neither it nor the hour after it is counted yet
    const fresh = (hour: number): Partial<ObservedHour> =>
      hour === 22 ? { failedRuns: 0, pausesOpened: 900 } : {};
    const kindAt = (lag: number | undefined, minRunsPerVariant: number) =>
      evaluateVariants(
        promotable({
          variants: { v: { hours: arm(24, 1_000, fresh) } },
          nowMs: START + 24 * HOUR,
          criteria: {
            minRunsPerVariant,
            maturityLag: lag === undefined ? undefined : hoursOf(lag),
          },
        }),
      ).v?.kind;

    expect(kindAt(2, 22_000)).toBe("promote");
    expect(kindAt(2, 22_001)).toBe("collecting");
    // its pauses are still open at the end of the last hour: that one waits for the lag after its end, by default too (an hour)
    for (const lag of [1, undefined]) {
      expect(kindAt(lag, 23_000)).toBe("promote");
      expect(kindAt(lag, 23_001)).toBe("collecting");
    }
    expect(kindAt(0, 24_000)).toBe("promote");
  });

  it("a pause is open in every hour until the one it closes in: the hours between hold back too", () => {
    const paused = (hour: number): Partial<ObservedHour> =>
      hour === 21 ? { pausesOpened: 1 } : hour === 23 ? { pausesClosed: 1 } : {};
    const kindAt = (minRunsPerVariant: number) =>
      evaluateVariants(
        promotable({
          variants: { v: { hours: arm(24, 1_000, paused) } },
          nowMs: START + 24 * HOUR,
          // hour 21 is older than the lag; 22 is not, and the pause opened before it still waits at its end
          criteria: { minRunsPerVariant, maturityLag: ms(hoursOf(2) - 1) },
        }),
      ).v?.kind;

    expect(kindAt(22_000)).toBe("promote");
    expect(kindAt(22_001)).toBe("collecting");
  });

  it("a variant whose held executions could not be read is not promoted, and still rolled back", () => {
    const seen = (failedRuns: number) =>
      evaluateVariants(
        promotable({
          variants: { v: { hours: arm(24, 1_000, () => ({ failedRuns })), heldRuns: "unknown" } },
          nowMs: START + 24 * HOUR,
        }),
      ).v;
    expect(seen(0)?.kind).toBe("inconclusive");
    expect(seen(0)?.reasons.map((reason) => reason.code)).toEqual(["holds-unknown"]);
    expect(seen(900)?.kind).toBe("rollback");
  });

  it("two periods from one start, of before and after a change of the bucket width, are each paired with control's own", () => {
    const [day, hour] = [{ bucketWidthMs: 24 * HOUR }, { bucketWidthMs: HOUR }];
    const both = (failed: number) => [
      ...arm(1, 1_000, { ...day, failedRuns: failed }),
      ...arm(1, 1_000, { ...hour, failedRuns: 20 }),
    ];
    const strata = strataOf(both(100), both(100).reverse(), (one) => one.failedRuns);
    expect(strata.map((one) => [one.controlEvents, one.variantEvents])).toEqual([
      [20, 20],
      [100, 100],
    ]);
  });

  it("an hour counts only once `settling` has passed since its end: a crashed run is counted late", () => {
    const kindAt = (minRunsPerVariant: number, sinceEnd: number) =>
      evaluateVariants(
        promotable({
          variants: { v: { hours: arm(24, 1_000) } },
          nowMs: START + 24 * HOUR + sinceEnd,
          settling: minutes(15),
          criteria: { minRunsPerVariant },
        }),
      ).v?.kind;

    expect(kindAt(24_000, minutes(15) - 1)).toBe("collecting");
    expect(kindAt(23_000, minutes(15) - 1)).toBe("promote");
    expect(kindAt(24_000, minutes(15))).toBe("promote");
  });

  it("the error is split across the arms: one arm among five that looks worse by chance alone is not rolled back", () => {
    const variants = Object.fromEntries(
      ["a", "b", "c", "d", "e"].map((id) => [
        id,
        { hours: arm(24, 200, { failedRuns: id === "a" ? 12 : 10 }) },
      ]),
    );

    const verdicts = evaluateVariants(input(variants));

    expect(verdicts.a?.kind).not.toBe("rollback");
  });
});

describe("evaluateVariants: the hours at the weight the variant has (#1665)", () => {
  const seen = (hours: ObservedHour[], weightedAtMs: number, over: Partial<EvaluationInput> = {}) =>
    evaluateVariants(promotable({ variants: { v: { hours, weightedAtMs } }, ...over })).v;

  it("minRunsPerVariant counts the runs of the hours that began then or later", () => {
    const kindAt = (minRunsPerVariant: number, weightedAtMs: number) =>
      seen(arm(24, 1_000), weightedAtMs, { criteria: { minRunsPerVariant } });

    expect(kindAt(20_000, START + 4 * HOUR)?.kind).toBe("promote");
    expect(kindAt(20_001, START + 4 * HOUR)).toMatchObject({
      kind: "collecting",
      reasons: [
        {
          code: "collecting-runs",
          message: "20000 of 20001 runs at the weight it has, in hours control ran too",
        },
      ],
    });
    // the hour the weight changed in is of both weights
    expect(kindAt(19_000, START + 4 * HOUR + 1)?.kind).toBe("promote");
    expect(kindAt(19_001, START + 4 * HOUR + 1)?.kind).toBe("collecting");
  });

  it("what it showed before promotes nothing, and what it cost before keeps nothing back", () => {
    // as good as control for 20 hours, then 7 % against 5 %, on too few runs to be sure that it is worse
    const few = {
      ...{ totalRuns: 100, failedRuns: 7, totalSpendMicros: 1_000_000 },
      durationBuckets: [0, 0, 100],
    };
    const worse = arm(24, 1_000, (hour) => (hour < 20 ? {} : few));
    expect(seen(worse, START)?.kind).toBe("promote");
    expect(seen(worse, START + 20 * HOUR)?.reasons.map(({ code }) => code)).toEqual([
      "not-non-inferior",
    ]);

    const dear = arm(24, 1_000, (hour) => (hour < 4 ? { totalSpendMicros: 9e9 } : {}));
    expect(seen(dear, START)?.reasons.map(({ code }) => code)).toEqual(["cost"]);
    expect(seen(dear, START + 4 * HOUR)?.kind).toBe("promote");
  });

  it("runs nobody counted keep it from a promotion only in those hours, and are told of all", () => {
    const lost = arm(24, 1_000, (hour) => (hour < 4 ? { endedRuns: 1_500 } : {}));

    expect(seen(lost, START)?.reasons.map(({ code }) => code)).toEqual([
      "not-non-inferior",
      "missing-rollups",
    ]);
    expect(seen(lost, START + 4 * HOUR)).toMatchObject({ kind: "promote", missingRuns: 2_000 });
  });

  it("every hour rolls it back, whatever weight it had then", () => {
    const failing = arm(24, 1_000, (hour) => (hour < 4 ? { failedRuns: 300 } : {}));

    expect(seen(failing, START + 4 * HOUR)?.kind).toBe("rollback");
  });
});

describe("evaluateVariants: the runs left waiting (#1665)", () => {
  /** An hour in which `asked` runs asked a pause, `stalled` of them for good, and `ended` ended with none asked. */
  const paused = (asked: number, stalled: number, ended = 0): Partial<ObservedHour> => ({
    ...{ totalRuns: ended, failedRuns: 0, pausesOpened: asked },
    ...{ pauseCohortRuns: asked + ended, stalledPauseRuns: stalled },
    durationBuckets: [0, 0, ended],
  });
  const seen = (
    control: readonly ObservedHour[],
    variant: readonly ObservedHour[],
    over: Partial<EvaluationInput> = {},
  ) =>
    evaluateVariants(
      input({ v: { hours: variant } }, { control, stalledPauseAfter: hoursOf(24), ...over }),
    ).v;

  it("a variant whose every run hangs is rolled back, though none of its runs ever ends", () => {
    const at = (nowMs: number, control = arm(24, 100)) =>
      seen(control, arm(24, 0, paused(100, 100)), { nowMs });

    expect(at(START + 25 * HOUR)).toMatchObject({
      kind: "rollback",
      reasons: [
        {
          code: "stalled_pause",
          message: expect.stringMatching(
            /^its stalled_pause rate is 100\.0 % above control's, at least \d+\.\d % beyond chance, over 10\.0 %$/,
          ) as string,
        },
      ],
    });
    // until its pauses are old enough to stall, an hour says nothing of them
    expect(at(START + 25 * HOUR - 1)?.kind).toBe("collecting");
    expect(at(START + 30 * HOUR, [])?.kind).toBe("collecting");
  });

  it("an hour waits for the settling too, and the pauses open at its end hold back nothing more", () => {
    const at = (nowMs: number) =>
      seen(arm(1, 100), arm(1, 0, paused(100, 100)), { nowMs, settling: minutes(15) })?.kind;

    expect(at(START + 25 * HOUR + minutes(15) - 1)).toBe("collecting");
    expect(at(START + 25 * HOUR + minutes(15))).toBe("rollback");
  });

  it("guardrailMinRuns counts the runs that asked or ended, in hours control had some", () => {
    const of = (runs: number) =>
      seen(arm(1, 1_000, paused(0, 0, 1_000)), arm(1, 0, paused(runs, runs)))?.kind;

    expect(of(19)).toBe("collecting");
    expect(of(20)).toBe("rollback");
  });

  it("a variant that hangs as often as control stays, through a change of the weights and whatever it is behind with", () => {
    // 40 % of the runs hang; the variant's share goes from 30 % to 5 % at hour 48, or the other way
    const change = (before: number, after: number) => {
      const of = (hour: number) => (hour < 48 ? before : after);
      const side = (runs: (hour: number) => number) =>
        arm(120, 0, (hour) => paused(runs(hour), 0.4 * runs(hour)));
      return seen(
        side((hour) => 1_000 - of(hour)),
        side(of),
        { nowMs: START + 150 * HOUR },
      )?.kind;
    };

    expect(change(300, 50)).toBe("collecting");
    expect(change(50, 300)).toBe("collecting");
  });
});

describe("isStale (#1665)", () => {
  it("an experiment past maxDuration (14 days by default) is stale, never earlier", () => {
    expect(isStale({ createdAt: new Date(START) }, START + 14 * 24 * HOUR)).toBe(false);
    expect(
      isStale({ createdAt: new Date(START), maxDuration: undefined }, START + 14 * 24 * HOUR + 1),
    ).toBe(true);
    expect(isStale({ createdAt: new Date(START), maxDuration: hoursOf(1) }, START + HOUR + 1)).toBe(
      true,
    );
  });
});
