import {
  EvalCascade,
  EvalSuite,
  evalCase,
  sameDecision,
  toolCall,
  turn,
  variant,
} from "../../../../src/eval/index.js";
import { AskWorkflowStart, LookupTool, QuotesLookupJudge } from "../evals.fixture.js";

@EvalSuite({
  name: "desk-eval-suite",
  description: "Orders are looked up and quoted",
  start: AskWorkflowStart,
  judges: [QuotesLookupJudge],
  cascade: EvalCascade.StopAtFirstFailure,
  cases: [
    evalCase({
      name: "looks-order-7-up",
      turns: [turn({ text: "Where is order 7?" })],
      variants: [variant({ text: "Has order 7 shipped yet?" }, sameDecision())],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
    evalCase({
      name: "looks-order-8-up",
      turns: [turn({ text: "Where is order 8?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "8" })] },
    }),
  ],
})
export class DeskEvalSuite {}
