import { EvalSuite, evalCase, toolCall } from "@agboss/core/eval";
import { LookupAgent, LookupTool } from "@agboss/fixtures/evals.fixture.js";

@EvalSuite({
  name: "budgeted-eval-suite",
  description: "A suite with its own holdout limits (#1468)",
  target: LookupAgent,
  holdoutReference:
    "holdout:sha256:ed8441165ec4f3b1c8ede6af99704aa2529a4a14070de69b9b24703756de7b96",
  holdoutBudget: 3,
  holdoutMaxGap: 0.4,
  cases: [
    evalCase({
      name: "looks-order-9-up",
      input: "Where is order 9?",
      given: { tools: [{ tool: LookupTool, returns: [{ status: "shipped" }] }] },
      tools: { required: [toolCall(LookupTool, { orderId: "9" })] },
    }),
  ],
})
export class BudgetedEvalSuite {}
