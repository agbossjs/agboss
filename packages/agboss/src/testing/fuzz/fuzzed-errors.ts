/**
 * An instance of the error class an `.onError(E, …)` catches (#1623), for the path that takes it:
 * built with no arguments (the framework's errors and most of a project's take none), its message the
 * fuzzer's. A class that refuses that, or builds no `Error`, is still matched by the cause chain — the
 * fuzzer throws a plain error caused by an instance made without its constructor.
 */

/** The message every fuzzed failure carries. */
export const FUZZED_FAILURE = "a failure the path fuzzer injected (#1623)";

type AnyErrorClass = abstract new (...args: never[]) => unknown;

/** The plain error a class that builds no `Error` of its own is thrown as: caused by an instance of it. */
const causedBy = (error: AnyErrorClass): Error =>
  new Error(FUZZED_FAILURE, { cause: Object.create(error.prototype as object) as unknown });

/** An instance of `error` to throw, its message the fuzzer's. */
export function fuzzedErrorOf(error: AnyErrorClass): Error {
  try {
    // a class is constructed by `Reflect`, whatever its declared parameters
    const built: unknown = Reflect.construct(error, []);
    if (!(built instanceof Error)) return causedBy(error);
    built.message = FUZZED_FAILURE;
    return built;
  } catch {
    return causedBy(error);
  }
}
