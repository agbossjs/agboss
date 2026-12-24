import { assertOutsideRunOnce } from "../app/idempotency-scope.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelMessage } from "../models/messages.js";
import type { AnswersOfRequest, AskedDecision } from "../llm/features/feature-request.js";
import type { JudgeChatModel, JudgeDecisionModel } from "./judge-decorators.js";
import { ModelCallBound } from "./model-call-bound.js";

/**
 * What a judge's own model offers behind the injected tokens: both calls, each throwing
 * `ConfigError.ModelKind` on a model of the other kind. The tokens below show one each, so a call of
 * the wrong kind does not compile.
 */
export interface JudgeModelCalls {
  /** The model id (`@Judge({ model })`). */
  readonly model: string;
  /** One chat call; returns the reply's text. On a decision model: `ConfigError.ModelKind`. */
  invoke(input: string | readonly ModelMessage[]): Promise<string>;
  /**
   * One decision (questions from `Decision.choice / boolean / score`), its answers typed by them. On a
   * chat model: `ConfigError.ModelKind`.
   */
  decide<const R extends AskedDecision>(request: R): Promise<AnswersOfRequest<R>>;
}

/**
 * Which judge is judging now (#280): the agent loop runs each `judge()` with that judge's metered
 * model; the injected `JudgeChatModel` / `JudgeDecisionModel` sends every call to it. One per async context, so judges of
 * parallel agents never mix.
 */
const judging = new AsyncLocalStorage<JudgeModelCalls>();

/**
 * Runs one judge's `judge()` — sync or async — with its model as the current judge model. A sync
 * throw is a rejection, so the loop handles both alike.
 */
export const runJudgeCall = <TResult>(
  model: JudgeModelCalls,
  work: () => TResult | Promise<TResult>,
): Promise<TResult> => judging.run(model, async () => work());

/**
 * The injected `JudgeChatModel` / `JudgeDecisionModel`: the model of the judge whose `judge()` runs now.
 * Each token is this one class; the token's type shows the call of its kind.
 */
export class LiveJudgeModel implements JudgeChatModel, JudgeDecisionModel {
  constructor(private readonly consumer: string) {
    Object.freeze(this);
  }

  get model(): string {
    return this.current("model").model;
  }

  invoke(input: string | readonly ModelMessage[]): Promise<string> {
    return this.outsideRunOnce("invoke", this.current("invoke"), (model) => model.invoke(input));
  }

  decide<const R extends AskedDecision>(request: R): Promise<AnswersOfRequest<R>> {
    return this.outsideRunOnce("decide", this.current("decide"), (model) => model.decide(request));
  }

  /** The call, refused inside a `runOnce` before anything of it is read or sent (#1317). */
  private async outsideRunOnce<TAnswer>(
    member: string,
    model: JudgeModelCalls,
    call: (model: JudgeModelCalls) => Promise<TAnswer>,
  ): Promise<TAnswer> {
    assertOutsideRunOnce(`the ${member} of ${this.consumer}'s model`);
    return call(model);
  }

  private current(member: string): JudgeModelCalls {
    const model = judging.getStore();
    if (model === undefined) {
      throw new ConfigError.Component({
        message: `[judge.model-outside-judge] ${this.consumer} used judgeModel.${member} outside a judge's judge() — inject JudgeChatModel or JudgeDecisionModel only into a @Judge and call it from judge()`,
      });
    }
    return model;
  }
}

/**
 * A judge's model that counts the calls of one `judge()` (#1462): the call past `maxModelCalls` throws
 * `LimitError.Agent` before any request is made.
 */
export function boundedJudgeModel(
  model: JudgeModelCalls,
  judge: string,
  maxModelCalls: number,
): JudgeModelCalls {
  const bound = new ModelCallBound(`judges.${judge}`, maxModelCalls);
  return {
    get model(): string {
      return model.model;
    },
    invoke: async (input) => {
      bound.take();
      return model.invoke(input);
    },
    decide: async (request) => {
      bound.take();
      return model.decide(request);
    },
  };
}
