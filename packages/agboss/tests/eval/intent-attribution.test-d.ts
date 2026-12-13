import { describe, expectTypeOf, it } from "vitest";
import type {
  CaseAttribution,
  EvalCaseReport,
  IntentDriftSuspected,
  IntentEvidence,
} from "../../src/eval/index.js";
import { FailureAttribution } from "../../src/eval/index.js";

/** #1449: type pins of the attribution of a failed approved case in a run report. */
describe("#1449: type pins of the attribution", () => {
  it("a case report may carry an attribution: a kind and, for a regression, the drift annotation", () => {
    expectTypeOf<EvalCaseReport["attribution"]>().toEqualTypeOf<CaseAttribution | undefined>();
    expectTypeOf<CaseAttribution["kind"]>().toEqualTypeOf<FailureAttribution | undefined>();
    expectTypeOf<CaseAttribution["intentDriftSuspected"]>().toEqualTypeOf<
      IntentDriftSuspected | undefined
    >();
  });

  it("the drift annotation names the intent changes and carries their evidence by id, never text", () => {
    expectTypeOf<IntentDriftSuspected["intentChangeIds"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<IntentDriftSuspected["evidence"]>().toEqualTypeOf<readonly IntentEvidence[]>();
    expectTypeOf<
      Extract<IntentEvidence, { executionIds: unknown }>["executionIds"]
    >().toEqualTypeOf<readonly string[]>();
  });

  it("the attributions are a closed set", () => {
    expectTypeOf<`${FailureAttribution}`>().toEqualTypeOf<
      | "judge-unreliable"
      | "eval.simulator-invalid"
      | "suspected-provider-drift"
      | "inconclusive"
      | "RegressionDetected"
      | "against-rewritten-expectation"
      | "unsigned-rewrite"
    >();
  });
});
