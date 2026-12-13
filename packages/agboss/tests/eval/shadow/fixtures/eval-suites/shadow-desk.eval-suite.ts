// `agboss eval shadow-replay --judges` fixture (#726): the desk's suite — its judges are what a shadow replay runs on both sides.
import { EvalSuite, evalCase, turn } from "../../../../../src/eval/index.js";
import { ShadowDeskWorkflowStart } from "../shadow.application.js";
import { ShadowAnsweredJudge, ShadowBrokenJudge, ShadowRefundedJudge } from "../shadow-judges.js";
import { ShadowModelProvider } from "../shadow-model.js";

@EvalSuite({
  name: "shadow-desk-eval-suite",
  description: "The desk answers and confirms refunds",
  start: ShadowDeskWorkflowStart,
  judges: [ShadowAnsweredJudge, ShadowRefundedJudge],
  cases: [evalCase({ name: "refund", turns: [turn({ text: "case:refund order 7" })] })],
})
export class ShadowDeskEvalSuite {}

/** A second suite of the same start, on its own provider, listing a judge again (it runs once) and one that throws. */
@EvalSuite({
  name: "shadow-desk-again-eval-suite",
  description: "The desk answers",
  start: ShadowDeskWorkflowStart,
  modelProvider: ShadowModelProvider,
  judges: [ShadowAnsweredJudge, ShadowBrokenJudge],
  cases: [evalCase({ name: "normal", turns: [turn({ text: "case:normal order 7" })] })],
})
export class ShadowDeskAgainEvalSuite {}
