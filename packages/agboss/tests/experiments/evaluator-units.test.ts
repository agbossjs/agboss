/** #1609: the pieces of the evaluator one by one — the hours it pairs, each test at its very edge, and what a verdict's reasons say. */
import { describe, expect, it } from "vitest";
import {
  criteriaOf,
  guardrailsOf,
  type ResolvedCriteria,
  type ResolvedGuardrails,
} from "../../src/experiments/defaults.js";
import {
  errorReasons,
  isNonInferior,
  latencyProblems,
  latencyReasons,
  latencyStrata,
  rateReasons,
  unknownLatency,
} from "../../src/experiments/evaluator-comparison.js";
import {
  absoluteReasons,
  countedReasons,
  unknownHolds,
} from "../../src/experiments/evaluator-guardrails.js";
import { collectingOf, promotionProblems } from "../../src/experiments/evaluator-promotion.js";
import { evaluateVariants } from "../../src/experiments/evaluator.js";
import { evidenceOfRate, evidenceOver, lowerBoundOf } from "../../src/experiments/evidence.js";
import {
  finalHoursOf,
  inOrder,
  worstCaseOf,
  type Arms,
  type ObservedHour,
} from "../../src/experiments/observation.js";
import {
  matchedOf,
  matchedRunsOf,
  stratifiedDifference,
  type Stratum,
} from "../../src/experiments/statistics.js";
import { hours, ms } from "../../src/units/index.js";

const HOUR = hours(1);

/** One hour of `totalRuns` runs that all took 200 to 500 ms: `over` is what differs. */
const hourOf = (at: number, totalRuns: number, over: Partial<ObservedHour> = {}): ObservedHour => ({
  ...{ bucketStartMs: at * HOUR, totalRuns, failedRuns: 0, toolSpinRuns: 0 },
  ...{ guardrailBlockedRuns: 0, stalledPauseRuns: 0, pauseCohortRuns: totalRuns },
  ...{ pausesOpened: 0, pausesClosed: 0, totalSpendMicros: totalRuns * 100 },
  durationBuckets: [0, 0, totalRuns],
  ...over,
});
const stratum = (
  controlRuns: number,
  controlEvents: number,
  variantRuns: number,
  variantEvents: number,
): Stratum => ({ controlRuns, controlEvents, variantRuns, variantEvents });
const armsOf = (control: ObservedHour, variant: ObservedHour): Arms => ({
  control: [control],
  variant: [variant],
});
const NONE: Arms = { control: [], variant: [] };
const guardrails = (over: Partial<ResolvedGuardrails> = {}): ResolvedGuardrails => ({
  ...guardrailsOf({}),
  ...over,
});
const criteria = (over: Partial<ResolvedCriteria> = {}): ResolvedCriteria => ({
  ...criteriaOf({}),
  ...over,
});

