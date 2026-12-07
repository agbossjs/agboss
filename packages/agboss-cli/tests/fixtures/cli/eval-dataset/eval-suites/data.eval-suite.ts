import { EvalSuite, evalCase, toolCall, turn } from "@agboss/core/eval";
import { AskWorkflowStart, LookupTool } from "@agboss/fixtures/evals.fixture.js";

@EvalSuite({
  name: "data-eval-suite",
  description: "Order look-ups, the cases of which are data",
  start: AskWorkflowStart,
  tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
  casesFrom: "./data.cases.jsonl",
  cases: [evalCase({ name: "inline-order-7", turns: [turn({ text: "Where is order 7?" })] })],
})
export class DataEvalSuite {}
