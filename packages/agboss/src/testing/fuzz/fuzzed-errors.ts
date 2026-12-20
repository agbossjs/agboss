/**
 * An instance of the error class an `.onError(E, …)` catches (#1623), for the path that takes it: the
 * framework's errors take an options object, a project's own usually a message. A class neither
 * builds is still matched by the cause chain — the fuzzer throws a plain error caused by an
 * instance made without its constructor.
 */

/** The message every fuzzed failure carries. */
const FUZZED_FAILURE = "a failure the path fuzzer injected (#1623)";

type AnyErrorClass = abstract new (...args: never[]) => unknown;

/** Builds `error` with `args`, or `undefined` when its constructor refuses them. */
function tryBuild(error: AnyErrorClass, args: readonly unknown[]): unknown {
  try {
    return Reflect.construct(error, args) as unknown;
  } catch {
    return undefined;
  }
}

/** An instance of `error` to throw. */
export function fuzzedErrorOf(error: AnyErrorClass): unknown {
  const built = tryBuild(error, [{ message: FUZZED_FAILURE }]) ?? tryBuild(error, [FUZZED_FAILURE]);
  if (built instanceof Error) return built;
  const bare = Object.create(error.prototype as object) as Error;
  return new Error(FUZZED_FAILURE, { cause: bare });
}