describe("the hours of two arms", () => {
  it("are in the order of their start, the shorter of two from one start first", () => {
    const [hour, long] = [hourOf(1, 1), hourOf(1, 1, { bucketWidthMs: 2 * HOUR })];

    expect(inOrder(hour, long)).toBe(-1 * HOUR);
    expect(inOrder(long, hour)).toBe(HOUR);
    expect(inOrder(hourOf(3, 1), long)).toBe(2 * HOUR);
  });

  it("count a run nobody knows as failed on the variant's side and as sound on control's", () => {
    const worst = worstCaseOf(
      armsOf(
        hourOf(0, 10, { endedRuns: 14, failedRuns: 1 }),
        hourOf(0, 20, { endedRuns: 23, failedRuns: 2 }),
      ),
    );

    expect(worst.control).toMatchObject([{ totalRuns: 14, failedRuns: 1 }]);
    expect(worst.variant).toMatchObject([{ totalRuns: 23, failedRuns: 5 }]);
  });

  it("are read oldest first up to the first hour a pause is open at the end of, in whatever order they came", () => {
    const opened = hourOf(1, 1, { pausesOpened: 2, pausesClosed: 1 });
    const closed = hourOf(2, 1, { pausesOpened: 1, pausesClosed: 2 });
    const quiet = hourOf(0, 1, { pausesOpened: 1, pausesClosed: 1 });
    const at = (nowHour: number) => ({ nowMs: nowHour * HOUR, lag: hours(9), settling: ms(0) });
    const starts = (observed: readonly ObservedHour[]) =>
      observed.map((one) => one.bucketStartMs / HOUR);

    // the second hour still has one open, the third closed it: what follows the second waits with it
    const final = finalHoursOf({ control: [], variant: [closed, opened, quiet] }, at(5));
    expect(starts(final.variant)).toEqual([0]);
    const later = finalHoursOf({ control: [closed, opened, quiet], variant: [] }, at(20));
    expect(starts(later.control)).toEqual([0, 1, 2]);
  });

  it("are matched only where both sides ran", () => {
    const both = stratum(10, 1, 20, 4);
    const strata = [both, stratum(0, 0, 5, 1), stratum(5, 1, 0, 0)];

    expect(matchedOf(strata)).toEqual([both]);
    expect(matchedRunsOf(strata)).toBe(20);
  });

  it("differ by the mean of each hour's difference, weighed by how much the hour tells", () => {
    // 10·30/40 = 7.5 at 0.4 − 0.1; 60·30/90 = 20 at 0.5 − 0.25
    const strata = [stratum(10, 1, 30, 12), stratum(60, 15, 20, 10)];

    expect(stratifiedDifference(strata)).toBeCloseTo((7.5 * 0.3 + 15 * 0.25) / 22.5, 12);
    expect(stratifiedDifference([])).toBe(0);
  });
});

describe("the evidence", () => {
  it("is what it always was, to the last digits: an experiment is judged alike by every release", () => {
    // a limit that leaves the edge of the null hardly any room at either end
    const reversed = [stratum(10, 10, 10, 1), stratum(10, 9, 10, 3)];
    expect(evidenceOver(reversed, -0.999)).toBeCloseTo(24_452_780.068_112_724, 4);
    // here the slope is 0 at the very first point that is tried
    const symmetric = [stratum(100, 5, 100, 20), stratum(100, 4, 100, 25)];
    expect(evidenceOver(symmetric, 0)).toBeCloseTo(240_140.928_633_671_4, 7);
  });

  it("is none where every alternative is the null itself, however many runs there are", () => {
    // control's rate is taken for 0.5 / 11: with the limit it is the highest rate there is
    const limit = 0.999 - 0.5 / 11;
    const before = stratum(1, 0, 0, 0);

    expect(evidenceOver([before, stratum(1e17, 1e17, 1, 1)], limit)).toBe(1);
  });

  it("rejects a limit whose evidence is exactly what is asked for", () => {
    // with nothing seen the evidence is 1, and 1 is all that an error of 1 asks for
    expect(lowerBoundOf([], 1)).toBe(1 - 2 ** -19);
    expect(lowerBoundOf([], 0.05)).toBe(-1);
  });

  it("of a rate alone is the mean over rates between the limit and all", () => {
    const rates = [0.55, 0.625, 0.75, 0.875, 0.975];
    const mean = rates.reduce((sum, rate) => sum + rate / 0.5, 0) / rates.length;

    expect(evidenceOfRate(1, 1, 0.5)).toBeCloseTo(mean, 12);
  });
});

