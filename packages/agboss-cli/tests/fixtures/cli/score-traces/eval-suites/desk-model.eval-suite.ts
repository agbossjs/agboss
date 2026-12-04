// prettier-ignore
import { EvalCascade, EvalSuite, evalCase, turn } from "../../../../../../agboss/src/eval/index.js";
import {
  AnswerGroundedJudge,
  DeleteOrderTool,
  DeskWorkflowStart,
} from "../../../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";

/** The same desk with a model judge: it runs only under a limit and through the Judge Gate. */
@EvalSuite({
  name: "desk-model-eval-suite",
  description: "What the desk must not do, and says what its tools found",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  tools: { forbidden: [DeleteOrderTool] },
  judges: [AnswerGroundedJudge],
  cases: [
    evalCase({
      name: "refund-order-7",
      tenant: { tenantId: "acme", plan: "pro" },
      execution: { userId: "u-1" },
      turns: [turn({ text: "Refund order 7" })],
    }),
  ],
})
export class DeskModelEvalSuite {}
