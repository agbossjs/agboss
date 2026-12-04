import { EvalSuite, EvalTier, evalCase, toolCall, turn } from "@agboss/core/eval";
import { AskWorkflowStart, LookupTool } from "../desk.application.js";

@EvalSuite({
  name: "second-eval-suite",
  description: "Order 7 again, twice",
  // @ts-expect-error -- a project fixture: its types are the ones `agboss check` writes beside it, not the framework's own
  start: AskWorkflowStart,
  // a step of a few milliseconds varies by more than any share between two runs: a test saves twice
  ratchetNoiseFloor: { latency: 1000 },
  runs: 2,
  cases: [
    evalCase({
      name: "also-order-7",
      turns: [turn({ text: "Is order 7 on its way?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
    evalCase({
      name: "and-once-more",
      turns: [turn({ text: "What about order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
      tier: EvalTier.Full,
    }),
  ],
})
export class SecondEvalSuite {}
