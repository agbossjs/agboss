import { EvalSuite, evalCase, toolCall, turn } from "@agboss/core/eval";
import { AskWorkflowStart, LookupTool } from "../desk.application.js";

// @ts-expect-error -- a project fixture: its types are the ones `agboss check` writes beside it, not the framework's own
@EvalSuite({
  name: "steady-eval-suite",
  description: "Order 7 is looked up",
  start: AskWorkflowStart,
  // a step of a few milliseconds varies by more than any share between two runs: a test saves twice
  ratchetNoiseFloor: { latency: 1000 },
  cases: [
    evalCase({
      name: "looks-order-7-up",
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
  ],
})
export class SteadyEvalSuite {}
