import { EvalSuite, evalCase, toolCall } from "@agboss/core/eval";
import { LookupAgent, LookupTool } from "@agboss/fixtures/evals.fixture.js";

@EvalSuite({
  name: "lookup-agent-eval-suite",
  description: "The lookup agent alone, with a hidden set in custody (#1468)",
  target: LookupAgent,
  holdoutReference:
    "holdout:sha256:ed8441165ec4f3b1c8ede6af99704aa2529a4a14070de69b9b24703756de7b96",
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
