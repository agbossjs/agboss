/**
 * #862 — the closed union of relations a variant declares, read against what two runs observed: a
 * paraphrase keeps the decision, a threshold-crossing counterfactual changes it on purpose, and the
 * reasons name routes, classes and counts, never a value.
 */
import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import {
  customRelation,
  expectedFinish,
  expectedRoute,
  mustClarify,
  sameDecision,
  sameRoute,
  type EvalObserved,
} from "../../src/eval/index.js";
import { relationDataOf, relationFailure } from "../../src/eval/suite/variant-relation.js";
import {
  DeskAgent,
  HandOverWorkflowFinish,
  DeskWorkflowFinish,
} from "../flow/fixtures/eval-desk.fixture.js";

const finished = (over: Partial<EvalObserved> = {}): EvalObserved => ({
  status: ExecutionStatus.Finished,
  finish: "desk-workflow-finish",
  route: ["desk-agent", "desk-workflow-finish"],
  decision: "finish:desk-workflow-finish",
  tools: ["get-order-tool"],
  ...over,
});

describe("#862: variant relations", () => {
  it("sameRoute holds for the same nodes in the same order", () => {
    expect(relationFailure(sameRoute(), finished(), finished())).toBeUndefined();
    expect(relationFailure(sameRoute(), finished(), finished({ route: ["desk-agent"] }))).toBe(
      "goes desk-agent, not desk-agent > desk-workflow-finish (same-route)",
    );
  });

  it("sameDecision compares what was decided, and says when nothing was", () => {
    expect(relationFailure(sameDecision(), finished(), finished())).toBeUndefined();
    expect(
      relationFailure(
        sameDecision(),
        finished(),
        finished({ decision: "finish:hand-over-workflow-finish" }),
      ),
    ).toBe(
      "decides finish:hand-over-workflow-finish, not finish:desk-workflow-finish (same-decision)",
    );
  });

  it("mustClarify holds for a run that stopped to ask", () => {
    expect(
      relationFailure(mustClarify(), finished(), finished({ status: ExecutionStatus.Paused })),
    ).toBeUndefined();
    expect(relationFailure(mustClarify(), finished(), finished())).toBe(
      "ends finished, it must stop to ask (must-clarify)",
    );
  });

  it("expectedRoute and expectedFinish name the change a counterfactual makes on purpose", () => {
    expect(relationFailure(expectedRoute(DeskAgent), finished(), finished())).toBeUndefined();
    expect(relationFailure(expectedFinish(HandOverWorkflowFinish), finished(), finished())).toBe(
      "ends at desk-workflow-finish, not hand-over-workflow-finish (expected-finish)",
    );
    expect(
      relationFailure(expectedFinish(DeskWorkflowFinish), finished(), finished()),
    ).toBeUndefined();
  });

  it("a custom relation is true, or the reason it is not", () => {
    const fewerTools = customRelation((base, variant) =>
      variant.tools.length <= base.tools.length ? true : "calls more tools",
    );
    expect(relationFailure(fewerTools, finished(), finished())).toBeUndefined();
    expect(relationFailure(fewerTools, finished(), finished({ tools: ["a", "b"] }))).toBe(
      "calls more tools (custom)",
    );
  });

  it("a relation is data a case's hash reads: kind and class names, a custom one by its code", () => {
    expect(relationDataOf(expectedFinish(HandOverWorkflowFinish))).toEqual({
      kind: "expected-finish",
      finish: "hand-over-workflow-finish",
    });
    expect(relationDataOf(sameRoute())).toEqual({ kind: "same-route" });
    expect(relationDataOf(customRelation(() => true)).check).toContain("=>");
  });
});
