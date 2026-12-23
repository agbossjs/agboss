/** #1665 AC4, AC5: the verdict of each variant against control — per-variant rollback reasons, the cold-start immunity, collecting, promote, stale. */
import { describe, expect, it } from "vitest";
import {
  evaluateVariants,
  isStale,
  type EvaluationInput,
} from "../../src/experiments/evaluator.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import { hours as hoursOf, ms } from "../../src/units/index.js";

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
    heldRuns: 0,
    stalledPauseRuns: 0,
    openPausedRuns: 0,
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

  it("each guardrail names itself: spin, guardrail block, stalled pause, hold, spend, execution p95", () => {
    const cases: readonly (readonly [string, Partial<ObservedHour>, number?])[] = [
      ["spin", { toolSpinRuns: 20 }],
      ["guardrail_block", { guardrailBlockedRuns: 30 }],
      ["stalled_pause", { stalledPauseRuns: 30 }],
      ["holds", { heldRuns: 1 }],
      ["spend", { totalSpendMicros: 200 * 10_000 * 10 }, 1],
      // p95 in the 2 500 ms bin against control's 500 ms: a factor of 5
      ["execution_p95", { durationBuckets: [0, 0, 0, 0, 200, 0, 0, 0, 0] }],
    ];
    for (const [code, over, maxSpendUsd] of cases) {
      const verdicts = evaluateVariants(
        input({
          v: { hours: arm(24, 200, over), ...(maxSpendUsd === undefined ? {} : { maxSpendUsd }) },
        }),
      );

      expect(
        verdicts.v?.reasons.map((reason) => reason.code),
        code,
      ).toContain(code);
      expect(verdicts.v?.kind, code).toBe("rollback");
    }
  });

  it("a hold rolls back at once, whatever the runs; a rate breach waits for guardrailMinRuns", () => {
    const held = evaluateVariants(input({ v: { hours: arm(1, 3, { heldRuns: 1 }) } }));
    const few = evaluateVariants(input({ v: { hours: arm(1, 10, { failedRuns: 9 }) } }));
    const enough = evaluateVariants(input({ v: { hours: arm(1, 40, { failedRuns: 36 }) } }));

    expect(held.v?.kind).toBe("rollback");
    expect(few.v?.kind).toBe("collecting");
    expect(enough.v?.kind).toBe("rollback");
  });

  it("maxHoldCount allows that many held runs", () => {
    const verdicts = evaluateVariants(
      input(
        { v: { hours: arm(1, 40, (hour) => ({ heldRuns: hour === 0 ? 2 : 0 })) } },
        { guardrails: { maxHoldCount: 2 } },
      ),
    );

    expect(verdicts.v?.kind).not.toBe("rollback");
  });

  it("the variant's own maxSpendUsd caps it when it is lower than the experiment's", () => {
    const spendOf = (maxSpendUsd: number | undefined) =>
      evaluateVariants(
        input(
          { v: { hours: arm(24, 200), ...(maxSpendUsd === undefined ? {} : { maxSpendUsd }) } },
          { guardrails: { maxSpendUsdPerVariant: 1_000 } },
        ),
      ).v?.kind;

    // 24 × 200 runs × 0.01 USD = 48 USD
    expect(spendOf(10)).toBe("rollback");
    expect(spendOf(undefined)).not.toBe("rollback");
    expect(spendOf(48)).not.toBe("rollback");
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
    const verdicts = evaluateVariants(input({ v: { hours: arm(24, 200) } }));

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
      input({ v: { hours: arm(24, 200, { totalSpendMicros: 200 * 10_000 * 1.5 }) } }),
    );

    expect(dear.v?.kind).toBe("inconclusive");
    expect(dear.v?.reasons.map((reason) => reason.code)).toContain("cost");
  });

  it("a cohort younger than maturityLag with open pauses is left out of the promotion's denominator", () => {
    // the newest hour has many failures still hidden behind open pauses: it is not counted yet
    const fresh = (hour: number): Partial<ObservedHour> =>
      hour === 23 ? { failedRuns: 0, openPausedRuns: 180 } : {};
    const verdicts = evaluateVariants(
      input(
        { v: { hours: arm(24, 200, fresh) } },
        {
          nowMs: START + 23 * HOUR + 10 * 60_000,
          criteria: { minRunsPerVariant: 4_500, minObservationWindow: ms(1) },
        },
      ),
    );

    // 23 mature hours of 200 runs = 4 600 counted, the 24th (young, open pauses) is out
    expect(verdicts.v?.kind).toBe("promote");
    const strict = evaluateVariants(
      input(
        { v: { hours: arm(24, 200, fresh) } },
        {
          nowMs: START + 23 * HOUR + 10 * 60_000,
          criteria: { minRunsPerVariant: 4_700, minObservationWindow: ms(1) },
        },
      ),
    );
    expect(strict.v?.kind).toBe("collecting");
  });

  it("Holm across the arms: one arm among five that looks worse by chance alone is not rolled back", () => {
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

describe("isStale (#1665)", () => {
  it("an experiment past maxDuration (14 days by default) is stale, never earlier", () => {
    expect(
      isStale({ createdAt: new Date(START), maxDuration: undefined }, START + 14 * 24 * HOUR),
    ).toBe(false);
    expect(
      isStale({ createdAt: new Date(START), maxDuration: undefined }, START + 14 * 24 * HOUR + 1),
    ).toBe(true);
    expect(isStale({ createdAt: new Date(START), maxDuration: hoursOf(1) }, START + HOUR + 1)).toBe(
      true,
    );
  });
});
