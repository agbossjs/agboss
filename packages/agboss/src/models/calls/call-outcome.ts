import { ModelCallError } from "../circuit-breaker.js";
import { causesOf, statusOf } from "../failover-error.js";
import { ModelProviderFailureError } from "../transport/failure-error.js";
import type { ModelOutcome } from "../../metrics/model-metric-specs.js";

/** The status of a client that took too long; the same as `ModelFailure.Timeout`'s. */
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;

/**
 * How a failed model call counts (#1612): the caller's own cancel; an open breaker; a 429 — whether an
 * HTTP status or a transport's own failure; a timeout; any other failure. Read from the error's class,
 * its status and its causes only — never its message.
 */
export function outcomeOfFailure(error: unknown, caller: AbortSignal | undefined): ModelOutcome {
  if (caller?.aborted === true) return "cancelled";
  for (const cause of causesOf(error)) {
    const named = outcomeOfCause(cause);
    if (named !== undefined) return named;
  }
  return outcomeOfStatus(statusOf(error));
}

/** What one error of the chain says by its class or its name; `undefined`: nothing. */
function outcomeOfCause(cause: Error): ModelOutcome | undefined {
  if (cause instanceof ModelCallError && cause.code === "model.circuit-open") return "circuit-open";
  if (cause instanceof ModelProviderFailureError) return failureOutcome(cause.failure);
  if (cause.name === "AbortError") return "cancelled";
  return cause.name === "TimeoutError" ? "timed-out" : undefined;
}

/** What an HTTP status says. */
function outcomeOfStatus(status: number | undefined): ModelOutcome {
  if (status === HTTP_TOO_MANY_REQUESTS) return "rate-limited";
  return status === HTTP_REQUEST_TIMEOUT ? "timed-out" : "failed";
}

function failureOutcome(failure: string): ModelOutcome {
  if (failure === "rate-limited") return "rate-limited";
  return failure === "timeout" ? "timed-out" : "failed";
}
