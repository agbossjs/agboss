import { EvalSuite, evalCase, toolCall, turn } from "@agboss/core/eval";
import { AskWorkflowStart, LookupTool } from "@agboss/fixtures/evals.fixture.js";
import { AuditJudge } from "../holdout-env.application.js";

@EvalSuite({
  name: "desk-env-eval-suite",
  description: "The desk's workflow, judged by a model on a provider of its own (#1468)",
  start: AskWorkflowStart,
  judges: [AuditJudge],
  cases: [
    evalCase({
      name: "looks-order-7-up",
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
  ],
})
export class DeskEnvEvalSuite {}
