/**
 * #863: what a run of a suite would do, counted at $0 — the same arithmetic as the run itself (`plannedRunsOf`).
 */
import { describe, expect, it } from "vitest";
import { EvalRunMode } from "../../src/eval/run/report.js";
import { planOfSuite, plannedRunsOf } from "../../src/eval/run/plan.js";
import { EvalSuite, evalCase, sameDecision, turn, variant } from "../../src/eval/index.js";
import { evalSuiteOf } from "../../src/eval/suite/eval-suite.decorator.js";
import { EvalTier } from "../../src/eval/suite/tier.js";
import {
  AnswerGroundedJudge,
  DeskWorkflowStart,
  RefundRecordedJudge,
} from "../flow/fixtures/eval-desk.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;
const EXECUTION = { userId: "eval-user-1" } as const;

const twoVariants = [
  variant({ text: "a" }, sameDecision()),
  variant({ text: "b" }, sameDecision()),
];

@EvalSuite({
  name: "desk-eval-suite",
  description: "A plan's fixture",
  start: DeskWorkflowStart,
  cases: [
    evalCase({
      name: "core-case",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Refund order 7" })],
      variants: twoVariants,
    }),
    evalCase({
      name: "full-case",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Refund order 8" })],
      tier: EvalTier.Full,
      judges: [AnswerGroundedJudge],
    }),
  ],
})
class PlannedSuite {}

@EvalSuite({
  name: "judged-eval-suite",
  description: "A plan's fixture with a suite-wide code judge",
  start: DeskWorkflowStart,
  judges: [RefundRecordedJudge],
  cases: [
    evalCase({
      name: "one",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Refund order 7" })],
      judges: [AnswerGroundedJudge],
    }),
  ],
})
class JudgedSuite {}

const planned = (): NonNullable<ReturnType<typeof evalSuiteOf>> => {
  const meta = evalSuiteOf(PlannedSuite);
  if (meta === undefined) throw new Error("not a suite");
  return meta;
};
const suite = (): ReturnType<typeof planned> => planned();

describe("plannedRunsOf: the k a run plans", () => {
  it("is asked for, else the suite's, else the mode's default", () => {
    expect(plannedRunsOf({ runs: 4 }, { runs: 2 })).toBe(4);
    expect(plannedRunsOf({}, { runs: 2 })).toBe(2);
    expect(plannedRunsOf({}, {})).toBe(1);
    expect(plannedRunsOf({ mode: EvalRunMode.StabilityMeasurement }, {})).toBe(3);
  });

  it("refuses what a run refuses: a k that is not a whole number from 1", () => {
    expect(() => plannedRunsOf({ runs: 0 }, {})).toThrow("runs: a whole number from 1, got 0");
    expect(() => plannedRunsOf({ runs: 1.5 }, {})).toThrow(RangeError);
  });
});

describe("planOfSuite", () => {
  it("a fast gate counts k runs of each case and no variants; the plan is an upper bound", () => {
    const plan = planOfSuite(suite(), { runs: 2 });

    expect(plan).toMatchObject({
      suite: "desk-eval-suite",
      runsPerCase: 2,
      isMetamorphic: false,
      executions: 4,
      judgeCalls: 2,
      isUpperBound: true,
    });
    expect(plan.cases.map((one) => [one.name, one.runs, one.variants, one.executions])).toEqual([
      ["core-case", 2, 0, 2],
      ["full-case", 2, 0, 2],
    ]);
  });

  it("the stability measurement runs every variant on every run: k × (1 + variants)", () => {
    const plan = planOfSuite(suite(), { mode: EvalRunMode.StabilityMeasurement });

    expect(plan.runsPerCase).toBe(3);
    expect(plan.isMetamorphic).toBe(true);
    expect(plan.cases.map((one) => [one.name, one.variants, one.executions])).toEqual([
      ["core-case", 2, 9],
      ["full-case", 0, 3],
    ]);
  });

  it("--no-metamorphic leaves the variants out of the stability measurement; --metamorphic puts them into a fast gate", () => {
    const off = planOfSuite(suite(), {
      mode: EvalRunMode.StabilityMeasurement,
      metamorphic: false,
    });
    const on = planOfSuite(suite(), { metamorphic: true });

    expect(off.executions).toBe(6);
    expect(on.cases[0]).toMatchObject({ variants: 2, executions: 3 });
  });

  it("the core tier plans the core cases only", () => {
    const plan = planOfSuite(suite(), { tier: EvalTier.Core });

    expect(plan.cases.map((one) => one.name)).toEqual(["core-case"]);
  });

  it("counts the judge calls of the model judges only — a code judge costs no call — suite-wide and per case", () => {
    const meta = evalSuiteOf(JudgedSuite);
    if (meta === undefined) throw new Error("not a suite");
    const plan = planOfSuite(meta, { runs: 2 });

    expect(plan.cases.map((one) => [one.name, one.judgeCalls])).toEqual([["one", 2]]);
  });
});
