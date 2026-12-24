import { assertOutsideRunOnce } from "../../../app/idempotency-scope.js";
import { ConfigError } from "../../../core/error-families/config-errors.js";
import { ModelCallBound } from "../../../components/model-call-bound.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelMessage } from "../../../models/messages.js";
import type { AnswersOfRequest, AskedDecision } from "../../../llm/features/feature-request.js";
import {
  arbiterOf,
  isCodeArbiter,
  type ArbiterChatModel,
  type ArbiterDecisionModel,
  type ArbiterModelCalls,
  type ArbiterOptions,
} from "../../decorators/arbiter.js";
import type { ArbiterClass } from "../../ast.js";

/**
 * The injected arbiter model (#1283): the model of the arbiter whose `@Arbitrate` method runs now.
 * A module of its own, small: the root loads it (the container resolves it), the metering behind it
 * (`arbiter-call.ts`) loads with the runtime.
 */

/** Which arbiter's model is current: one per async context, so arbiters of parallel branches never mix. */
const arbiting = new AsyncLocalStorage<ArbiterModelCalls>();

/** Runs one `@Arbitrate` method — sync or async — with its arbiter's model as the current arbiter model. */
export const runArbiterCall = <TResult>(
  model: ArbiterModelCalls,
  work: () => TResult | Promise<TResult>,
): Promise<TResult> => arbiting.run(model, async () => work());

/**
 * The injected `ArbiterChatModel` / `ArbiterDecisionModel`: the model of the arbiter whose `@Arbitrate`
 * method runs now. Each token is this one class; the token's type shows the call of its kind.
 */
export class LiveArbiterModel implements ArbiterChatModel, ArbiterDecisionModel {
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
    model: ArbiterModelCalls,
    call: (model: ArbiterModelCalls) => Promise<TAnswer>,
  ): Promise<TAnswer> {
    assertOutsideRunOnce(`the ${member} of ${this.consumer}'s model`);
    return call(model);
  }

  private current(member: string): ArbiterModelCalls {
    const model = arbiting.getStore();
    if (model === undefined) {
      throw new ConfigError.Component({
        message: `[arbiter.model-outside-arbiter] ${this.consumer} used arbiterModel.${member} outside an @Arbitrate method — inject ArbiterChatModel or ArbiterDecisionModel only into an @Arbiter and call it from its @Arbitrate methods`,
      });
    }
    return model;
  }
}

/** One `@Arbitrate` method's bound on its own model's calls (#1462): none for an arbiter that declares none. */
export function modelCallBoundOf(
  arbiter: ArbiterClass,
  options: ArbiterOptions,
): ModelCallBound | undefined {
  const max = isCodeArbiter(options) ? options.maxModelCalls : undefined;
  const name = arbiterOf(arbiter)?.options.name ?? arbiter.name;
  return max === undefined ? undefined : new ModelCallBound(`arbiters.${name}`, max);
}
