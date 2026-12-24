import { ToolRefusal } from "../../tools/index.js";
import { ShadowBoundaryError } from "./shadow-boundary-error.js";
import type { ShadowAnswer, ShadowReading } from "./shadow-cassette.js";
import type { ShadowBoundary } from "./shadow-kinds.js";
import { currentShadowScope } from "./shadow-scope.js";

/** How a frozen boundary of a shadow replay answers a call, or refuses it (#1477): what each patch of an instance is made of. */

/** Freezes one instance of a component, by its name. */
export type Patch = (instance: object, name: string) => void;

/** The answer of a call, or the refusal outside any replay (a boundary may not run unscoped). */
export function answered(
  boundary: ShadowBoundary,
  name: string,
  input: unknown,
  reading?: ShadowReading,
): Promise<unknown> {
  const scope = currentShadowScope();
  if (scope === undefined)
    return Promise.reject(new ShadowBoundaryError({ miss: { boundary, name } }));
  try {
    return settled(scope.cassette.take(boundary, name, input, reading));
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

function settled(answer: ShadowAnswer): Promise<unknown> {
  if (answer.kind === "returns") return Promise.resolve(answer.value);
  if (answer.kind === "refuses") return Promise.resolve(ToolRefusal.of({ reason: answer.reason }));
  return Promise.reject(new Error(`the kept call failed (${answer.code})`));
}

/** A call that must never leave the process during a replay: a leak of its replay, refused. */
export function refused(boundary: ShadowBoundary, name: string): Promise<never> {
  const scope = currentShadowScope();
  const error =
    scope === undefined
      ? new ShadowBoundaryError({ miss: { boundary, name } })
      : scope.tripwire.trip({ boundary, name });
  return Promise.reject(error);
}

export const replace = (instance: object, method: string, value: unknown): void => {
  Object.defineProperty(instance, method, { value, configurable: true });
};
