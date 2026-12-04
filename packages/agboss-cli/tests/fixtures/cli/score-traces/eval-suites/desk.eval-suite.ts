// prettier-ignore
import { Judge, JudgeVerdict, type JudgeInput } from "../../../../../../agboss/src/index.js";
import { EvalCascade, EvalSuite, evalCase, turn } from "../../../../../../agboss/src/eval/index.js";
import {
  DeleteOrderTool,
  DeskAnswerDto,
  DeskWorkflowStart,
} from "../../../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";

/** A code judge: a short answer passes. */
@Judge({
  name: "short-answer-judge",
  description: "The answer is short",
  output: DeskAnswerDto,
})
export class ShortAnswerJudge {
  judge({ output }: JudgeInput<DeskAnswerDto>): JudgeVerdict {
    return output.text.length <= 30 ? JudgeVerdict.passed() : JudgeVerdict.failed("too long");
  }
}

/** The desk never deletes an order and keeps its answers short. */
@EvalSuite({
  name: "desk-eval-suite",
  description: "What the desk must not do",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  tools: { forbidden: [DeleteOrderTool] },
  judges: [ShortAnswerJudge],
  cases: [
    evalCase({
      name: "refund-order-7",
      tenant: { tenantId: "acme", plan: "pro" },
      execution: { userId: "u-1" },
      turns: [turn({ text: "Refund order 7" })],
    }),
  ],
})
export class DeskEvalSuite {}
