/** #1589 — the nodes a suite runs: its target, or the executable nodes its start reaches; what `scope.nodes` of an intent change is held to. */
import { describe, expect, it } from "vitest";
import { EvalSuite, evalCase, turn } from "../../src/eval/index.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { suiteNodesOf } from "../../src/eval/suite/suite-nodes.js";
import {
  DeskAgent,
  DeskWorkflowStart,
  EvalDeskApplication,
} from "../flow/fixtures/eval-desk.fixture.js";

@EvalSuite({
  name: "desk-flow-nodes-eval-suite",
  description: "The desk workflow from its start",
  start: DeskWorkflowStart,
  tenant: { tenantId: "eval-acme", plan: "pro" },
  execution: { userId: "eval-user-1" },
  cases: [
    evalCase({
      name: "c",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-1" },
      turns: [turn({ text: "Where is order 7?" })],
    }),
  ],
})
class DeskFlowNodesEvalSuite {}

@EvalSuite({
  name: "desk-agent-nodes-eval-suite",
  description: "The desk agent alone",
  target: DeskAgent,
  tenant: { tenantId: "eval-acme", plan: "pro" },
  execution: { userId: "eval-user-1" },
  cases: [evalCase({ name: "c", input: "Where is order 7?" })],
})
class DeskAgentNodesEvalSuite {}

describe("the nodes a suite runs (#1589)", () => {
  it("a suite of one node runs its target, by name", () => {
    expect(
      suiteNodesOf(
        EvalDeskApplication,
        checkEvalSuite(EvalDeskApplication, DeskAgentNodesEvalSuite),
      ),
    ).toEqual(["desk-agent"]);
  });

  it("a suite of a workflow runs the executable nodes its start reaches: no start, no finish", () => {
    const meta = checkEvalSuite(EvalDeskApplication, DeskFlowNodesEvalSuite);
    expect(suiteNodesOf(EvalDeskApplication, meta)).toEqual(["desk-agent"]);
  });

  it("a suite with neither runs none", () => {
    const meta = {
      ...checkEvalSuite(EvalDeskApplication, DeskAgentNodesEvalSuite),
      target: undefined,
    };
    expect(suiteNodesOf(EvalDeskApplication, meta)).toEqual([]);
  });

  it("a start no workflow of the application opens runs none", () => {
    const meta = {
      ...checkEvalSuite(EvalDeskApplication, DeskFlowNodesEvalSuite),
      start: DeskAgent,
    };
    expect(suiteNodesOf(EvalDeskApplication, meta)).toEqual([]);
  });
});
