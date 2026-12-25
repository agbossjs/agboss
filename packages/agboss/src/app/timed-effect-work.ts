import type { Class } from "../components/injection.js";
import { FencedEffectRepository } from "../infrastructure/fenced-effect.repository.js";
import { timedWork } from "../infrastructure/fenced-work-time.js";
import type { StoreCallParts } from "./store-call-outcome.js";

/** The arguments of a call; a fenced effect's work is timed (#1878): a timeout it used up itself says nothing of the store. */
export function withTimedWork(
  contract: Class,
  operation: string,
  args: readonly unknown[],
  { clock }: Pick<StoreCallParts, "clock">,
): readonly unknown[] {
  const [key, work, ...rest] = args;
  const isFenced =
    contract === FencedEffectRepository || contract.prototype instanceof FencedEffectRepository;
  if (!isFenced || operation !== "runOnce" || typeof work !== "function") return args;
  return [key, timedWork(clock, () => Reflect.apply(work, undefined, []) as unknown), ...rest];
}
