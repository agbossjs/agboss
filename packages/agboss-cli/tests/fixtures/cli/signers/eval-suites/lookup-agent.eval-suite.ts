import { EvalSuite, evalCase, toolCall } from "@agboss/core/eval";
import {
  LookupAgent,
  LookupTool,
} from "../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";

@EvalSuite({
  name: "lookup-agent-eval-suite",
  description: "The lookup agent alone, its tool answered by the case",
  target: LookupAgent,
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
