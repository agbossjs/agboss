/** #871: the Judge Gate's public forms. */
import { describe, expectTypeOf, it } from "vitest";
import type {
  JudgeFixture,
  JudgeGateOutcome,
  JudgeGateReport,
  JudgeOnce,
  JudgeTrial,
} from "../../src/eval/index.js";
import { evaluateJudgeGate, JudgeGateProfile, JudgeFixtureKind } from "../../src/eval/index.js";

describe("the Judge Gate", () => {
  it("decides trials into a report whose outcome is one of three", () => {
    expectTypeOf(evaluateJudgeGate).toEqualTypeOf<
      (trials: readonly JudgeTrial[], profile: JudgeGateProfile) => JudgeGateReport
    >();
    expectTypeOf<JudgeGateReport["outcome"]>().toEqualTypeOf<JudgeGateOutcome>();
    expectTypeOf<JudgeFixture["kind"]>().toEqualTypeOf<JudgeFixtureKind>();
    expectTypeOf<JudgeOnce>().parameters.toEqualTypeOf<[JudgeFixture, number]>();
  });

  it("has no outcome that blames an agent", () => {
    // @ts-expect-error -- the gate judges a judge: there is no agent-failed outcome
    const outcome: JudgeGateOutcome = "agent-failed";
    expectTypeOf(outcome).not.toBeNever();
  });
});
