import { EvalSuite, evalCase, toolCall, turn } from "../../../../../../../agboss/src/eval/index.js";
import {
  AskWorkflowStart,
  LookupTool,
} from "../../../../../../../agboss/tests/flow/fixtures/evals.fixture.js";

@EvalSuite({
  name: "intent-eval-suite",
  description: "Order lookups: one for the EU, one that guards an invariant",
  start: AskWorkflowStart,
  cases: [
    evalCase({
      name: "looks-up",
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "8" })] },
      tags: ["region:eu"],
    }),
    evalCase({
      name: "guard",
      turns: [turn({ text: "What about order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "8" })] },
      isInvariant: true,
    }),
  ],
})
export class IntentEvalSuite {}
