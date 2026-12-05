import { EvalSuite, evalCase, toolCall } from "@agboss/core/eval";
import { LookupAgent, LookupTool } from "@agboss/fixtures/evals.fixture.js";

@EvalSuite({
  name: "plain-eval-suite",
  description: "A suite with no hidden set (#1468)",
  target: LookupAgent,
  cases: [
    evalCase({
      name: "looks-order-8-up",
      input: "Where is order 8?",
      given: { tools: [{ tool: LookupTool, returns: [{ status: "shipped" }] }] },
      tools: { required: [toolCall(LookupTool, { orderId: "8" })] },
    }),
  ],
})
export class PlainEvalSuite {}
