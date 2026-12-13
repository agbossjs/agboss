import { EvalSuite, evalCase, toolCall, turn } from "@agboss/core/eval";
import { AskWorkflowStart, LookupTool } from "@agboss/fixtures/evals.fixture.js";

/** The case expects order 8: the agent looks order 7 up three times, so the case fails with a tool spin in its trace (#1525). */
@EvalSuite({
  name: "spin-eval-suite",
  description: "An order is looked up once",
  start: AskWorkflowStart,
  cases: [
    evalCase({
      name: "looks-order-8-up",
      turns: [turn({ text: "Where is order 8?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "8" })] },
    }),
  ],
})
export class SpinEvalSuite {}
