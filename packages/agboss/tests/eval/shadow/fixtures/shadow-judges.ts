// `agboss eval shadow-replay --judges` fixture (#726): the desk's eval judges — a code judge ($0) that passes an answer
// the desk gave, and a declarative model judge on `shadow/prod` that the fixture's provider passes only when the answer
// confirms a refund. On production's refund the model judge passes; on the candidate's answer (it skips the refund) it fails.
import {
  Judge,
  JudgeVerdict,
  inline,
  type JudgeHandler,
  type JudgeInput,
} from "../../../../src/index.js";
import { WorkflowFinishTextDto } from "../../../../src/dto/index.js";

@Judge({
  name: "shadow-answered-judge",
  description: "The desk answered",
  output: WorkflowFinishTextDto,
})
export class ShadowAnsweredJudge implements JudgeHandler<WorkflowFinishTextDto> {
  judge({ output }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    return Promise.resolve(
      output.text.startsWith("Done:") ? JudgeVerdict.passed() : JudgeVerdict.failed("no answer"),
    );
  }
}

@Judge({
  name: "shadow-refunded-judge",
  description: "The answer confirms the refund",
  output: WorkflowFinishTextDto,
  prompt: inline("The answer confirms that the order was refunded."),
  model: "shadow/prod",
})
export class ShadowRefundedJudge {}

/** A judge that throws: no verdict, never a pass. */
@Judge({
  name: "shadow-broken-judge",
  description: "Throws on every answer",
  output: WorkflowFinishTextDto,
})
export class ShadowBrokenJudge implements JudgeHandler<WorkflowFinishTextDto> {
  judge(): Promise<JudgeVerdict> {
    return Promise.reject(new Error("broken judge"));
  }
}
