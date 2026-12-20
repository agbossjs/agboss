import { ConfigError } from "../core/error-families/config-errors.js";
import { timeoutOn, type Clock } from "../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../units/index.js";

/**
 * The `fetch` of a credential request (#1618): a metadata service, STS, Microsoft Entra ID, Google's token
 * endpoint. Never the model provider's — a model's retries, rate limit and breaker are not a credential's, and
 * a credential that fails must not open the breaker of the model it was for. It follows no redirect (a
 * credential is sent to the address it was meant for and nowhere else), reads the whole body within its
 * timeout, and turns every failure of the request into a refusal that names the service and nothing it was
 * sent: a header value the platform refuses would otherwise be echoed in its error.
 */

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
    const timer = timeoutOn(
      clock,
      timeout,
      () =>
        new ConfigError.ModelProvider({
          message: `${what} did not answer within ${String(timeout)} ms`,
        }),
    );
    try {
      const response = await base(input, { ...init, redirect: "error", signal: timer.signal });
      const body = await response.arrayBuffer();
      return new Response(body.byteLength === 0 ? null : body, {
        status: response.status,
        headers: response.headers,
      });
    } catch {
      // no cause: the platform's own error may quote a header's value
      throw timer.signal.aborted
        ? (timer.signal.reason as ConfigError.ModelProvider)
        : new ConfigError.ModelProvider({ message: `${what} could not be reached` });
    } finally {
      timer.release();
    }
  };
}
