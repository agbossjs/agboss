import { ConfigError } from "../core/error-families/config-errors.js";
import { timeoutOn, type Clock } from "../infrastructure/clock.js";
import { untilAborted } from "../models/calls/per-attempt.js";
import { ModelFailure, failureOfStatus } from "../models/model-failure.js";
import { ModelProviderFailureError } from "../models/transport/failure-error.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { bytesWithin } from "./bounded-body.js";

/**
 * The `fetch` of a credential request (#1618): a metadata service, STS, Microsoft Entra ID, Google's token
 * endpoint. Never the model provider's — a model's retries, rate limit and breaker are not a credential's, and
 * a credential that fails must not open the breaker of the model it was for. It follows no redirect (a
 * credential is sent to the address it was meant for and nowhere else), reads the whole body within its
 * timeout and `MOST_CREDENTIAL_BYTES`, and names the service and nothing it was sent in every failure: a header
 * value the platform refuses would otherwise be echoed in its error. A failure that is the service's — no
 * answer in time, the network, a 408, a 429 or a 5xx — is a `ModelProviderFailureError`: the call fails over to
 * the provider's fallback as a model's outage would. A refusal (a 4xx) stays the configuration's error.
 */

/** The largest answer a credential service is read: its keys or its token fit in a few kilobytes. */
export const MOST_CREDENTIAL_BYTES = 1024 * 1024;

/** A failure of the credential service's own: the provider's outage, its cause naming the service only. */
export const credentialOutageOf = (
  failure: ModelFailure,
  message: string,
): ModelProviderFailureError =>
  new ModelProviderFailureError({ failure, cause: new ConfigError.ModelProvider({ message }) });

/** The default `metadataTimeout` (`MetadataTimeoutOption`): a link-local service answers in milliseconds. */
export const DEFAULT_METADATA_TIMEOUT: Milliseconds = seconds(1);
/** The default `exchangeTimeout` (`ExchangeTimeoutOption`): a token exchange over the internet. */
export const DEFAULT_EXCHANGE_TIMEOUT: Milliseconds = seconds(10);

/** A credential request's `fetch`. */
export type CredentialFetch = typeof fetch;

/** What a header may carry: printable ASCII, nothing else (a line break would end the header). */
const HEADER_TEXT = /^[\x20-\x7e]+$/;

/**
 * `value`, which goes into a header, when it is printable ASCII; else a refusal that names `setting` — never the
 * value, which is a secret or a token.
 */
export function headerValueOf(value: unknown, setting: string): string {
  if (typeof value !== "string" || !HEADER_TEXT.test(value))
    throw new ConfigError.ModelProvider({
      message: `${setting} holds a character a header cannot carry (only printable ASCII)`,
    });
  return value;
}

/** `base` for the requests to `what`, each bounded by `timeout` on `clock`. */
export function credentialFetchOf(
  base: typeof fetch,
  clock: Clock,
  timeout: Milliseconds,
  what: string,
): CredentialFetch {
  return async (input, init = {}) => {
    const timer = timeoutOn(clock, timeout, () =>
      credentialOutageOf(
        ModelFailure.Timeout,
        `${what} did not answer within ${String(timeout)} ms`,
      ),
    );
    let answer: { readonly response: Response; readonly body: Uint8Array | undefined };
    try {
      // raced with the timer too: a transport that does not heed its signal, or a body that stalls, still ends at it
      const response = await untilAborted(
        base(input, { ...init, redirect: "error", signal: timer.signal }),
        timer.signal,
      );
      answer = {
        response,
        body: await untilAborted(bytesWithin(response, MOST_CREDENTIAL_BYTES), timer.signal),
      };
    } catch {
      // no cause: the platform's own error may quote a header's value
      throw timer.signal.aborted
        ? (timer.signal.reason as ModelProviderFailureError)
        : credentialOutageOf(ModelFailure.NetworkError, `${what} could not be reached`);
    } finally {
      timer.release();
    }
    const { response, body } = answer;
    const failure = failureOfStatus(response.status);
    if (failure !== undefined)
      throw credentialOutageOf(failure, `${what} answered ${String(response.status)}`);
    if (body === undefined)
      throw credentialOutageOf(
        ModelFailure.ServerError,
        `${what} answered more than ${String(MOST_CREDENTIAL_BYTES)} bytes`,
      );
    return new Response(body.byteLength === 0 ? null : body, {
      status: response.status,
      headers: response.headers,
    });
  };
}
