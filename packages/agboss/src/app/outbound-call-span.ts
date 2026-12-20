import { withSpan } from "../tracing/internal-spans.js";
import { callOf, type CallRun } from "./outbound-call-parts.js";

/**
 * One attempt's send, as a client span of its own (#1611): `outbound.<target>.<operation>`, its request
 * masked by the workflow chain's policies, the call carrying the span's `traceparent` to the other system.
 */
export const sentInSpan = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  signal: AbortSignal,
): Promise<TResult> =>
  withSpan(
    {
      name: `outbound.${run.options.target}.${run.options.operation}`,
      operation: "outbound",
      kind: "client",
      safeAttributes: { "agboss.outbound.attempt": attempt },
      input: run.options.request,
    },
    async (span) => run.options.send(callOf(run, attempt, signal, span)),
  );
