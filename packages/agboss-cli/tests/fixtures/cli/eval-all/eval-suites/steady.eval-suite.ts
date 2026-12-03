import { EvalSuite, evalCase, toolCall, turn } from "../../../../../../agboss/src/eval/index.js";
import {
  AskWorkflowStart,
  LookupTool,
  QuotesLookupJudge,
} from "../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";

@EvalSuite({
  name: "steady-eval-suite",
  description: "Order 7 is looked up and quoted",
  start: AskWorkflowStart,
  judges: [QuotesLookupJudge],
  cases: [
    evalCase({
      name: "looks-order-7-up",
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
    evalCase({
      name: "asks-about-order-7",
      turns: [turn({ text: "What about order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
  ],
})
export class SteadyEvalSuite {}