describe("the comparisons with control", () => {
  const failing = armsOf(
    hourOf(0, 1_000, { failedRuns: 50 }),
    hourOf(0, 1_000, { failedRuns: 300 }),
  );

  it("test the limits of the error rate upwards, whichever is the higher one", () => {
    const swapped = guardrails({ maxErrorRateDelta: 0.6, grossErrorRateDelta: 0.1 });

    expect(errorReasons(failing, swapped, 0.05).map((one) => one.code)).toEqual([
      "worse",
      "gross_error",
    ]);
  });

  it("say what was seen, what of it is certain, and the limit", () => {
    const shape =
      /^its error rate is 25\.0 % above control's, at least 1\d\.\d % beyond chance, over 5\.0 %$/u;
    expect(errorReasons(failing, guardrails(), 0.05)[1]?.message).toMatch(shape);

    const slow = armsOf(
      hourOf(1, 1_000),
      hourOf(1, 1_000, { durationBuckets: [0, 0, 0, 0, 1_000] }),
    );
    const reasons = latencyReasons(
      { control: [hourOf(0, 100), ...slow.control], variant: slow.variant },
      guardrails(),
      0.05,
    );
    expect(reasons).toEqual([
      {
        code: "execution_p95",
        message: expect.stringMatching(
          /^its execution p95 is over 2 times control's: the share of its runs that slow is 100\.0 % above control's, at least \d\d\.\d % beyond chance$/u,
        ) as string,
      },
    ]);
  });

  it("find what is exactly as certain as asked", () => {
    // no hour at all is evidence of 1, which is what an error of 1 asks for
    expect(errorReasons(NONE, guardrails(), 1).map((one) => one.code)).toEqual([
      "worse",
      "error",
      "gross_error",
    ]);
    expect(rateReasons(NONE, guardrails(), () => 1).map((one) => one.code)).toEqual([
      "spin",
      "guardrail_block",
    ]);
    expect(latencyReasons(NONE, guardrails(), 1)).toHaveLength(1);
    expect(isNonInferior(NONE, 0.01, 1)).toBe(true);
    expect(errorReasons(NONE, guardrails(), 0.99)).toEqual([]);
    expect(isNonInferior(NONE, 0.01, 0.99)).toBe(false);
  });

  it("take for slow what is over the factor of control's p95 in the hours before, never in the same one", () => {
    const fast = { durationBuckets: [10] };
    const slow = { durationBuckets: [0, 0, 0, 0, 0, 10] };
    const control = [hourOf(0, 10, fast), hourOf(1, 10, fast), hourOf(2, 10, slow)];
    const variant = [
      // no control before it, and none beside it: neither says anything
      hourOf(0, 10, slow),
      hourOf(2, 10, slow),
      hourOf(3, 10, slow),
    ];

    expect(latencyStrata({ control, variant }, 2)).toEqual([stratum(10, 10, 10, 10)]);
  });

  it("read every hour of control before the one they judge", () => {
    const fast = hourOf(0, 1, { durationBuckets: [1] });
    const slow = hourOf(1, 1_000, { durationBuckets: [0, 0, 0, 0, 0, 1_000] });
    const [control, variant] = [[fast, slow, hourOf(2, 10)], [hourOf(2, 10)]];

    // by the first hour alone every run of the third would be a slow one
    expect(latencyStrata({ control, variant }, 1)).toEqual([stratum(10, 0, 10, 0)]);
  });

  it("know no p95 of an arm with no times", () => {
    const untimed = hourOf(0, 10, { durationBuckets: [] });

    expect(unknownLatency(armsOf(hourOf(0, 10), untimed)).map((one) => one.message)).toEqual([
      expect.stringMatching(/^its execution p95 is not known/u),
    ]);
  });
});

describe("what a variant is held against on its own", () => {
  it("names how many executions are held, or that nobody could tell", () => {
    expect(countedReasons({ hours: [], heldRuns: 3 }, guardrails({ maxHoldCount: 2 }))).toEqual([
      { code: "holds", message: "3 executions are held, at most 2 allowed" },
    ]);
    expect(unknownHolds({ hours: [], heldRuns: "unknown" })).toEqual([
      {
        code: "holds-unknown",
        message: "its held executions could not be read: it is not promoted on that",
      },
    ]);
  });

  it("names how many runs failed, also when that is exactly as certain as asked", () => {
    const half = [hourOf(0, 100, { failedRuns: 90 })];
    expect(absoluteReasons(half, guardrails(), 0.05)).toEqual([
      { code: "absolute_failure", message: "90 of 100 runs failed: over 50 % beyond chance" },
    ]);
    // no rate is over a limit of 1: evidence of 1
    expect(absoluteReasons(half, guardrails({ maxFailedRunRate: 1 }), 1)).toHaveLength(1);
    expect(absoluteReasons(half, guardrails({ maxFailedRunRate: 1 }), 0.99)).toEqual([]);
  });

  it("names how few of its runs control ran beside", () => {
    const verdicts = evaluateVariants({
      ...{ nowMs: 9 * HOUR, startedAtMs: 0, guardrails: {}, criteria: {} },
      control: [hourOf(0, 10)],
      variants: { v: { hours: [hourOf(0, 5), hourOf(1, 35)] } },
    });

    expect(verdicts.v).toMatchObject({
      kind: "no-control-data",
      reasons: [
        {
          code: "no-control-runs",
          message:
            "5 of its 40 runs are in an hour control ran too: there is nothing to judge it by",
        },
      ],
    });
  });
});

