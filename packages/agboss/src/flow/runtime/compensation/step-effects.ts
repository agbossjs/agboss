import { EffectMaker, effectsOfStep, keyedEffectsOf } from "../../context/effect-makers.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import type { StepEffects } from "../../compensation.js";
import { NAMED_MAX } from "./foreign-effects.js";

/** What the undo of the step asks about before it runs (#1621); `undefined`: nothing of it is under a business key. */
export function stepEffectsOf(step: StepDescriptor): StepEffects | undefined {
  const keyed = keyedEffectsOf(step);
  if (keyed.length === 0) return undefined;
  const besides = effectsOfStep(step).filter(
    ({ maker, keyed: key }) => maker === EffectMaker.Own && key === undefined,
  );
  return { keyed, besides: [...new Set(besides.map(({ name }) => name))].slice(0, NAMED_MAX) };
}
