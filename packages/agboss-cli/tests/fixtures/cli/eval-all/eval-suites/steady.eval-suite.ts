import {
  EvalSuite,
  EvalTier,
  evalCase,
  toolCall,
  turn,
} from "../../../../../../agboss/src/eval/index.js";
import {
  AskWorkflowStart,
  LookupTool,
} from "../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";

@EvalSuite({
  name: "steady-eval-suite",
  description: "Order 7 is looked up",
  start: AskWorkflowStart,
  // a run may cost up to half as much again over its baseline, and take as many more tokens
  pareto: { maxCostDelta: 0.5, maxTokenDelta: 0.5 },
  // a step of a few milliseconds varies by more than any share between two runs: the test saves twice
  ratchetNoiseFloor: { latency: 1000 },
  cases: [
    evalCase({
      name: "looks-order-7-up",
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
      tags: ["intent:lookup"],
      isInvariant: true,
    }),
    evalCase({
      name: "asks-about-order-7",
      turns: [turn({ text: "What about order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
      tags: ["intent:lookup"],
      tier: EvalTier.Full,
    }),
  ],
})
export class SteadyEvalSuite {}
