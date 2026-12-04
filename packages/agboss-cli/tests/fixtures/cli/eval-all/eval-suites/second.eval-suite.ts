import { EvalSuite, evalCase, toolCall, turn } from "../../../../../../agboss/src/eval/index.js";
import {
  AskWorkflowStart,
  LookupTool,
} from "../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";

@EvalSuite({
  name: "second-eval-suite",
  description: "Another look-up",
  start: AskWorkflowStart,
  cases: [
    evalCase({
      name: "also-order-7",
      turns: [turn({ text: "Is order 7 on its way?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
  ],
})
export class SecondEvalSuite {}
