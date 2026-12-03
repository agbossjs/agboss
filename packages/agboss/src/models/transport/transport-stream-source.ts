import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ModelProviderStream, ModelProviderStreamResult } from "./transport.js";
import { assertReportedCost, holdsUsage } from "./usage-shape.js";

const isAsyncIterable = (value: unknown): value is AsyncIterable<string> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

const RESULT_SHAPE = "{ usage: { inputTokens, outputTokens }, cost?, finishReason? }";

/** The source of a stream, its shape checked once (the project's code). */
export function sourceOf(stream: unknown, provider: string): ModelProviderStream {
  const isObject = typeof stream === "object" && stream !== null;
  const textStream: unknown = isObject ? Reflect.get(stream, "textStream") : undefined;
  const result: unknown = isObject ? Reflect.get(stream, "result") : undefined;
  if (!isAsyncIterable(textStream) || !isThenable(result))
    throw new ConfigError.ModelProvider({
      message: `${provider}: stream(request) must answer { textStream: AsyncIterable<string>, result: Promise<${RESULT_SHAPE}> }`,
    });
  return {
    textStream,
    result: Promise.resolve(result).then((settled) => resultOf(settled, provider)),
  };
}

/**
 * Whether the stream's `result` settled to its shape (the project's code): an object whose `usage`
 * counts input and output tokens as whole, non-negative numbers and whose `cost`, when given, is a finite
 * non-negative amount (#1298). Any other value is the project's bug, never a call of zero tokens: the ledger
 * and the budgets would be told less, or something that is no amount, than was spent.
 */
function isResult(settled: unknown): settled is ModelProviderStreamResult {
  return typeof settled === "object" && settled !== null && holdsUsage(settled);
}

/** The settled `result`, checked: a malformed one fails the call, loudly. */
function resultOf(settled: unknown, provider: string): ModelProviderStreamResult {
  if (isResult(settled)) {
    assertReportedCost(settled, provider, "stream(request).result");
    return settled;
  }
  throw new ConfigError.ModelProvider({
    message: `${provider}: stream(request).result must settle to ${RESULT_SHAPE}`,
  });
}
