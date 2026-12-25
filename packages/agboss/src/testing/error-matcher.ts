import { errorChainOf, safeErrorProperty } from "../core/error-causes.js";
import type { ErrorClass } from "../flow/ast.js";
import { matchesPartial } from "./input-match.js";
import type { DeepPartial } from "./script-types.js";

/**
 * `await expect(app.execute(…)).rejects.toFailWith(ErrorClass, { …fields, cause })` (#262 AC10):
 * the error or one it was caused by is an instance of the class (a subclass too) and has the
 * fields — each a deep partial, asymmetric matchers allowed; `cause` names a class further down
 * the chain. The testing API never creates the error: it comes from the real cause.
 */

/**
 * The fields `toFailWith` checks: deep partials of the error's own, `cause` as a class (a class the
 * matched error was caused by, below it in the chain). Through
 * `.rejects` Vitest erases the matcher's generic to `Error`: the fields are then any fields.
 */
export type ExpectedErrorFields<TError extends Error> = Error extends TError
  ? Readonly<Record<string, unknown>> & { readonly cause?: ErrorClass }
  : {
      readonly [TKey in Exclude<keyof TError, "cause" | "stack">]?: DeepPartial<TError[TKey]>;
    } & { readonly cause?: ErrorClass };

/** An error and every error it was caused by, outermost first. */
function chainOf(error: unknown): readonly Error[] {
  return [...errorChainOf(error, { limit: 33 })];
}

/** Whether one error of the chain is the expected one: its class and fields, its causes. */
function isExpected(
  chain: readonly Error[],
  index: number,
  expected: ErrorClass,
  fields: Readonly<Record<string, unknown>>,
): boolean {
  const error = chain[index];
  if (!(error instanceof expected)) return false;
  return Object.entries(fields).every(([key, value]) => {
    if (key === "cause" && typeof value === "function") {
      return chain.slice(index + 1).some((below) => below instanceof (value as ErrorClass));
    }
    // a field or a getter (`code`): read through the prototype chain
    const actual: unknown = Reflect.get(error, key);
    return matchesPartial(actual, value);
  });
}

/** One error as the message names it: its class and message. */
const errorText = (error: Error): string => {
  const name = safeErrorProperty(error, "name");
  const message = safeErrorProperty(error, "message");
  return `${typeof name === "string" ? name : "Error"}: ${typeof message === "string" ? message : ""}`;
};

/** What `toFailWith` decides: whether it passed, and the chain it looked at. */
export interface ErrorMatch {
  readonly pass: boolean;
  readonly got: string;
}

export function matchError(
  received: unknown,
  expected: ErrorClass,
  fields: Readonly<Record<string, unknown>> = {},
): ErrorMatch {
  const chain = chainOf(received);
  const pass = chain.some((_, index) => isExpected(chain, index, expected, fields));
  const got =
    chain.length === 0 ? "got no error" : `got ${chain.map(errorText).join(", caused by ")}`;
  return { pass, got };
}
