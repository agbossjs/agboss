import { expectTypeOf, test } from "vitest";
import {
  EvalSuite,
  ToolEvalMode,
  evalCase,
  sameDecision,
  turn,
  variant,
  type EvalVariant,
  type VariantRelation,
} from "../../src/eval/index.js";
import { DeskAgent, DeskWorkflowStart } from "../flow/fixtures/eval-desk.fixture.js";

test("a variant carries its relation; a bare turn is not a variant any more", () => {
  expectTypeOf(variant("x", sameDecision())).toEqualTypeOf<EvalVariant<"x">>();
  expectTypeOf<EvalVariant["relation"]>().toEqualTypeOf<VariantRelation>();
  // @ts-expect-error a variant without its relation does not compile
  evalCase({ name: "a", input: "x", variants: [turn("y")] });
});

test("a suite names its start or its target, never both", () => {
  EvalSuite({
    name: "a-eval-suite",
    target: DeskAgent,
    toolEvalMode: ToolEvalMode.Mock,
    cases: [],
  });
  // @ts-expect-error a start and a target together do not compile
  EvalSuite({ name: "b-eval-suite", start: DeskWorkflowStart, target: DeskAgent, cases: [] });
});
