import { currentFrame, type FrameSpec } from "../context/frame.js";

/**
 * Whose what a failure carries is (#899): one step of one execution, then — once no side path took the
 * failure — that execution. An error object is no key by itself: a constant error, or a rejected promise a
 * service keeps, is thrown in many executions, of many tenants, and each reads and takes only its own.
 */
export type CarryScope = string & { readonly carryScope: unique symbol };

const SEPARATOR = "\u0000";
const scopeOf = (...parts: readonly (string | number)[]): CarryScope =>
  parts.join(SEPARATOR) as CarryScope;

/** An execution's own scope: what its failure carries out of the step that failed. */
export const executionScopeOf = (executionId: string): CarryScope => scopeOf(executionId);

/** The scope of the step a frame is of, its tool calls' frames too; outside any step (a unit), one of its own. */
export function stepScopeOf(frame: Pick<FrameSpec, "execution" | "step"> | undefined): CarryScope {
  if (frame === undefined) return scopeOf("");
  const { nodeId, visitNumber, copyNumber, itemIndex = "" } = frame.step;
  return scopeOf(frame.execution.executionId, nodeId, visitNumber, copyNumber, itemIndex);
}

/** The scope of the step that runs now. */
export const currentScope = (): CarryScope => stepScopeOf(currentFrame());

/** The execution a scope is of. */
export const executionOfScope = (scope: CarryScope): string =>
  scope.split(SEPARATOR, 1).join(SEPARATOR);

export const isObject = (value: unknown): value is object =>
  (typeof value === "object" || typeof value === "function") && value !== null;

/**
 * A thrown value that can carry something (#1872): the value itself, or, when it is no object (`throw "text"`), an
 * `Error` with its text and the value as its cause.
 */
export const carrierOf = (thrown: unknown): object =>
  isObject(thrown) ? thrown : new Error(String(thrown), { cause: thrown });

/** What errors carry, by scope: beside the object, never on it, and gone with it. */
export class CarriedByScope<TValue> {
  readonly #kept = new WeakMap<object, Map<CarryScope, TValue>>();

  #scopesOf(error: unknown): Map<CarryScope, TValue> | undefined {
    return isObject(error) ? this.#kept.get(error) : undefined;
  }

  get(error: unknown, scope: CarryScope): TValue | undefined {
    return this.#scopesOf(error)?.get(scope);
  }

  set(error: object, scope: CarryScope, value: TValue): void {
    const scopes = this.#kept.get(error) ?? new Map<CarryScope, TValue>();
    this.#kept.set(error, scopes.set(scope, value));
  }

  take(error: unknown, scope: CarryScope): TValue | undefined {
    const scopes = this.#scopesOf(error);
    const value = scopes?.get(scope);
    scopes?.delete(scope);
    return value;
  }
}