describe("what a promotion asks", () => {
  /** What keeps `variant` from a promotion beside `control`, when it is no worse on errors. */
  const problemsOf = (
    control: ObservedHour,
    variant: ObservedHour,
    over: Partial<ResolvedCriteria> = {},
  ) => promotionProblems(armsOf(control, variant), criteria(over), guardrails(), 0.999);
  const many = (over: Partial<ObservedHour> = {}, runs = 100_000) => hourOf(0, runs, over);

  it("is told by the defaults: a variant no dearer and no slower", () => {
    expect(criteriaOf({})).toEqual({
      ...{ minRunsPerVariant: 100, minObservationWindow: hours(24), maturityLag: hours(1) },
      ...{ objective: "pareto", nonInferiorityMargin: 0.01, maxCostIncreaseRatio: 0.1 },
    });
    expect(problemsOf(many(), many())).toEqual([]);
  });

  it("the cost of a run, not of all of them, within what the objective allows", () => {
    const dearer = (micros: number) => many({ totalSpendMicros: 50_000 * micros }, 50_000);

    expect(problemsOf(many(), dearer(105))).toEqual([]);
    expect(problemsOf(many(), dearer(120))).toEqual([
      {
        code: "cost",
        message: "a run costs 20.0 % more than control's, at most 10.0 % allowed",
      },
    ]);
    expect(problemsOf(many(), dearer(105), { objective: "cost" })).toEqual([
      { code: "cost", message: "a run costs 5.0 % more than control's, at most 0.0 % allowed" },
    ]);
    expect(problemsOf(many(), dearer(120), { objective: "quality" })).toEqual([]);
  });

  it("a cost somebody recorded, of both arms", () => {
    const free = many({ totalSpendMicros: 0 });
    const unknownOf = (whose: string) => [
      {
        code: "cost-unknown",
        message: `no cost is recorded for ${whose} runs: nothing to compare`,
      },
    ];

    expect(problemsOf(free, many())).toEqual(unknownOf("control's"));
    expect(problemsOf(many(), free)).toEqual(unknownOf("its"));
  });

  it("a p95 within the factor, and none over control's when latency is the objective", () => {
    // control's p95 is under 500 ms, the next bin ends at 1 000 ms, the one after at 2 500 ms
    const slower = many({ durationBuckets: [0, 0, 90_000, 10_000] });
    const slow = many({ durationBuckets: [0, 0, 0, 0, 100_000] });

    expect(problemsOf(many(), slower)).toEqual([]);
    expect(problemsOf(many(), slower, { objective: "latency" })).toEqual([
      { code: "latency", message: "its execution p95 is over 1 times control's" },
    ]);
    expect(problemsOf(many(), slow)).toEqual([
      { code: "latency", message: "its execution p95 is over 2 times control's" },
    ]);
    expect(latencyProblems(armsOf(many(), many()), 1)).toEqual([]);
  });

  it("an error rate shown within the margin, with what of its runs is unknown", () => {
    const [control, variant] = [hourOf(0, 10), hourOf(0, 10, { endedRuns: 13 })];

    expect(promotionProblems(armsOf(control, variant), criteria(), guardrails(), 0.01)).toEqual([
      {
        code: "not-non-inferior",
        message: "not shown within 1.0 points of control's error rate",
      },
      {
        code: "missing-rollups",
        message:
          "3 of its runs ended and were counted by no rollup: each is taken for a failed one",
      },
    ]);
  });

  it("its runs and its window first", () => {
    const now = { nowMs: hours(24) - 1, startedAtMs: 0 };

    expect(collectingOf(now, criteria(), 99)).toEqual([
      {
        code: "collecting-runs",
        message: "99 of 100 runs at the weight it has, in hours control ran too",
      },
      { code: "collecting-window", message: "the observation window has not passed" },
    ]);
    expect(collectingOf({ ...now, nowMs: hours(24) }, criteria(), 100)).toEqual([]);
  });
});
