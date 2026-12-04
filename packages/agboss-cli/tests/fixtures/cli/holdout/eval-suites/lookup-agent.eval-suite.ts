import { EvalSuite, evalCase, toolCall } from "@agboss/core/eval";
import { LookupAgent, LookupTool } from "@agboss/fixtures/evals.fixture.js";

@EvalSuite({
  name: "lookup-agent-eval-suite",
  description: "The lookup agent alone, with a hidden set in custody (#1468)",
  target: LookupAgent,
  holdoutReference:
    "holdout:sha256:8a904ea2f19db0f4c94b70077ee84406eb05a8ae2548b0b7c1b0fcc6bedaf60c",
  cases: [
    evalCase({
      name: "looks-order-7-up",
      input: "Where is order 7?",
      given: { tools: [{ tool: LookupTool, returns: [{ status: "shipped" }] }] },
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
  ],
})
export class LookupAgentEvalSuite {}
